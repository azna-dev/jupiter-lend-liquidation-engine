import { protocolFlows } from "./protocol-flows.ts";
import { usdgMint, marketTokenProgram } from "./market-token.ts";
import { startExecutionSpan } from "./execution-latency.ts";
import { createHash } from "node:crypto";
import { resetTradingAccounts } from "./isolation.ts";
import { PublicKey, TransactionInstruction, type Connection, } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync, createTransferCheckedInstruction, unpackAccount, TOKEN_PROGRAM_ID, } from "@solana/spl-token";
import { getFlashloanIx } from "@jup-ag/lend/flashloan";
import { getLiquidateIx } from "@jup-ag/lend/borrow";
import BN from "bn.js";
import * as kit from "@solana/kit";
import { ceilRatio } from "./sandbox.ts";
import { validateWhirlpoolRoute, type RouteBuild } from "./route-policy.ts";
import { sizingSchedule, validatePolicy, type CompositePolicy, } from "./composite-policy.ts";
export function adapter(ix: TransactionInstruction) {
    return {
        programAddress: kit.address(ix.programId.toBase58()),
        data: Uint8Array.from(ix.data),
        accounts: ix.keys.map((k) => ({
            address: kit.address(k.pubkey.toBase58()),
            role: ((k.isSigner ? 2 : 0) + (k.isWritable ? 1 : 0)) as kit.AccountRole,
        })),
    };
}
export function routeFloor(data: Buffer, amount: bigint, slippage: number) {
    if (data.length !== 36 ||
        !data
            .subarray(0, 8)
            .equals(Buffer.from([229, 23, 203, 151, 122, 227, 173, 42])) ||
        data.readUInt32LE(8) !== 1 ||
        data[12] !== 17 ||
        data[13] > 1 ||
        data[14] !== 100 ||
        data[15] !== 0 ||
        data[16] !== 1)
        throw Error("Unsupported encoded route");
    if (data.readBigUInt64LE(17) !== amount ||
        data.readUInt16LE(33) !== slippage ||
        data[35] !== 0)
        throw Error("Encoded route terms differ");
    return (data.readBigUInt64LE(25) * BigInt(10000 - slippage)) / 10000n;
}
export type Vault = {
    id: number;
    col: string;
    debt: string;
};
export type CompositeMarks = {
    slot: number;
    solUpperMicroUsd: bigint;
    debtLowerMicroUsd: bigint;
    debtUpperMicroUsd: bigint;
    collateralLowerMicroUsd: bigint;
};
export type RouteRequest = {
    inputMint: string;
    outputMint: string;
    taker: string;
    destinationTokenAccount: string;
    amount: bigint;
    slippageBps: number;
    maxAccounts: number;
};
export type CompositeInputs = {
    signer: PublicKey;
    reserve: PublicKey;
    policy: CompositePolicy;
    marks: (vault: Vault, slot: number) => Promise<CompositeMarks>;
    route: (r: RouteRequest) => Promise<RouteBuild>;
};
export type SimulationTransport = (wire: string, config: Record<string, unknown>) => Promise<any>;
export function unitsForUsd(microUsd: bigint, priceMicroUsd: bigint, decimals: number) {
    return ceilRatio(microUsd * 10n ** BigInt(decimals), priceMicroUsd);
}
export async function buildComposite(connection: Connection, v: Vault, eligible: bigint, collateral: bigint, minSlot: number, inputs: CompositeInputs) {
    const { signer, reserve } = inputs;
    const policy = validatePolicy(inputs.policy);
    if (eligible <= 0n ||
        collateral <= 0n ||
        !Number.isSafeInteger(minSlot) ||
        minSlot < 0)
        throw Error("Invalid discovery");
    if (v.id !== 1 ||
        v.col !== String(NATIVE_MINT) ||
        v.debt !== "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
        throw Error("Unsupported composite vault or mint pair");
    if (signer.equals(reserve) || !PublicKey.isOnCurve(signer.toBytes()))
        throw Error("Invalid simulation identities");
    const input = new PublicKey(v.col), output = new PublicKey(v.debt);
    const accounts = [input, output].map((m) => getAssociatedTokenAddressSync(m, signer));
    const dest = getAssociatedTokenAddressSync(output, reserve);
    const { context: accountContext, value: details } = await connection.getMultipleAccountsInfoAndContext([...accounts, dest, signer], {
        minContextSlot: minSlot,
    });
    for (const [i, key] of [...accounts, dest].entries()) {
        const account = unpackAccount(key, details[i], TOKEN_PROGRAM_ID);
        if (!account.owner.equals(i === 2 ? reserve : signer) ||
            !account.mint.equals(i === 0 ? input : output) ||
            account.isFrozen ||
            account.delegate ||
            (account.closeAuthority && !account.closeAuthority.equals(account.owner)))
            throw Error("Unsupported ATA");
        if (!account.isInitialized)
            throw Error("Uninitialized strategy ATA");
        if (i < 2 && account.amount !== 0n)
            throw Error("Preexisting strategy inventory");
    }
    const payer = details[3];
    if (!payer ||
        payer.executable ||
        !payer.owner.equals(PublicKey.default) ||
        !Number.isSafeInteger(payer.lamports) ||
        payer.lamports < policy.nativeCostAllowanceLamports)
        throw Error("Insufficient simulation fee payer");
    const marks = await inputs.marks(v, minSlot);
    if (!Number.isSafeInteger(marks.slot) ||
        Math.abs(minSlot - marks.slot) > policy.maxMarkSlotDistance ||
        marks.solUpperMicroUsd <= 0n ||
        marks.debtLowerMicroUsd <= 0n ||
        marks.debtUpperMicroUsd < marks.debtLowerMicroUsd ||
        marks.collateralLowerMicroUsd <= 0n ||
        marks.collateralLowerMicroUsd > marks.solUpperMicroUsd)
        throw Error("Stale or invalid valuation bounds");
    const { solUpperMicroUsd: solMark, debtLowerMicroUsd: lower, debtUpperMicroUsd: upper, } = marks;
    const limit = (BigInt(policy.principalCapMicroUsd) * 1000000n) / upper;
    const principal = eligible < limit ? eligible : limit;
    if (principal <= 0n || principal >= 2n ** 64n - 1n)
        throw Error("Invalid principal");
    const amount = (((collateral * principal) / eligible) *
        BigInt(10000 - policy.collateralHaircutBps)) /
        10000n;
    if (!amount)
        throw Error("Insufficient fixed input");
    const surplus = unitsForUsd(ceilRatio((BigInt(policy.minNetMicroUsd + policy.sweepAllowanceMicroUsd) +
        ceilRatio(BigInt(policy.nativeCostAllowanceLamports) * solMark, 1000000000n)) *
        BigInt(10000 + policy.valuationMarginBps), 10000n), lower, 6);
    const context = { connection, signer, market: "main" as const };
    const loan = await getFlashloanIx({
        ...context,
        amount: new BN(String(principal)),
        asset: output,
        includeATASetup: false,
        includeWrapSol: false,
    });
    const liquidation = await getLiquidateIx({
        ...context,
        vaultId: v.id,
        debtAmount: new BN(String(principal)),
        includeATASetup: false,
    });
    const r = await inputs.route({
        inputMint: v.col,
        outputMint: v.debt,
        taker: String(signer),
        destinationTokenAccount: String(accounts[1]),
        amount,
        slippageBps: policy.slippageBps,
        maxAccounts: policy.routeAccounts,
    });
    const reviewed = await validateWhirlpoolRoute(connection, r, {
        signer,
        input,
        output,
        amount,
        slippageBps: policy.slippageBps,
        minContextSlot: accountContext.slot,
    });
    const { instruction: swap } = reviewed;
    const loanFee = BigInt(loan.feeAmount.toString());
    if (reviewed.floor < principal + loanFee + surplus ||
        reviewed.quoteThreshold < principal + loanFee + surplus)
        throw Error("Insufficient guaranteed surplus");
    if (loan.setupIxs.length || loan.cleanupIxs.length)
        throw Error("Unexpected flash setup or cleanup");
    const flashProgram = "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS", vaultProgram = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
    if (String(loan.borrowIx.programId) !== flashProgram ||
        String(loan.paybackIx.programId) !== flashProgram ||
        !liquidation.ixs.length ||
        liquidation.ixs.some((ix) => String(ix.programId) !== vaultProgram))
        throw Error("Unexpected lending instruction");
    if ([loan.borrowIx, ...liquidation.ixs, swap, loan.paybackIx].some((ix) => ix.keys.some((k) => k.pubkey.equals(reserve) || k.pubkey.equals(dest))))
        throw Error("Reserve in pre-transfer instruction");
    const reset = resetTradingAccounts(signer, [input, output]);
    const ixs = [
        ...reset,
        ...loan.setupIxs,
        loan.borrowIx,
        ...liquidation.ixs,
        swap,
        loan.paybackIx,
        createTransferCheckedInstruction(accounts[1], output, dest, signer, surplus, 6),
        ...loan.cleanupIxs,
    ];
    const expectedOwned = new Set([...accounts, dest, signer].map(String));
    const otherWritable = [
        ...new Set(ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => String(k.pubkey)))),
    ]
        .filter((address) => !expectedOwned.has(address))
        .map((address) => new PublicKey(address));
    const otherState = await connection.getMultipleAccountsInfoAndContext(otherWritable, { minContextSlot: reviewed.contextSlot });
    for (const [i, info] of otherState.value.entries()) {
        if (!info ||
            !info.owner.equals(TOKEN_PROGRAM_ID) ||
            info.data.length !== 165)
            continue;
        const token = unpackAccount(otherWritable[i], info, TOKEN_PROGRAM_ID);
        if ([token.owner, token.delegate, token.closeAuthority].some((k) => k && (k.equals(signer) || k.equals(reserve))))
            throw Error("Unisolated writable treasury token account");
    }
    const { context: blockhashContext, value: bh } = await connection.getLatestBlockhashAndContext({
        minContextSlot: Math.max(otherState.context.slot, reviewed.contextSlot, accountContext.slot),
    });
    if (blockhashContext.slot - minSlot > policy.maxStateSlotDistance ||
        blockhashContext.slot < minSlot)
        throw Error("State aged out during composition");
    const stages = {
        borrow: ixs.indexOf(loan.borrowIx),
        liquidate: ixs.indexOf(liquidation.ixs.at(-1)!),
        swap: ixs.indexOf(swap),
        repay: ixs.indexOf(loan.paybackIx),
    };
    const { tx, wire } = compileProtected(ixs, signer, bh, policy);
    return {
        tx,
        wire,
        ixs,
        stages,
        principal,
        loanFee,
        amount,
        surplus,
        marks,
        accounts,
        dest,
        signer,
        reserve,
        input,
        output,
        details,
        bh,
        policy,
        slots: {
            discovery: minSlot,
            preBalances: accountContext.slot,
            pool: reviewed.contextSlot,
            writableAudit: otherState.context.slot,
            blockhash: blockhashContext.slot,
        },
    };
}
export function compileProtected(ixs: TransactionInstruction[], signer: PublicKey, bh: {
    blockhash: string;
    lastValidBlockHeight: number;
}, policy: CompositePolicy) {
    const finished = startExecutionSpan("compileProtected");
    validatePolicy(policy);
    if (ixs.length > policy.maxTrace)
        throw Error("Instruction trace exceeds policy");
    if (ixs.some((ix) => ix.keys.some((k) => k.isSigner && !k.pubkey.equals(signer))))
        throw Error("Additional signer");
    const accountCount = new Set([
        String(signer),
        ...ixs.flatMap((ix) => [
            String(ix.programId),
            ...ix.keys.map((k) => String(k.pubkey)),
        ]),
    ]).size;
    if (accountCount > policy.maxAccounts)
        throw Error(`Account limit (requires ${accountCount}, policy permits ${policy.maxAccounts})`);
    const message = kit.pipe(kit.createTransactionMessage({ version: 1 }), (m) => kit.setTransactionMessageFeePayer(kit.address(String(signer)), m), (m) => kit.setTransactionMessageLifetimeUsingBlockhash({
        blockhash: kit.blockhash(bh.blockhash),
        lastValidBlockHeight: BigInt(bh.lastValidBlockHeight),
    }, m), (m) => kit.setTransactionMessageConfig({
        computeUnitLimit: policy.computeUnitLimit,
        loadedAccountsDataSizeLimit: policy.loadedAccountsDataSizeLimit,
        priorityFeeLamports: BigInt(policy.priorityFeeLamports),
    }, m), (m) => kit.appendTransactionMessageInstructions(ixs.map(adapter), m));
    const tx = kit.compileTransaction(message);
    const wire = kit.getBase64EncodedWireTransaction(tx);
    const size = Buffer.byteLength(wire, "base64");
    if (size > kit.getTransactionSizeLimit(tx))
        throw Error("Wire size limit");
    if (size > policy.maxWireBytes)
        throw Error("Wire size exceeds policy");
    finished();
    return { wire, tx };
}
type Built = Awaited<ReturnType<typeof buildComposite>>;
type AccountSnapshot = NonNullable<Built["details"][number]>;
function unpackOwned(state: AccountSnapshot[], b: Built) {
    if (state.length !== 4 ||
        !state[3].owner.equals(PublicKey.default) ||
        state[3].executable)
        throw Error("Missing native payer snapshot");
    for (const a of state)
        if (!Number.isSafeInteger(a.lamports) || a.lamports < 0)
            throw Error("Imprecise account lamports");
    const rows = [...b.accounts, b.dest].map((key, i) => {
        const row = unpackAccount(key, state[i], TOKEN_PROGRAM_ID);
        const owner = i === 2 ? b.reserve : b.signer;
        if (!row.mint.equals(i === 0 ? b.input : b.output) ||
            !row.owner.equals(owner) ||
            !row.isInitialized ||
            row.isFrozen ||
            row.delegate ||
            (row.closeAuthority && !row.closeAuthority.equals(owner)))
            throw Error("Unexpected strategy or reserve token account");
        return row;
    });
    const amounts = rows.map((a) => a.amount);
    const backing = rows.reduce((sum, row, i) => sum + BigInt(state[i].lamports) - (row.isNative ? row.amount : 0n), 0n);
    return {
        native: BigInt(state[3].lamports),
        backing,
        collateral: amounts[0],
        debt: amounts[1],
        reserve: amounts[2],
    };
}
function signedMark(units: bigint, low: bigint, high: bigint, scale: bigint) {
    return units >= 0n ? (units * low) / scale : -ceilRatio(-units * high, scale);
}
export function reconcileComposite(b: Built, after: AccountSnapshot[]) {
    const before = unpackOwned(b.details.map((x) => {
        if (!x)
            throw Error("Missing initial snapshot");
        return x;
    }), b);
    const post = unpackOwned(after, b);
    const reserveDelta = post.reserve - before.reserve, debtDelta = post.debt - before.debt;
    if (reserveDelta !== b.surplus)
        throw Error("Reserve change differs from required transfer");
    const debtUnits = reserveDelta + debtDelta, collateralUnits = post.collateral - before.collateral;
    const nativeDelta = post.native - before.native, backingDelta = post.backing - before.backing;
    if (!b.input.equals(NATIVE_MINT))
        throw Error("Missing collateral valuation model");
    const netSol = nativeDelta + backingDelta + collateralUnits;
    const netMicroUsd = signedMark(netSol, b.marks.collateralLowerMicroUsd, b.marks.solUpperMicroUsd, 1000000000n) +
        signedMark(debtUnits, b.marks.debtLowerMicroUsd, b.marks.debtUpperMicroUsd, 1000000n) -
        BigInt(b.policy.sweepAllowanceMicroUsd);
    return {
        before,
        after: post,
        nativeDelta,
        tokenBackingDelta: backingDelta,
        collateralUnits,
        tradingDebtDelta: debtDelta,
        reserveDelta,
        totalRetainedDebtUnits: debtUnits,
        netSolLamports: netSol,
        netMicroUsd,
    };
}
export function verifyFlowBalances(result: {
    after: {
        collateral: bigint;
    };
    totalRetainedDebtUnits: bigint;
}, flows: ReturnType<typeof protocolFlows>) {
    if (result.after.collateral !== flows.collateralSeized - flows.collateralSold ||
        result.totalRetainedDebtUnits !==
            flows.swapOutput - flows.liquidatedDebt - flows.flashFee)
        throw Error("Protocol trace does not reconcile to owned balances");
}
export function verifyResources(value: {
    unitsConsumed?: number;
    loadedAccountsDataSize?: number;
    innerInstructions?: {
        index?: number;
        instructions: {
            programIdIndex: number;
        }[];
    }[] | null;
}, built: Pick<Built, "policy" | "ixs"> & {
    tx: Pick<kit.Transaction, "messageBytes">;
}) {
    const units = value.unitsConsumed, load = value.loadedAccountsDataSize;
    if (!Number.isSafeInteger(units) ||
        !units ||
        units < 0 ||
        units > built.policy.computeUnitLimit)
        throw Error("Missing or excessive compute use");
    if (!Number.isSafeInteger(load) ||
        !load ||
        load < 0 ||
        load > built.policy.loadedAccountsDataSizeLimit)
        throw Error("Missing or excessive loaded account bytes");
    if (!Array.isArray(value.innerInstructions))
        throw Error("Missing instruction trace");
    const addresses = kit
        .getCompiledTransactionMessageDecoder()
        .decode(built.tx.messageBytes).staticAccounts;
    const programs = new Set(built.ixs.map((ix) => String(ix.programId)));
    for (const program of [
        "11111111111111111111111111111111",
        "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC",
        "jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc",
        "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    ])
        programs.add(program);
    const nested = value.innerInstructions.flatMap((group) => group.instructions);
    for (const group of value.innerInstructions) {
        const parent = group.index === undefined ? undefined : built.ixs[group.index];
        for (const ix of group.instructions)
            if (!programs.has(addresses[ix.programIdIndex]) &&
                !(addresses[ix.programIdIndex] === String(marketTokenProgram(usdgMint)) && parent && whirlpoolUsesUsdg(parent)))
                throw Error("Unreviewed invoked program: " + addresses[ix.programIdIndex]);
    }
    const trace = built.ixs.length + nested.length;
    if (trace > built.policy.maxTrace)
        throw Error("Instruction trace exceeds policy");
    return { units, loadedBytes: load, trace };
}
export function whirlpoolUsesUsdg(ix: TransactionInstruction) {
    if (String(ix.programId) !== "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc")
        return false;
    const id = ix.data.subarray(0, 8);
    const pairRoles = ix.data.length === 43 && ix.keys.length === 15 && id.equals(Buffer.from([43, 4, 237, 11, 26, 201, 30, 98])) ? [[5, 0], [6, 1]] :
        ix.data.length === 60 && ix.keys.length === 24 && id.equals(Buffer.from([186, 143, 209, 29, 254, 2, 194, 117])) ? [[2, 5], [3, 6], [4, 7]] : [];
    return pairRoles.some(([mint, program]) => String(ix.keys[mint].pubkey) === usdgMint &&
        ix.keys[program].pubkey.equals(marketTokenProgram(usdgMint)) &&
        !ix.keys[mint].isSigner && !ix.keys[mint].isWritable && !ix.keys[program].isSigner && !ix.keys[program].isWritable);
}
export async function composite(connection: Connection, v: Vault, eligible: bigint, collateral: bigint, minSlot: number, inputs: CompositeInputs & {
    simulate: SimulationTransport;
}) {
    const b = await buildComposite(connection, v, eligible, collateral, minSlot, inputs);
    const simConfig = {
        encoding: "base64",
        sigVerify: false,
        commitment: "confirmed",
        minContextSlot: b.slots.blockhash,
        innerInstructions: true,
        accounts: {
            encoding: "base64",
            addresses: [...b.accounts, b.dest, b.signer].map(String),
        },
    };
    let simulation = await inputs.simulate(b.wire, simConfig), verificationError: string | null = null;
    let evidence, resources, calibration, wire = b.wire;
    try {
        if (simulation?.value?.err !== null)
            throw Error("Initial composite simulation failed");
        const first = verifyResources(simulation.value, b);
        const testedCuLimit = Number(ceilRatio(BigInt(first.units) * BigInt(10000 + b.policy.computeHeadroomBps), 10000n));
        if (testedCuLimit > b.policy.computeUnitLimit)
            throw Error("Compute headroom exceeds policy");
        const testedPolicy = { ...b.policy, computeUnitLimit: testedCuLimit };
        wire = compileProtected(b.ixs, b.signer, b.bh, testedPolicy).wire;
        calibration = { measured: first, computeUnitLimit: testedCuLimit };
        simulation = await inputs.simulate(wire, simConfig);
        if (simulation?.value?.err !== null)
            throw Error("Final composite simulation failed");
        if (!Number.isSafeInteger(simulation.context?.slot) ||
            simulation.context.slot < b.slots.blockhash ||
            simulation.context.slot - minSlot > b.policy.maxStateSlotDistance)
            throw Error("Stale simulation");
        resources = verifyResources(simulation.value, {
            ...b,
            policy: testedPolicy,
        });
        if (!Array.isArray(simulation.value.accounts))
            throw Error("Missing token or payer snapshots");
        const rows = simulation.value.accounts.map((r: {
            owner: string;
            data: [
                string,
                string
            ];
        }) => {
            if (!r || r.data?.[1] !== "base64")
                throw Error("Missing simulated balance");
            return {
                ...r,
                owner: new PublicKey(r.owner),
                data: Buffer.from(r.data[0], "base64"),
            };
        });
        const flows = protocolFlows(simulation.value.innerInstructions, {
            keys: kit.getCompiledTransactionMessageDecoder().decode(b.tx.messageBytes)
                .staticAccounts,
            debt: String(b.accounts[1]),
            collateral: String(b.accounts[0]),
            principal: b.principal,
            fee: b.loanFee,
            fixedInput: b.amount,
            stages: b.stages,
        });
        const result = reconcileComposite(b, rows);
        verifyFlowBalances(result, flows);
        const feeLamports = simulation.value.fee;
        if (!Number.isSafeInteger(feeLamports) ||
            feeLamports <= 0 ||
            feeLamports > b.policy.nativeCostAllowanceLamports ||
            result.nativeDelta + result.tokenBackingDelta !== -BigInt(feeLamports))
            throw Error("Unverified payer fee or unexpected native cost");
        if (result.netMicroUsd < BigInt(b.policy.minNetMicroUsd))
            throw Error("Net execution contribution below policy");
        evidence = JSON.parse(JSON.stringify({ ...result, feeLamports, flows }, (_, v) => typeof v === "bigint" ? String(v) : v));
    }
    catch (e) {
        verificationError = e instanceof Error ? e.message : "Unverified composite";
    }
    return {
        status: verificationError ? "compositeRejected" : "unsignedSimulation",
        verificationError,
        calibration,
        resources,
        reconciliation: evidence,
        simulation,
        principal: String(b.principal),
        flashFee: String(b.loanFee),
        requiredSurplus: String(b.surplus),
        swapInput: String(b.amount),
        contextSlots: b.slots,
        lastValidBlockHeight: b.bh.lastValidBlockHeight,
        unsignedWireBase64: wire,
        wireSha256: createHash("sha256")
            .update(Buffer.from(wire, "base64"))
            .digest("hex"),
    };
}
export async function compositeWithSizing(connection: Connection, v: Vault, eligible: bigint, collateral: bigint, minSlot: number, inputs: CompositeInputs & {
    simulate: SimulationTransport;
}) {
    const sizing: {
        principalCap: number;
        slippageBps: number;
        outcome: string;
    }[] = [];
    for (const { cap, slippage } of sizingSchedule(inputs.policy)) {
        const policy = {
            ...inputs.policy,
            principalCapMicroUsd: cap,
            slippageBps: slippage,
        };
        try {
            const trial = await composite(connection, v, eligible, collateral, minSlot, { ...inputs, policy });
            sizing.push({
                principalCap: cap,
                slippageBps: slippage,
                outcome: trial.status,
            });
            return { ...trial, sizing };
        }
        catch (cause) {
            if (!(cause instanceof Error) ||
                cause.message !== "Insufficient guaranteed surplus")
                throw cause;
            sizing.push({
                principalCap: cap,
                slippageBps: slippage,
                outcome: cause.message,
            });
        }
    }
    return {
        status: "candidateRejected",
        reason: "Insufficient guaranteed surplus at all configured sizes",
        sizing,
    };
}
