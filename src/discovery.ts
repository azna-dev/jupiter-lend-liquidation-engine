import type { ActorLiquidation } from "./actor-liquidation.ts";
import BN from "bn.js";
import { startExecutionSpan, withRequestPurpose } from "./execution-latency.ts";
import { bindMarketTicks } from "./market-ticks.ts";
import { beginMarketLayout } from "./market-state.ts";
import { getLiquidateIx, getVaultsProgram } from "@jup-ag/lend/borrow";
import { associatedTokenAddress } from "./derived-address.ts";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { ComputeBudgetProgram, Connection, PublicKey, TransactionMessage, VersionedTransaction, } from "@solana/web3.js";
const vaultProgram = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
type Liquidation = Awaited<ReturnType<typeof getLiquidateIx>>;
export type SealedLiquidation = (floor: bigint) => Promise<Liquidation>;
export async function discover(connection: Connection, vaultId: number, minContextSlot: number, signer: PublicKey, requestedDebt: bigint = 2n ** 64n - 1n, thresholdTick?: number, retainSealed?: (build: SealedLiquidation) => void, retainSnapshot?: (build: SealedLiquidation) => void, validatedBlockhash?: string, actorLayout?: ActorLiquidation) {
    if (retainSealed && connection.rpcEndpoint !== "http://sealed-fixture.invalid")
        throw Error("Prepared liquidation requires a private isolated bank");
    if (requestedDebt <= 0n || requestedDebt >= 2n ** 64n)
        throw Error("Invalid discovery debt amount");
    const startedAt = Date.now();
    const sdk = startExecutionSpan("discover.sdk");
    const layoutEpoch = retainSnapshot && beginMarketLayout(connection, minContextSlot);
    if (actorLayout && (!retainSealed || !validatedBlockhash))
        throw Error("Native actor discovery requires an exact isolated bank");
    const native = actorLayout?.(thresholdTick);
    const built = native?.discovery ?? await withRequestPurpose("liquidationSdk", () => getLiquidateIx({
        signer,
        to: PublicKey.default,
        vaultId,
        connection,
        market: "main",
        includeATASetup: false,
        absorb: false,
        debtAmount: new BN(String(requestedDebt)),
    }));
    const bound = native || thresholdTick === undefined ? built :
        await bindMarketTicks(built, connection, signer, vaultId, thresholdTick);
    const { accounts: a, ixs, addressLookupTableAccounts } = bound;
    const localLayout = layoutEpoch?.() === true;
    const instructions = [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1000000 }),
        createAssociatedTokenAccountIdempotentInstruction(signer, a.signerTokenAccount, signer, a.borrowToken, a.borrowTokenProgram),
        createAssociatedTokenAccountIdempotentInstruction(signer, a.toTokenAccount, a.to, a.supplyToken, a.supplyTokenProgram),
        ...ixs,
    ];
    const sdkBuiltAt = Date.now();
    sdk();
    const simulate = startExecutionSpan("discover.simulationAndBlockhash");
    const blockhash = validatedBlockhash ?? (await connection.getLatestBlockhash({ minContextSlot })).blockhash;
    const message = new TransactionMessage({
        payerKey: signer,
        recentBlockhash: blockhash,
        instructions,
    }).compileToV0Message(addressLookupTableAccounts);
    const sim = await withRequestPurpose("discoverySentinel", () => connection.simulateTransaction(new VersionedTransaction(message), { commitment: "confirmed", minContextSlot, sigVerify: false }));
    simulate();
    const index = instructions.length - 1;
    const decision = parseDiscovery(sim.value.logs, sim.value.err, index);
    const retain = retainSealed ?? (localLayout && sim.context.slot === minContextSlot ? retainSnapshot : undefined);
    if (native && retain && decision.status === "discoveryOnly") {
        retain(native.protected);
    }
    else if (retain && decision.status === "discoveryOnly") {
        const accounts = { ...a, to: signer, toTokenAccount: associatedTokenAddress(a.supplyToken, signer, false, a.supplyTokenProgram) };
        let used = false;
        retain(async (floor) => {
            if (used || floor <= 0n || floor >= 1n << 128n)
                throw Error("Expired preparation or invalid collateral bound");
            used = true;
            if (!retainSealed)
                startExecutionSpan("discover.specializeSnapshotLayout")();
            const program = getVaultsProgram({ connection, signer, market: "main" });
            const protectedIx = await program.methods.liquidate(new BN(requestedDebt.toString()), new BN(floor.toString()), false, { direct: {} }, Buffer.from(bound.remainingAccountsIndices)).accounts(accounts)
                .remainingAccounts(bound.remainingAccounts).instruction();
            return { ...bound, accounts, ixs: [...ixs.slice(0, -1), protectedIx] };
        });
    }
    return {
        ...decision,
        dependencies: [
            ...new Set(ixs.flatMap((ix) => ix.keys.map((k) => k.pubkey.toBase58()))),
        ],
        sdkBuildMs: sdkBuiltAt - startedAt,
        blockhashAndDiscoverySimulationMs: Date.now() - sdkBuiltAt,
        simulationSlot: sim.context.slot,
        simulationError: sim.value.err,
        logs: sim.value.logs,
        unitsConsumed: sim.value.unitsConsumed,
    };
}
export function parseDiscovery(logs: string[] | null, err: unknown, instructionIndex: number) {
    const fail = () => ({ status: "discoveryError" as const, result: undefined });
    const instructionError = (err as {
        InstructionError?: unknown[];
    } | null)
        ?.InstructionError;
    if (instructionError?.[0] !== instructionIndex ||
        (instructionError[1] as {
            Custom?: number;
        } | null)?.Custom !== 6021 ||
        !logs)
        return fail();
    const stack: string[] = [];
    let result: string[] | undefined;
    for (const line of logs) {
        const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
        if (invoke) {
            if (Number(invoke[2]) !== stack.length + 1)
                return fail();
            stack.push(invoke[1]);
            if (stack.length === 1)
                result = undefined;
            continue;
        }
        const end = /^Program (\w+) (success|failed: .*)$/.exec(line);
        if (end) {
            if (stack.pop() !== end[1])
                return fail();
            continue;
        }
        if (stack.length === 1 && stack[0] === vaultProgram) {
            const match = /^Program log: VaultLiquidationResult: \[(\d+),\s*(\d+),\s*(-?\d+)\]$/.exec(line);
            if (match) {
                if (result)
                    return fail();
                result = match.slice(1);
            }
        }
    }
    if (!result ||
        stack.length ||
        logs.at(-1) !==
            "Program " + vaultProgram + " failed: custom program error: 0x1785")
        return fail();
    const col = BigInt(result[0]), debt = BigInt(result[1]);
    if ((col === 0n) !== (debt === 0n))
        return fail();
    return {
        status: col === 0n ? ("noOpportunity" as const) : ("discoveryOnly" as const),
        result,
    };
}
