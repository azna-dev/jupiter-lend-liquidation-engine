import type { NativeQuote } from "./actor-quote.ts";
import type { ActorLiquidation } from "./actor-liquidation.ts";
import type { ActorFlashloan } from "./actor-flashloan.ts";
import { channel } from "node:diagnostics_channel";
import { Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { createTransferCheckedInstruction } from "@solana/spl-token";
import { associatedTokenAddress as ata } from "./derived-address.ts";
import { discover, type SealedLiquidation } from "./discovery.ts";
import type { FixtureBank } from "./fixture-bank.ts";
import { marketLending } from "./market-lending.ts";
import { buildMarketRepayment, repaymentPath } from "./market-repayment.ts";
import { compareVenueRepayments, type VenueEvaluator } from "./venue-repayment-plan.ts";
import { liveMeteoraAlternative, liveMeteoraEnabled, alternativeProgram } from "./live-meteora.ts";
import { materializeVenueChoice, prepareVenueQuotes } from "./venue-quote-work.ts";
import { resetTradingAccounts } from "./isolation.ts";
import { compileProtected } from "./composite.ts";
import { validatePolicy, type CompositePolicy } from "./composite-policy.ts";
import { mints, type Capture } from "./eurc-pool-wire.ts";
import { certifyMissingBranch } from "./eurc-branch.ts";
import { decodeVaultAccount } from "./vault-account-decoder.ts";
import { validationVaultAddress } from "./vault-validation-address.ts";
import { borrowPda } from "@jup-ag/lend";
import { forkMarketDiscoverySnapshot } from "./market-state.ts";
export type DiscoveryTerms = {
    schema: 1;
    marketId: number;
    slot: number;
    principal: string;
    debt: string;
    collateral: string;
    bindThreshold: boolean;
};
type Market = {
    id: number;
    col: string;
    debt: string;
};
const usdc = new PublicKey(mints[1]);
export function marketTokens(m: Market) {
    return [...new Set([m.col, m.debt, String(usdc)])].map(k => new PublicKey(k));
}
export async function buildMarketAtomic(connection: Connection, m: Market, signer: PublicKey, reserve: PublicKey, poolBank: Capture, threshold: number, principal: bigint, reserveTarget: bigint | ((rent: bigint) => bigint), bh: {
    blockhash: string;
    lastValidBlockHeight: number;
}, policy: CompositePolicy, isolatedBank?: FixtureBank, checkpoint?: (stage: string) => void, proposal?: DiscoveryTerms, actorLoan?: ActorFlashloan, actorLayout?: ActorLiquidation, nativeQuote?: NativeQuote, venues?: VenueEvaluator, reviewPrograms?: readonly string[], maxUnusedUsdc?: bigint) {
    channel("jupiter.economic.builder").publish({ marketId: m.id });
    validatePolicy(policy);
    if (signer.equals(reserve) || !PublicKey.isOnCurve(signer.toBytes()) || !PublicKey.isOnCurve(reserve.toBytes()) ||
        principal <= 0n || !Number.isSafeInteger(poolBank.slot) || poolBank.slot <= 0)
        throw Error("Invalid market trade scope");
    if (isolatedBank && (isolatedBank.connection !== connection || isolatedBank.vm.getClock().slot !== BigInt(poolBank.slot)))
        throw Error("Isolated discovery bank does not match the route");
    let sealed: SealedLiquidation | undefined;
    const compareLive = !venues && liveMeteoraEnabled(m.id, poolBank.slot);
    const beginQuotes = (repay: bigint, surplus: bigint) => prepareVenueQuotes({ bank: poolBank, owner: String(signer), debtMint: m.debt, repay, surplus, policy });
    let early: ReturnType<typeof prepareVenueQuotes> | undefined;
    const cap = m.id === 1 && m.col === mints[0] && m.debt === mints[1] && !venues && actorLoan && actorLayout ? maxUnusedUsdc : undefined;
    if (compareLive && !reviewPrograms && (cap === undefined ||
        (proposal && /^[1-9]\d{0,19}$/.test(proposal.debt) && principal - BigInt(proposal.debt) <= cap))) {
        const admin = poolBank.accounts["ALXWtv2P4GqH1B7Lq731joag52yRBRqmHV4naiXPTYWL"];
        const bytes = Buffer.from(admin?.data[0] ?? "", "base64");
        if (admin?.owner === "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS" && bytes.length === 93) {
            const predictedFee = (principal * BigInt(bytes.readUInt16LE(73)) + 9999n) / 10000n;
            early = beginQuotes(principal + predictedFee, typeof reserveTarget === "bigint" ? reserveTarget : reserveTarget(0n));
        }
    }
    const retain = isolatedBank ? (build: SealedLiquidation) => { sealed = build; } : undefined;
    const fromSnapshot = isolatedBank ? undefined : (build: SealedLiquidation) => { sealed = build; };
    let thresholdTick: number | undefined, collateral: bigint, debt: bigint;
    const useProposal = proposal?.schema === 1 && proposal.marketId === m.id && proposal.slot === poolBank.slot &&
        proposal.principal === String(principal) && typeof proposal.bindThreshold === "boolean" &&
        [proposal.collateral, proposal.debt].every(v => typeof v === "string" && /^[1-9][0-9]{0,19}$/.test(v) && BigInt(v) < (1n << 64n));
    if (useProposal) {
        collateral = BigInt(proposal.collateral);
        debt = BigInt(proposal.debt);
        thresholdTick = proposal.bindThreshold ? threshold : undefined;
        if (actorLayout)
            sealed = actorLayout(thresholdTick).protected;
    }
    else {
        const fork = isolatedBank ? undefined : forkMarketDiscoverySnapshot(connection, m.id);
        const discoveryConnection = fork?.slot === poolBank.slot ? fork.connection : connection;
        const viewHash = isolatedBank?.vm.latestBlockhash() ?? bh.blockhash;
        let discovery = await discover(discoveryConnection, m.id, poolBank.slot, signer, principal, undefined, retain, fromSnapshot, viewHash, actorLayout);
        if (discovery.status === "discoveryError" && discovery.logs?.some(l => l.includes("Error Code: VaultTickNotFound."))) {
            thresholdTick = threshold;
            discovery = await discover(discoveryConnection, m.id, poolBank.slot, signer, principal, thresholdTick, retain, fromSnapshot, viewHash, actorLayout);
        }
        checkpoint?.("liquidationDiscovery");
        if (discovery.status !== "discoveryOnly" || !discovery.result)
            return { status: discovery.status, protocolError: discovery.simulationError } as const;
        if (discovery.simulationSlot < poolBank.slot || discovery.simulationSlot - poolBank.slot > policy.maxStateSlotDistance)
            throw Error("Stale exact-size discovery");
        [collateral, debt] = discovery.result.map(BigInt);
    }
    if (debt <= 0n || debt > principal || collateral <= 0n)
        throw Error("Invalid discovered liquidation size");
    if (cap !== undefined && principal - debt > cap)
        return { status: "unspentUsdcExceedsRisk" as const, unused: String(principal - debt), limit: String(cap) };
    const minimumSeized = collateral * BigInt(10000 - policy.collateralHaircutBps) / 10000n;
    const floor = minimumSeized * 10n ** 15n / debt;
    if (actorLayout && (!sealed || !actorLoan))
        throw Error("Native actor lending constructors are incomplete");
    const { loan, liquidation } = await marketLending(connection, signer, m, principal, floor, thresholdTick, sealed, actorLoan);
    checkpoint?.("lendingInstructions");
    const liq = liquidation.ixs.at(-1)!;
    const initializer = liquidation.ixs.slice(0, -1).filter(ix => {
        if (ix.data.length !== 14 || ix.data.toString("hex", 0, 8) !== "160d3e8d4959b21d")
            return true;
        const tick = ix.data.readInt32LE(10), pda = borrowPda.getTick(m.id, tick, "main");
        if (ix.data.readUInt16LE(8) !== m.id || !ix.programId.equals(liq.programId) || !ix.keys[2]?.pubkey.equals(pda))
            throw Error("Unrecognized tick setup");
        return liq.keys.some(k => k.pubkey.equals(pda));
    });
    if (initializer.length > 1 || initializer.some(ix => ix.data.toString("hex", 0, 8) !== "a25b3917e45d6f15"))
        return { status: "requiresVaultMaintenance", count: initializer.length } as const;
    const branch = initializer.length ? await certifyMissingBranch(connection, initializer[0], liq, signer, principal, poolBank.slot, m.id) : null;
    const dynamic = [liq.keys[9], ...liq.keys.slice(26 + liq.data[39])].map(k => k.pubkey);
    const stateAddress = validationVaultAddress("state", m.id);
    const checked = await connection.getMultipleAccountsInfoAndContext([stateAddress, ...dynamic], { minContextSlot: poolBank.slot });
    const [vaultState, ...variableRows] = checked.value;
    if (checked.context.slot < poolBank.slot || checked.context.slot - poolBank.slot > policy.maxStateSlotDistance ||
        variableRows.some((row, i) => String(dynamic[i]) === branch?.address ? row !== null :
            !row || row.executable || !row.owner.equals(liq.programId)))
        throw Error("Invalid variable vault accounts");
    if (!vaultState || vaultState.executable || !vaultState.owner.equals(liq.programId) || variableRows.length !== dynamic.length)
        throw Error("Invalid vault state for dynamic account inspection");
    const state = decodeVaultAccount("vaultState", vaultState.data);
    const selected = state.branchLiquidated === 1 ? state.totalBranchId + 1 : state.currentBranchId;
    if (state.vaultId !== m.id || !dynamic[0].equals(validationVaultAddress("branch", m.id, selected)))
        throw Error("Wrong liquidation branch for vault state");
    const [branches, ticks, arrays] = liq.data.subarray(40, 43);
    if (dynamic.length !== 1 + branches + ticks + arrays || !branches)
        throw Error("Invalid dynamic liquidation group lengths");
    const seen = new Set<number>();
    let nextBranch = state.currentBranchId, previousTick = Infinity, previousArray = Infinity;
    for (let j = 1; j < dynamic.length; j++) {
        const row = variableRows[j];
        if (!row)
            throw Error("Missing dynamic account");
        if (j <= branches) {
            const b = decodeVaultAccount("branch", row.data);
            if (b.vaultId !== m.id || b.branchId !== nextBranch || seen.has(nextBranch) ||
                !dynamic[j].equals(validationVaultAddress("branch", m.id, nextBranch)))
                throw Error("Wrong branch chain");
            seen.add(nextBranch);
            nextBranch = seen.has(b.connectedBranchId) && !seen.has(0) ? 0 : b.connectedBranchId;
        }
        else if (j <= branches + ticks) {
            const t = decodeVaultAccount("tick", row.data);
            if (t.vaultId !== m.id || t.tick >= previousTick || t.tick > state.topmostTick ||
                !dynamic[j].equals(validationVaultAddress("tick", m.id, t.tick)))
                throw Error("Wrong liquidation tick");
            previousTick = t.tick;
        }
        else {
            const a = decodeVaultAccount("tickHasDebtArray", row.data);
            if (a.vaultId !== m.id || a.index >= previousArray ||
                !dynamic[j].equals(validationVaultAddress("bitmap", m.id, a.index)))
                throw Error("Wrong liquidation debt bitmap");
            previousArray = a.index;
        }
    }
    if (!seen.has(0) || !seen.has(nextBranch))
        throw Error("Incomplete branch chain");
    const surplus = typeof reserveTarget === "bigint" ? reserveTarget : reserveTarget(branch?.rentLamports ?? 0n);
    if (surplus <= 0n)
        throw Error("Invalid reserve target");
    const fee = BigInt(String(loan.feeAmount));
    checkpoint?.("dynamicAccountVerification");
    if (venues && (!isolatedBank || connection.rpcEndpoint !== "http://sealed-fixture.invalid" ||
        !venues.signer.equals(signer) || venues.bank.slot !== poolBank.slot))
        throw Error("Repayment research requires a matching isolated liquidation bank");
    const tokens = marketTokens(m);
    const owned = venues && new Set(tokens.map(String));
    const comparison = venues && owned && compareVenueRepayments({ ...venues, pools: venues.pools.filter(p => owned.has(p.mintA) && owned.has(p.mintB)) }, m.col, m.debt, debt + fee, surplus, minimumSeized, 3);
    if (comparison && !comparison.routes.length)
        throw Error("No venue route funds the protected liquidation (collateral cap " +
            minimumSeized + ", debt " + (debt + fee) + ", USDC " + surplus + "): " + comparison.rejections.map(r => r.path.join(">") + " " + r.reason).join(" | "));
    const choices = comparison?.routes ?? [buildMarketRepayment(poolBank, signer, repaymentPath(m.col, m.debt), principal + fee, surplus, compareLive ? (1n << 64n) - 1n : minimumSeized, 3, nativeQuote)];
    const selection = [...choices];
    if (compareLive) {
        const base = choices[0];
        if (base.maximumCollateralIn > minimumSeized)
            selection.length = 0;
        if (reviewPrograms) {
            if (reviewPrograms.some(alternativeProgram)) {
                const matched = await liveMeteoraAlternative(poolBank, signer, base, policy, reviewPrograms);
                if (!matched || matched.maximumCollateralIn > minimumSeized)
                    throw Error("Selected repayment venue no longer qualifies");
                selection.unshift(matched);
            }
        }
        else {
            if (early && (early.repay !== principal + fee || early.surplus !== surplus)) {
                await early.finished;
                early = undefined;
            }
            early ??= beginQuotes(principal + fee, surplus);
            await early.finished;
            const ready = [...(early?.ready ?? [])].filter(r => r[0].max <= minimumSeized).sort((a, b) => a[0].max < b[0].max ? -1 : a[0].max > b[0].max ? 1 : 0);
            for (const result of ready) {
                const better = materializeVenueChoice(poolBank, signer, m.debt, base, result);
                if (better)
                    selection.splice(selection.indexOf(base) < 0 ? selection.length : selection.indexOf(base), 0, better);
            }
        }
        if (!selection.length) {
            if (cap !== undefined)
                return { status: "noFundedRepayment" as const };
            throw Error("Repayment cannot be funded from guaranteed seized collateral");
        }
    }
    checkpoint?.("repaymentQuoteAndSwap");
    const reserveAta = ata(usdc, reserve);
    const reserveTransfer = createTransferCheckedInstruction(ata(usdc, signer), usdc, reserveAta, signer, surplus, 6);
    const reset = resetTradingAccounts(signer, tokens);
    const failures: string[] = [];
    for (const repayment of selection) {
        const ixs: TransactionInstruction[] = [...initializer, ...reset, loan.borrowIx, liq,
            ...repayment.swaps.map(sw => sw.instruction), loan.paybackIx, reserveTransfer];
        if (ixs.slice(0, -1).some(ix => ix.keys.some(k => k.pubkey.equals(reserveAta) || k.pubkey.equals(reserve))))
            throw Error("Unexpected reserve access");
        try {
            const { tx, wire } = compileProtected(ixs, signer, bh, policy);
            checkpoint?.("compileFinancialMessage");
            return { status: "built", ixs, tx, wire, principal, fee, debt, collateral, usedProposal: useProposal, bindThreshold: thresholdTick !== undefined, minimumSeized, surplus, repayment, branch, borrowIndex: reset.length + initializer.length } as const;
        }
        catch (e) {
            if (!comparison && repayment === choices[0])
                throw e;
            failures.push(String(e));
        }
    }
    throw Error("No quoted repayment fits the complete protected transaction: " + failures.join(" | "));
}
