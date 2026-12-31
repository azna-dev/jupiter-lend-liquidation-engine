import { reviewedTip } from "./tip-recipients.ts";
import type { NativeQuote } from "./actor-quote.ts";
import type { ActorLiquidation } from "./actor-liquidation.ts";
import type { ActorFlashloan } from "./actor-flashloan.ts";
import { channel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { PublicKey, SystemProgram, type Connection, type TransactionInstruction, type AccountInfo, } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, unpackAccount, createTransferCheckedInstruction } from "@solana/spl-token";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { getFlashloanIx } from "@jup-ag/lend/flashloan";
import { getLiquidateIx } from "@jup-ag/lend/borrow";
import BN from "bn.js";
import { compileProtected, unitsForUsd } from "./composite.ts";
import { validatePolicy, type CompositePolicy } from "./composite-policy.ts";
import { ceilRatio } from "./sandbox.ts";
import { resetTradingAccounts } from "./isolation.ts";
import { discover, type SealedLiquidation } from "./discovery.ts";
import { forkEurcDiscoverySnapshot } from "./market-state.ts";
import type { FixtureBank } from "./fixture-bank.ts";
import { branchProfileId, branchPrincipal, certifyMissingBranch, verifySdkBranch, type BranchAuthorization } from "./eurc-branch.ts";
import { readPools, quotePool } from "./eurc-pools.ts";
import { pools, mints, pub, exactOutputSwap, whirlpoolProgram, type Capture, } from "./eurc-pool-wire.ts";
type IdentityPin = {
    flash: (string | null)[];
    flashRoles: number[];
    liquidate: (string | null)[];
    liquidateRoles: number[];
    programs: {
        address: string;
        programdata: string;
        loader: string;
        deploymentSlot: string;
        authority: string | null;
    }[];
};
const pins: IdentityPin = JSON.parse(readFileSync(new URL("../config/eurc-route-identities.json", import.meta.url), "utf8"));
const flash = "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS", vault = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const scale = 1000000n;
export type EurcMarks = {
    slot: number;
    solUpperMicroUsd: bigint;
    usdcLowerMicroUsd: bigint;
    eurcUpperMicroUsd: bigint;
};
export type EurcRequest = {
    signer: PublicKey;
    reserve: PublicKey;
    minSlot: number;
    principal: bigint;
    marks: EurcMarks;
    policy: CompositePolicy;
    branchProfile?: typeof branchProfileId;
    tip?: {
        recipient: PublicKey;
        lamports: bigint;
    };
    blockhash?: {
        blockhash: string;
        lastValidBlockHeight: number;
    };
};
export function eurcReserveUnits(policy: CompositePolicy, marks: EurcMarks, branchExpense = 0n) {
    const nativeCost = ceilRatio((BigInt(policy.nativeCostAllowanceLamports) + branchExpense) * marks.solUpperMicroUsd, 1000000000n);
    const microUsd = ceilRatio((BigInt(policy.minNetMicroUsd + policy.sweepAllowanceMicroUsd) +
        nativeCost) *
        BigInt(10000 + policy.valuationMarginBps), 10000n);
    return unitsForUsd(microUsd, marks.usdcLowerMicroUsd, 6);
}
function validSlot(slot: number, min: number, max: number) {
    if (!Number.isSafeInteger(slot) || slot < min || slot - min > max)
        throw Error("Stale or incoherent EURC bank context");
}
function ataCheck(key: PublicKey, a: AccountInfo<Buffer> | null, owner: PublicKey, mint: PublicKey, empty: boolean) {
    if (!a || a.executable)
        throw Error("Missing EURC strategy account");
    const t = unpackAccount(key, a, TOKEN_PROGRAM_ID);
    if (a.data.length !== 165 ||
        !t.mint.equals(mint) ||
        !t.owner.equals(owner) ||
        !t.isInitialized ||
        t.isFrozen ||
        t.delegate ||
        t.closeAuthority ||
        (empty && t.amount !== 0n))
        throw Error("Unisolated EURC strategy ATA");
    if (t.isNative &&
        (t.rentExemptReserve === null ||
            BigInt(a.lamports) !== t.rentExemptReserve + t.amount))
        throw Error("Unaccounted native balance in wrapped SOL ATA");
}
export async function verifyDeployments(connection: Connection, min: number, commitment: "confirmed" | "finalized" = "confirmed") {
    const keys = pins.programs.flatMap((p) => [
        pub(p.address),
        pub(p.programdata),
    ]);
    const r = await connection.getMultipleAccountsInfoAndContext(keys, {
        commitment,
        minContextSlot: min,
        dataSlice: { offset: 0, length: 45 },
    });
    if (!Number.isSafeInteger(r.context.slot) || r.context.slot < min || r.value.length !== keys.length)
        throw Error("Incomplete EURC program bank");
    for (const [i, p] of pins.programs.entries()) {
        const d = r.value[2 * i], h = r.value[2 * i + 1];
        if (!d ||
            !d.executable ||
            String(d.owner) !== p.loader ||
            d.data.length !== 36 ||
            d.data.readUInt32LE() !== 2 ||
            String(new PublicKey(d.data.subarray(4))) !== p.programdata ||
            !h ||
            h.executable ||
            String(h.owner) !== p.loader ||
            h.data.length !== 45 ||
            h.data.readUInt32LE() !== 3 ||
            String(h.data.readBigUInt64LE(4)) !== p.deploymentSlot ||
            h.data[12] !== Number(!!p.authority) ||
            (p.authority &&
                String(new PublicKey(h.data.subarray(13))) !== p.authority))
            throw Error("EURC route deployment changed " + p.address);
    }
    return r.context.slot;
}
const role = (m: {
    isSigner: boolean;
    isWritable: boolean;
}) => 2 * Number(m.isSigner) + Number(m.isWritable);
function fixedAccounts(ix: TransactionInstruction, keys: (string | null)[], roles: number[]) {
    if (ix.keys.length < keys.length ||
        keys.some((k, i) => (k !== null && String(ix.keys[i].pubkey) !== k) ||
            role(ix.keys[i]) !== roles[i]))
        throw Error("Unexpected reviewed lending accounts or privileges");
}
function sameInstruction(a: TransactionInstruction, b: TransactionInstruction) {
    return (a.programId.equals(b.programId) &&
        a.data.equals(b.data) &&
        a.keys.length === b.keys.length &&
        b.keys.every((k, i) => a.keys[i].pubkey.equals(k.pubkey) && role(a.keys[i]) === role(k)));
}
export type SwapCommitment = {
    poolState: Capture;
    maximumSol: bigint;
    maximumUsdc: bigint;
    bridgeUsdc: bigint;
    eurcOutput: bigint;
    minColPerDebt: bigint;
    tipLamports: bigint;
    branch?: BranchAuthorization | null;
};
export function verifyEurcStages(ixs: TransactionInstruction[], signer: PublicKey, reserve: PublicKey, principal: bigint, surplus: bigint, borrowIndex: number, commitment: SwapCommitment) {
    const liq = borrowIndex + 1, leg0 = liq + 1, leg1 = leg0 + 1, repay = leg1 + 1, protect = repay + 1;
    const atas = mints.map((m) => getAssociatedTokenAddressSync(pub(m), signer)), dest = getAssociatedTokenAddressSync(pub(mints[1]), reserve);
    const offset = commitment.branch ? 1 : 0;
    if (commitment.branch) {
        verifySdkBranch(ixs[0], signer, commitment.branch, principal);
        if (commitment.tipLamports !== 0n || String(ixs[liq]?.keys[9]?.pubkey) !== commitment.branch.address)
            throw Error("Unexpected branch settlement route");
    }
    if (![6, 7].includes(borrowIndex - offset) ||
        ixs.length !== protect + 1 ||
        ixs.filter((ix) => String(ix.programId) === flash).length !== 2)
        throw Error("Invalid flash borrow/repay positions");
    if (signer.equals(reserve))
        throw Error("Reserve authority equals trading signer");
    const resets = resetTradingAccounts(signer, mints.map(pub));
    if (resets.some((x, i) => !sameInstruction(ixs[i + offset], x)))
        throw Error("All three zero-start account resets are mandatory");
    if (commitment.tipLamports === 0n
        ? borrowIndex !== 6 + offset
        : borrowIndex !== 7 + offset ||
            !sameInstruction(ixs[6 + offset], SystemProgram.transfer({
                fromPubkey: signer,
                toPubkey: pub(reviewedTip("helius")),
                lamports: commitment.tipLamports,
            })))
        throw Error("Tip differs from approved budget/destination");
    for (const [index, disc] of [
        [borrowIndex, "67134e18f009873f"],
        [repay, "d52f998954f35ee8"],
    ] as const) {
        const ix = ixs[index];
        if (String(ix.programId) !== flash ||
            ix.data.length !== 16 ||
            ix.data.subarray(0, 8).toString("hex") !== disc ||
            ix.data.readBigUInt64LE(8) !== principal ||
            ix.keys.length !== 14)
            throw Error("Unexpected flash terms");
        fixedAccounts(ix, pins.flash.map((k, i) => k ?? String(i === 0 ? signer : atas[2])), pins.flashRoles);
    }
    const l = ixs[liq], dynamic = new Set([9]);
    if (String(l.programId) !== vault ||
        l.data.length !== 43 ||
        l.data.subarray(0, 8).toString("hex") !== "dfb3e27d302e274a" ||
        l.data.readBigUInt64LE(8) !== principal ||
        l.data.subarray(32, 39).toString("hex") !== "00010104000000" ||
        l.data[39] !== 2 ||
        l.data.subarray(39).reduce((a, v) => a + v, 0) !== l.keys.length - 26)
        throw Error("Unexpected liquidation wire");
    const encodedColPerDebt = l.data.readBigUInt64LE(16) + (l.data.readBigUInt64LE(24) << 64n);
    if (encodedColPerDebt !== commitment.minColPerDebt || encodedColPerDebt <= 0n)
        throw Error("Collateral-per-debt protection changed");
    fixedAccounts(l, pins.liquidate.map((k, i) => dynamic.has(i)
        ? null
        : (k ?? String([signer, atas[2], signer, atas[0]][i]))), pins.liquidateRoles);
    if (l.keys.slice(28).some((k) => role(k) !== 1))
        throw Error("Unexpected remaining liquidation account privileges");
    if (ixs
        .slice(0, protect)
        .some((ix) => ix.keys.some((k) => k.pubkey.equals(dest) || k.pubkey.equals(reserve))))
        throw Error("Reserve touched before profit protection");
    for (const [j, index] of [leg0, leg1].entries()) {
        const ix = ixs[index];
        const approved = exactOutputSwap(commitment.poolState, signer, j, j === 0 ? commitment.bridgeUsdc : commitment.eurcOutput, j === 0 ? commitment.maximumSol : commitment.maximumUsdc);
        if (!sameInstruction(ix, approved))
            throw Error("Exact-output accounts, bounds or direction changed");
        if (!ix.programId.equals(whirlpoolProgram) ||
            ix.data.length !== 43 ||
            ix.data.toString("hex", 0, 8) !== "2b04ed0b1ac91e62" ||
            ix.data.subarray(24, 43).toString("hex") !==
                "00000000000000000000000000000000000100" ||
            ix.data.readBigUInt64LE(8) === 0n ||
            ix.data.readBigUInt64LE(16) === 0n ||
            ix.keys.length !== 15 ||
            String(ix.keys[4].pubkey) !== pools[j] ||
            !ix.keys[3].pubkey.equals(signer) ||
            !ix.keys[7].pubkey.equals(atas[j]) ||
            !ix.keys[9].pubkey.equals(atas[j + 1]))
            throw Error("Unexpected exact-output swap wire");
    }
    const cap = createTransferCheckedInstruction(atas[1], pub(mints[1]), dest, signer, surplus, 6), x = ixs[protect];
    if (!x.programId.equals(cap.programId) ||
        !x.data.equals(cap.data) ||
        x.keys.length !== cap.keys.length ||
        cap.keys.some((k, i) => !k.pubkey.equals(x.keys[i].pubkey) || role(k) !== role(x.keys[i])))
        throw Error("Reserve protection changed");
    return {
        branchInit: commitment.branch ? 0 : null,
        borrow: borrowIndex,
        liquidate: liq,
        swapSol: leg0,
        swapEurc: leg1,
        repay,
        reserve: protect,
    };
}
export async function prepareEurcInstructions(connection: Connection, r: EurcRequest, isolatedBank?: FixtureBank, actorLoan?: ActorFlashloan, actorLayout?: ActorLiquidation, nativeQuote?: NativeQuote) {
    channel("jupiter.economic.builder").publish({ marketId: 3 });
    if (isolatedBank && (isolatedBank.connection !== connection || isolatedBank.vm.getClock().slot !== BigInt(r.minSlot)))
        throw Error("Isolated EURC discovery bank does not match the route");
    let sealed: SealedLiquidation | undefined;
    const { signer, reserve, minSlot, principal, marks } = r, policy = validatePolicy(r.policy);
    if (r.branchProfile !== undefined &&
        (r.branchProfile !== branchProfileId || principal !== branchPrincipal || r.tip))
        throw Error("Unsupported branch pilot scope");
    if (!Number.isSafeInteger(minSlot) ||
        minSlot < 0 ||
        !Number.isSafeInteger(marks.slot) ||
        Math.abs(marks.slot - minSlot) > policy.maxMarkSlotDistance ||
        marks.solUpperMicroUsd <= 0n ||
        marks.usdcLowerMicroUsd <= 0n ||
        marks.eurcUpperMicroUsd <= 0n ||
        principal <= 0n ||
        principal >= 2n ** 64n - 1n ||
        principal * marks.eurcUpperMicroUsd >
            BigInt(policy.principalCapMicroUsd) * scale)
        throw Error("Outside protected EURC size/valuation bounds");
    if (policy.routeAccounts < 15)
        throw Error("Exact-output leg exceeds route account budget");
    if (signer.equals(reserve) ||
        !PublicKey.isOnCurve(signer.toBytes()) ||
        !PublicKey.isOnCurve(reserve.toBytes()) ||
        reserve.equals(PublicKey.default))
        throw Error("Invalid EURC trading identities");
    const mintKeys = mints.map(pub), accounts = mintKeys.map((m) => getAssociatedTokenAddressSync(m, signer)), dest = getAssociatedTokenAddressSync(mintKeys[1], reserve);
    const approvedTip = r.tip?.lamports ?? 0n;
    if (r.tip &&
        (String(r.tip.recipient) !== reviewedTip("helius") ||
            r.tip.recipient.equals(signer) ||
            r.tip.recipient.equals(reserve) ||
            approvedTip <= 0n ||
            approvedTip + BigInt(5000 + policy.priorityFeeLamports) >
                BigInt(policy.nativeCostAllowanceLamports)))
        throw Error("Unapproved delivery tip or total fee budget");
    const discoverySnapshot = isolatedBank ? undefined : forkEurcDiscoverySnapshot(connection);
    const discoveryHash = actorLayout ? isolatedBank?.installedView?.blockhash : r.blockhash?.blockhash;
    if (actorLayout && typeof discoveryHash !== "string")
        throw Error("Missing installed EURC discovery blockhash");
    const [start, deploySlot, sized, poolState] = await Promise.all([
        connection.getMultipleAccountsInfoAndContext([...accounts, dest, signer], {
            minContextSlot: minSlot,
        }),
        verifyDeployments(connection, minSlot),
        discover(discoverySnapshot?.connection ?? connection, 3, discoverySnapshot?.slot ?? minSlot, signer, principal, undefined, isolatedBank ? build => { sealed = build; } : undefined, discoverySnapshot ? build => { sealed = build; } : undefined, typeof discoveryHash === "string" ? discoveryHash : undefined, actorLayout),
        readPools(connection, signer, minSlot),
    ]);
    const slots = [
        start.context.slot,
        deploySlot,
        sized.simulationSlot,
        poolState.slot,
    ];
    for (const slot of slots)
        validSlot(slot, minSlot, policy.maxStateSlotDistance);
    for (const [i, key] of accounts.entries())
        ataCheck(key, start.value[i], signer, mintKeys[i], true);
    ataCheck(dest, start.value[3], reserve, mintKeys[1], false);
    const payer = start.value[4];
    if (!payer ||
        payer.executable ||
        !payer.owner.equals(SystemProgram.programId) ||
        payer.data.length !== 0 ||
        !Number.isSafeInteger(payer.lamports) ||
        payer.lamports < policy.nativeCostAllowanceLamports)
        throw Error("Insufficient isolated EURC fee payer");
    if (sized.status !== "discoveryOnly" || !sized.result)
        throw Error("Unavailable exact-size vault 3 liquidation: " + sized.status);
    const observedDebt = BigInt(sized.result[1]), collectibleSol = (BigInt(sized.result[0]) * BigInt(10000 - policy.collateralHaircutBps)) /
        10000n;
    if (observedDebt <= 0n || observedDebt > principal || collectibleSol <= 0n)
        throw Error("Invalid exact-size discovery");
    const shared = {
        connection,
        signer,
        market: "main" as const,
        includeATASetup: false,
    };
    const minColPerDebt = (collectibleSol * 10n ** 15n) / observedDebt;
    if (actorLayout && (!sealed || !actorLoan))
        throw Error("Native actor lending constructors are incomplete");
    const [loan, liq] = await Promise.all([
        actorLoan ? actorLoan(mintKeys[2], principal) : getFlashloanIx({
            ...shared,
            asset: mintKeys[2],
            amount: new BN(String(principal)),
            includeWrapSol: false,
        }),
        sealed ? sealed(minColPerDebt) : getLiquidateIx({
            ...shared,
            vaultId: 3,
            debtAmount: new BN(String(principal)),
            colPerUnitDebt: new BN(String(minColPerDebt)),
            absorb: false,
            to: signer,
        }),
    ]);
    if (loan.setupIxs.length || loan.cleanupIxs.length ||
        !(liq.ixs.length === 1 || (r.branchProfile === branchProfileId && liq.ixs.length === 2)))
        throw Error("Unreviewed lending setup");
    const liquidate = liq.ixs.at(-1)!;
    const branch = liq.ixs.length === 2
        ? await certifyMissingBranch(connection, liq.ixs[0], liquidate, signer, principal, Math.max(...slots))
        : null;
    if (branch) {
        validSlot(branch.slot, minSlot, policy.maxStateSlotDistance);
        slots.push(branch.slot);
        if (BigInt(payer.lamports) < BigInt(policy.nativeCostAllowanceLamports) + branch.rentLamports)
            throw Error("Insufficient native float for branch and fees");
    }
    const loanFee = BigInt(String(loan.feeAmount)), guaranteedUnused = 0n, eurcOutput = principal + loanFee - guaranteedUnused, surplus = eurcReserveUnits(policy, marks, branch?.rentLamports ?? 0n);
    const usd = quotePool(poolState, signer, 1, eurcOutput, policy.slippageBps, nativeQuote), maximumUsdc = usd.tokenMaxIn, bridgeUsdc = maximumUsdc + surplus;
    const sol = quotePool(poolState, signer, 0, bridgeUsdc, policy.slippageBps, nativeQuote), maximumSol = sol.tokenMaxIn;
    if (maximumSol > collectibleSol)
        throw Error("Insufficient collectible collateral for exact-output ceilings");
    const reset = resetTradingAccounts(signer, mintKeys);
    const tip = r.tip
        ? [
            SystemProgram.transfer({
                fromPubkey: signer,
                toPubkey: r.tip.recipient,
                lamports: approvedTip,
            }),
        ]
        : [];
    const ixs = [
        ...(branch ? [liq.ixs[0]] : []),
        ...reset,
        ...tip,
        loan.borrowIx,
        liquidate,
        exactOutputSwap(poolState, signer, 0, bridgeUsdc, maximumSol),
        exactOutputSwap(poolState, signer, 1, eurcOutput, maximumUsdc),
        loan.paybackIx,
        createTransferCheckedInstruction(accounts[1], mintKeys[1], dest, signer, surplus, 6),
    ];
    const stages = verifyEurcStages(ixs, signer, reserve, principal, surplus, reset.length + tip.length + Number(branch !== null), {
        poolState,
        maximumSol,
        maximumUsdc,
        bridgeUsdc,
        eurcOutput,
        minColPerDebt,
        tipLamports: approvedTip,
        branch,
    });
    const dynamic = [liquidate.keys[9], ...liquidate.keys.slice(28)].map((k) => k.pubkey);
    const state = await connection.getMultipleAccountsInfoAndContext(dynamic, {
        minContextSlot: Math.max(...slots),
    });
    if (state.value.some((a, i) => branch && String(dynamic[i]) === branch.address
        ? a !== null
        : !a || String(a.owner) !== vault || a.executable))
        throw Error("Unexpected owner of variable vault3 accounts");
    const current = await connection.getLatestBlockhashAndContext({
        minContextSlot: state.context.slot,
    });
    validSlot(current.context.slot, minSlot, policy.maxStateSlotDistance);
    const bh = r.blockhash ?? current.value;
    if (r.blockhash) {
        if (!Number.isSafeInteger(bh.lastValidBlockHeight) ||
            bh.lastValidBlockHeight > current.value.lastValidBlockHeight)
            throw Error("Invalid EURC blockhash expiry");
        if (bh.blockhash === current.value.blockhash) {
            if (bh.lastValidBlockHeight !== current.value.lastValidBlockHeight)
                throw Error("Blockhash lifetime mismatch");
        }
        else {
            const [valid, height] = await Promise.all([
                connection.isBlockhashValid(bh.blockhash, {
                    minContextSlot: current.context.slot,
                }),
                connection.getBlockHeight({ minContextSlot: current.context.slot }),
            ]);
            if (!valid.value || height >= bh.lastValidBlockHeight)
                throw Error("Expired EURC blockhash");
        }
    }
    return {
        ixs,
        stages,
        principal,
        loanFee,
        surplus,
        signer,
        reserve,
        accounts,
        dest,
        marks,
        policy,
        bh,
        details: start.value,
        slots: {
            discovery: sized.simulationSlot,
            preBalances: start.context.slot,
            pool: poolState.slot,
            deployments: deploySlot,
            writableAudit: state.context.slot,
            blockhash: current.context.slot,
        },
        bounds: {
            maximumSol,
            maximumUsdc,
            bridgeUsdc,
            eurcOutput,
            collectibleSol,
            observedDebt,
            guaranteedUnused,
            estimatedUsdc: usd.tokenEstIn,
            estimatedSol: sol.tokenEstIn,
            solPoolFee: sol.tradeFee,
            usdcPoolFee: usd.tradeFee,
            minColPerDebt,
        },
        tipLamports: approvedTip,
        branch,
    };
}
export async function buildEurcComposite(...args: Parameters<typeof prepareEurcInstructions>) {
    const prepared = await prepareEurcInstructions(...args);
    return { ...prepared, ...compileProtected(prepared.ixs, prepared.signer, prepared.bh, prepared.policy) };
}
export async function buildSizedEurcComposite(connection: Connection, r: EurcRequest, qualifiedPrincipals?: readonly (bigint | string)[], isolatedBank?: FixtureBank) {
    const policy = validatePolicy(r.policy);
    if (r.marks.eurcUpperMicroUsd <= 0n || r.principal <= 0n)
        throw Error("Invalid EURC sizing request");
    const cap = (BigInt(policy.principalCapMicroUsd) * scale) / r.marks.eurcUpperMicroUsd;
    const maximum = r.principal < cap ? r.principal : cap;
    if (qualifiedPrincipals &&
        (qualifiedPrincipals.length > 32 ||
            qualifiedPrincipals.some((n) => !/^\d{1,20}$/.test(String(n)) || BigInt(n) <= 0n)))
        throw Error("Invalid EURC qualification tiers");
    const sizes = qualifiedPrincipals === undefined
        ? [
            ...new Set([
                maximum,
                (maximum * 3n) / 4n,
                maximum / 2n,
                maximum / 4n,
            ]),
        ].filter((n) => n > 0n)
        : [...new Set(qualifiedPrincipals.map(BigInt))]
            .filter((n) => n <= maximum)
            .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
    const sizing: {
        principal: string;
        slippageBps: number;
        outcome: string;
    }[] = [];
    for (const principal of sizes) {
        const slippageBps = Math.min(3, policy.slippageBps);
        try {
            const trade = await buildEurcComposite(connection, {
                ...r,
                principal,
                policy: { ...policy, slippageBps },
            }, isolatedBank);
            sizing.push({
                principal: String(principal),
                slippageBps,
                outcome: "passes construction",
            });
            return { ...trade, sizing };
        }
        catch (error) {
            if (!(error instanceof Error) ||
                error.message !==
                    "Insufficient collectible collateral for exact-output ceilings")
                throw error;
            sizing.push({
                principal: String(principal),
                slippageBps,
                outcome: error.message,
            });
        }
    }
    throw Error("No protected EURC size at reviewed ceilings", { cause: sizing });
}
export function eurcBidCeiling(reserveUsdc: bigint, marks: EurcMarks, policy: CompositePolicy, limits: {
    availableFloatLamports: bigint;
    remainingSessionMicroUsd: bigint;
    remainingDayMicroUsd: bigint;
    remainingLossMicroUsd: bigint;
}) {
    validatePolicy(policy);
    if (reserveUsdc < 0n ||
        marks.usdcLowerMicroUsd <= 0n ||
        marks.solUpperMicroUsd <= 0n ||
        Object.values(limits).some((n) => n < 0n))
        throw Error("Invalid bid inputs");
    const bankedMicroUsd = (reserveUsdc * marks.usdcLowerMicroUsd) / 1000000n;
    const spendableMicroUsd = (bankedMicroUsd * 10000n) / BigInt(10000 + policy.valuationMarginBps) -
        BigInt(policy.minNetMicroUsd + policy.sweepAllowanceMicroUsd);
    const lamportsFor = (usd: bigint) => usd <= 0n ? 0n : (usd * 1000000000n) / marks.solUpperMicroUsd;
    const components = {
        fromBankedUsdc: lamportsFor(spendableMicroUsd),
        fromFloat: limits.availableFloatLamports,
        fromSession: lamportsFor(limits.remainingSessionMicroUsd),
        fromDay: lamportsFor(limits.remainingDayMicroUsd),
        fromLoss: lamportsFor(limits.remainingLossMicroUsd),
        policy: BigInt(policy.nativeCostAllowanceLamports),
    };
    const maximumTotalLamports = Object.values(components).reduce((a, b) => a < b ? a : b);
    return {
        maximumTotalLamports,
        maximumPriorityPlusTipLamports: maximumTotalLamports > 5000n ? maximumTotalLamports - 5000n : 0n,
        components,
        bankedMicroUsd,
    };
}
