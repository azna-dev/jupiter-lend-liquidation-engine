import * as kit from "@solana/kit";
import { PublicKey, SYSVAR_RENT_PUBKEY, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, ComputeBudgetProgram } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction as createAta } from "@solana/spl-token";
import { associatedTokenAddress as ata } from "./derived-address.ts";
import { borrowPda } from "@jup-ag/lend";
import { marketKeys, binaryKeys, assessHealth, type ShadowMarket, type ShadowCapture } from "./shadow-bank.ts";
import { FixtureBank } from "./fixture-bank.ts";
import { fixtureIdentities, fixturePublicActor } from "./fixture-borrower-plan.ts";
import { sendSetup, fixtureTokenAmount } from "./fixture-prepare.ts";
import { signedFixtureTransaction } from "./fixture-execution.ts";
import { compileProtected, verifyResources } from "./composite.ts";
import { loadCompositePolicy } from "./composite-policy.ts";
import { repaymentPath } from "./market-repayment.ts";
import { fixedPoolKeys, mints } from "./eurc-pool-wire.ts";
import { buildMarketAtomic, marketTokens } from "./market-composite.ts";
import { marketCleanup } from "./market-cleanup.ts";
import { readFileSync } from "node:fs";
import { eurcReserveUnits } from "./eurc-composite.ts";
import { alternativeProgram } from "./live-meteora.ts";
import { withCandidateCapture } from "./shadow-bank.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import { inspectFixtureMarketWire } from "./live-signer.ts";
import { verifyMarketTrace } from "./live-flows.ts";
import { readMarketPoolBank } from "./market-state.ts";
import { cleanupMinimum } from "./cleanup-floor.ts";
import { monitoredDecimals, monitoredMarket } from "./market-registry.ts";
import { marketTokenProgram } from "./market-token.ts";
import { pilot } from "./ledger.ts";
import type { VenueEvaluator } from "./venue-repayment-plan.ts";
let fallbackKeys: ReturnType<typeof fixtureIdentities> | undefined;
const usdc = new PublicKey(mints[1]);
const reserveAta = ata(usdc, fixturePublicActor.reserve);
function operatorKeys(m: ShadowMarket) {
    return [fixturePublicActor.payer, fixturePublicActor.reserve, reserveAta, ...marketTokens(m).map(k => ata(k, fixturePublicActor.payer))];
}
export function marketSimulationKeys(m: ShadowMarket) {
    const keys = [...marketKeys(m), ...operatorKeys(m), ...marketTokens(m),
        SystemProgram.programId, ComputeBudgetProgram.programId, SYSVAR_RENT_PUBKEY, SYSVAR_INSTRUCTIONS_PUBKEY,
        ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, marketTokenProgram(m.col), marketTokenProgram(m.debt), ata(new PublicKey(m.col), PublicKey.default, true),
        borrowPda.getVaultMetadata(m.id, "main"), ...repaymentPath(m.col, m.debt).map(l => l.pool)];
    return [...new Set(keys.map(String))].filter(k => !binaryKeys.has(k));
}
export function initialMarketKeys(m: ShadowMarket) {
    const seeds = JSON.parse(readFileSync(new URL("../config/market-capture-keys.json", import.meta.url), "utf8"));
    const watched = monitoredMarket(m.id);
    return [...new Set<string>([...marketSimulationKeys(m), ...(seeds[m.id] ?? [
                ...watched.fixedAccounts, ...watched.repaymentWatchAccounts, ...watched.flashAccounts, watched.lookupTable
            ])])].filter(k => !binaryKeys.has(k));
}
export async function evaluateMarketCapture(s: ShadowCapture, m: ShadowMarket, mark?: {
    slot: number;
    atMs: number;
    solUpper: string;
    usdcUpper: string;
    lower: string;
    debtUpper?: string;
    debtLower?: string;
    collateralUpper?: string;
    collateralLower?: string;
}, qualified?: readonly string[], threshold?: number, runtimeView?: ResidentViewIdentity) {
    if (!mark || !mark.debtUpper || !mark.debtLower || !mark.collateralUpper || !mark.collateralLower ||
        Math.abs(mark.slot - s.slot) > 48 || s.capturedAt - mark.atMs > 60000 ||
        mark.atMs > s.capturedAt + 5000)
        return { status: "needsCurrentUsdcMark" as const };
    const { debtUpper, debtLower, collateralUpper, collateralLower } = mark;
    const currentMark = mark;
    const work: Record<string, {
        wallMs: number;
        threadCpuMs: number;
    }> = {};
    const profile = process.env.JUPITER_BENCH_ID || process.env.JUPITER_PROFILE_ECONOMICS === "1";
    let wall = performance.now(), cpu = profile ? process.threadCpuUsage() : { user: 0, system: 0 };
    const checkpoint = profile ? (stage: string) => {
        const now = performance.now(), next = process.threadCpuUsage();
        work[stage] = { wallMs: now - wall, threadCpuMs: (next.user + next.system - cpu.user - cpu.system) / 1000 };
        wall = now;
        cpu = next;
    } : undefined;
    async function evaluateInBank(bank: FixtureBank) {
        checkpoint?.("installCandidateView");
        const policy = loadCompositePolicy();
        const debtUnit = 10n ** BigInt(monitoredDecimals(m.debt));
        const debtMark = BigInt(debtUpper);
        if (debtMark <= 0n || BigInt(currentMark.lower) <= 0n || BigInt(currentMark.solUpper) <= 0n)
            throw Error("Invalid market marks");
        const ceiling = BigInt(policy.principalCapMicroUsd) * debtUnit / debtMark;
        const choices = qualified?.map(BigInt).filter(p => p > 0n && p <= ceiling).sort((a, b) => a > b ? -1 : a < b ? 1 : 0);
        if (choices && !choices.length)
            return { status: "noQualifiedSizeBelowMarketCap" as const };
        const principal = choices?.[0] ?? 300000000n * debtUnit / debtMark;
        const surplus = eurcReserveUnits(policy, { slot: currentMark.slot, usdcLowerMicroUsd: BigInt(currentMark.lower),
            solUpperMicroUsd: BigInt(currentMark.solUpper), eurcUpperMicroUsd: debtMark });
        const missing = new Promise<{
            status: "incompleteClosure";
            needed: string[];
        }>(resolve => {
            bank.onMissingRead = (needed) => resolve({ status: "incompleteClosure" as const, needed });
        });
        const valuation = { lower: new Map([[m.col, BigInt(collateralLower)], [m.debt, BigInt(debtLower)]]),
            upper: new Map([[m.col, BigInt(collateralUpper)], [m.debt, BigInt(debtUpper)], [String(usdc), BigInt(currentMark.usdcUpper)]]),
            cashLower: BigInt(currentMark.lower), cashUpper: BigInt(currentMark.usdcUpper), debtUpper: debtMark, solUpper: BigInt(currentMark.solUpper) };
        const outcome = await Promise.race([simulateMarket(bank, s, m, principal, surplus, valuation, threshold, checkpoint), missing]);
        const output = outcome.status === "cashCycleSimulationSettled" && qualified && "borrowedDebtUsed" in outcome &&
            outcome.borrowedDebtUsed !== undefined && outcome.collateralDiscovered !== undefined && outcome.bindThreshold !== undefined ?
            { route: "reference-markets" as const, marketId: m.id, sourceSlot: s.slot, observedAtMs: s.capturedAt, principal: String(principal), discoveryTerms: { schema: 1 as const, marketId: m.id, slot: s.slot,
                    principal: String(principal), debt: outcome.borrowedDebtUsed, collateral: outcome.collateralDiscovered, bindThreshold: outcome.bindThreshold } } : undefined;
        return { ...outcome, valuation: mark, output, ...(profile ? { work } : {}) };
    }
    return withCandidateCapture<Awaited<ReturnType<typeof evaluateInBank>>>(s, evaluateInBank, runtimeView);
}
type Valuation = {
    lower: Map<string, bigint>;
    upper: Map<string, bigint>;
    cashLower: bigint;
    cashUpper: bigint;
    debtUpper: bigint;
    solUpper: bigint;
};
export async function simulateMarket(bank: FixtureBank, s: ShadowCapture, m: ShadowMarket, principal: bigint, protectedUsdc: bigint, valuation?: Valuation, threshold?: number, checkpoint?: (stage: string) => void, venues?: VenueEvaluator) {
    if (!(bank instanceof FixtureBank) || bank.connection.rpcEndpoint !== "http://sealed-fixture.invalid" ||
        bank.vm.getClock().slot !== BigInt(s.slot) || principal <= 0n || protectedUsdc <= 0n)
        throw Error("Invalid isolated market simulation");
    const { payer, reserve } = fallbackKeys ??= fixtureIdentities();
    const path = repaymentPath(m.col, m.debt);
    const dependencies = new Set(marketSimulationKeys(m));
    for (const leg of path) {
        const row = s.rows[leg.pool];
        if (row)
            for (const k of fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, row, payer.publicKey))
                dependencies.add(k);
    }
    const missing = [...dependencies].filter(k => !Object.hasOwn(s.rows, k) && !binaryKeys.has(k));
    if (missing.length)
        return { status: "incompleteClosure" as const, needed: missing };
    if (operatorKeys(m).some(k => s.rows[String(k)] !== null || bank.vm.getAccount(kit.address(String(k))).exists))
        throw Error("Test operator requires proven absent accounts");
    const tokens = marketTokens(m);
    bank.fundFixtureAccount(String(payer.publicKey), 20000000n);
    checkpoint?.("closureAndAbsence");
    const setup = sendSetup(bank, payer, [...tokens.map(k => createAta(payer.publicKey, ata(k, payer.publicKey), payer.publicKey, k, marketTokenProgram(k))),
        createAta(payer.publicKey, reserveAta, reserve.publicKey, usdc)]);
    checkpoint?.("operatorSetup");
    const outcome = await runMarketCycle(bank, s, m, principal, protectedUsdc, valuation, threshold, checkpoint, venues);
    return { ...outcome, setupFeeLamports: setup.feeLamports };
}
export async function runMarketCycle(bank: FixtureBank, s: ShadowCapture, m: ShadowMarket, principal: bigint, protectedUsdc: bigint, valuation?: Valuation, threshold?: number, checkpoint?: (stage: string) => void, venues?: VenueEvaluator) {
    if (bank.connection.rpcEndpoint !== "http://sealed-fixture.invalid")
        throw Error("Expected isolated bank");
    const { payer, reserve } = fallbackKeys ??= fixtureIdentities();
    const tokens = marketTokens(m), policy = loadCompositePolicy();
    if (tokens.some(k => fixtureTokenAmount(bank, k, payer.publicKey) !== 0n))
        throw Error("Open inventory must be reconciled first");
    if (threshold === undefined) {
        const { h } = await assessHealth(bank, s, m);
        if (h.classification !== "inside-liquidation-band")
            return { status: "eligibilityExpired" as const };
        threshold = h.liquidationTick;
    }
    checkpoint?.("eligibilityAndInventory");
    const blockhash = await bank.connection.getLatestBlockhash();
    const poolBank = await readMarketPoolBank(bank.connection, m, payer.publicKey, s.slot);
    if (poolBank.slot !== s.slot)
        throw Error("Repayment and eligibility banks differ");
    const target = valuation ? (rent: bigint) => eurcReserveUnits(policy, { slot: s.slot, usdcLowerMicroUsd: valuation.cashLower,
        eurcUpperMicroUsd: valuation.debtUpper, solUpperMicroUsd: valuation.solUpper }, rent) : protectedUsdc;
    checkpoint?.("repaymentBank");
    const atomic = await buildMarketAtomic(bank.connection, m, payer.publicKey, reserve.publicKey, poolBank, threshold, principal, target, blockhash, policy, bank, checkpoint, undefined, undefined, undefined, undefined, venues);
    if (atomic.status !== "built")
        return atomic;
    const { tx, ixs, fee, debt, collateral } = atomic;
    const review = { owner: String(payer.publicKey), reserve: String(reserve.publicKey), tip: 0, policy, marketId: m.id,
        requestedPrincipal: String(principal), allowedPrincipals: [String(principal)] };
    const inspected = inspectFixtureMarketWire(Buffer.from(atomic.wire, "base64"), tx, { ...review, repaymentBank: poolBank, kind: "liquidation", minUsdc: atomic.surplus, branch: atomic.branch,
        fixtureVenue: venues ? { engine: venues, minimumSeized: atomic.minimumSeized, debtUsed: atomic.debt } : undefined });
    if (process.env.JUPITER_METEORA_REPAYMENT === "1" && atomic.repayment.swaps.some(s => alternativeProgram(String(s.instruction.programId)))) {
        const { inspectLiveWire } = await import("./live-signer.ts");
        inspectLiveWire(Buffer.from(atomic.wire, "base64"), tx, { ...review, repaymentBank: poolBank, kind: "liquidation", minUsdc: atomic.surplus, branch: atomic.branch });
    }
    const before = fixtureTokenAmount(bank, usdc, reserve.publicKey);
    const nativeBalance = () => bank.vm.getBalance(kit.address(String(payer.publicKey)))!;
    const nativeBefore = nativeBalance();
    checkpoint?.("inspectLiquidation");
    const execution = bank.send(await signedFixtureTransaction(bank, tx));
    if (!execution.success)
        return { status: "atomicSimulationRejected" as const, error: execution.error, logs: execution.logs.slice(-8) };
    checkpoint?.("fixtureSignAndExecute");
    verifyResources(execution, { policy, ixs, tx });
    verifyMarketTrace(execution.innerInstructions, inspected.message.staticAccounts, atomic);
    const reserveGain = fixtureTokenAmount(bank, usdc, reserve.publicKey) - before;
    if (reserveGain !== atomic.surplus)
        throw Error("Reserve receipt mismatch");
    const inventory = new Map(tokens.map(k => [String(k), fixtureTokenAmount(bank, k, payer.publicKey)]));
    const floors = valuation && new Map([...inventory].filter(([k]) => k !== String(usdc)).map(([k, n]) => [k,
        cleanupMinimum(n, monitoredDecimals(k), valuation.lower.get(k)!, valuation.cashUpper)]));
    if (valuation) {
        const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
        const exposure = [...inventory].reduce((sum, [k, n]) => sum + ceil(n * valuation.upper.get(k)!, 10n ** BigInt(monitoredDecimals(k))), 0n);
        const cost = ceil((BigInt(execution.feeLamports!) + (atomic.branch?.rentLamports ?? 0n)) * valuation.solUpper, 1000000000n);
        if (ceil((ceil(exposure * 5n, 100n) + cost) * 101n, 100n) > pilot.burst)
            return { status: "outsideMarketRiskLimit" as const };
    }
    checkpoint?.("verifyEffectsAndRisk");
    const cleanup = await marketCleanup(bank.connection, payer.publicKey, reserve.publicKey, m, inventory, s.slot, floors);
    checkpoint?.("cleanupBuild");
    let cleanupFee = 0n, cleanupHash: string | null = null;
    if (cleanup.ixs.length) {
        const close = compileProtected(cleanup.ixs, payer.publicKey, blockhash, policy);
        inspectFixtureMarketWire(Buffer.from(close.wire, "base64"), close.tx, { ...review, kind: "cleanup", minUsdc: cleanup.sweep });
        const receipt = bank.send(await signedFixtureTransaction(bank, close.tx));
        if (!receipt.success)
            return { status: "cleanupSimulationRejected" as const, error: receipt.error, logs: receipt.logs.slice(-8) };
        verifyResources(receipt, { policy, ixs: cleanup.ixs, tx: close.tx });
        if (receipt.feeLamports === null)
            throw Error("Missing cleanup transaction fee");
        cleanupFee = BigInt(receipt.feeLamports);
        cleanupHash = receipt.wireSha256;
    }
    const finalGain = fixtureTokenAmount(bank, usdc, reserve.publicKey) - before;
    const expense = atomic.branch?.rentLamports ?? 0n;
    if (execution.feeLamports === null || nativeBefore - nativeBalance() !== BigInt(execution.feeLamports) + cleanupFee + expense ||
        finalGain !== reserveGain + cleanup.sweep || tokens.some(k => fixtureTokenAmount(bank, k, payer.publicKey) !== 0n))
        throw Error("Simulated cash cycle leaves outstanding inventory or unmatched reserve proceeds");
    checkpoint?.("cleanupExecutionAndSettlement");
    return { status: "cashCycleSimulationSettled" as const, market: m.name, slot: s.slot, principal: String(principal), flashFee: String(fee),
        bindThreshold: atomic.bindThreshold, borrowedDebtUsed: String(debt), collateralDiscovered: String(collateral), reserveUsdcBaseUnits: String(reserveGain),
        finalReserveUsdcBaseUnits: String(finalGain), cleanupFeeLamports: String(cleanupFee),
        branchExpenseLamports: String(expense), nativeBefore: String(nativeBefore), nativeAfter: String(nativeBalance()),
        reserveBefore: String(before), reserveAfter: String(before + finalGain), cleanupHash,
        transactionFeeLamports: execution.feeLamports, compute: execution.unitsConsumed, wireBytes: execution.wireBytes,
        wireHash: execution.wireSha256, traderResiduals: Object.fromEntries(tokens.map(k => [String(k), String(fixtureTokenAmount(bank, k, payer.publicKey))])),
        ...(venues || process.env.JUPITER_METEORA_REPAYMENT === "1" ? { swapPrograms: atomic.repayment.swaps.map(sw => String(sw.instruction.programId)) } : {}) };
}
