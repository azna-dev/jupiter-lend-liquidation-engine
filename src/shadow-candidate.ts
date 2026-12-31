import { liquidationExposure, verifySimulatedBranch } from "./live-valuation.ts";
import type { branchProfileId } from "./eurc-branch.ts";
import { researchPrincipalPoints } from "./shadow-study-plan.ts";
import { pilot } from "./ledger.ts";
import * as kit from "@solana/kit";
import { getAssociatedTokenAddressSync as ata, createAssociatedTokenAccountIdempotentInstruction as createAta, } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { borrowPda } from "@jup-ag/lend";
import { fixtureIdentities } from "./fixture-borrower-plan.ts";
import { sendSetup } from "./fixture-prepare.ts";
import { applyCapture, withCandidateCapture, withCandidateTrial, assessHealth, markets, marketKeys, binaryKeys, type ShadowCapture, } from "./shadow-bank.ts";
import { discover } from "./discovery.ts";
import { mints, pools, pathKeys } from "./eurc-pool-wire.ts";
import { loadCompositePolicy } from "./composite-policy.ts";
import { getEurcInventory } from "./eurc-cleanup.ts";
import { tokenTransferTrace } from "./protocol-flows.ts";
import { signedFixtureTransaction } from "./fixture-execution.ts";
import type { ObserverTrace } from "./shadow-state.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import type { FixtureBank } from "./fixture-bank.ts";
const { payer, reserve } = fixtureIdentities();
const pub = (k: string) => new PublicKey(k);
const atas = mints.map((m) => ata(pub(m), payer.publicKey));
const dest = ata(pub(mints[1]), reserve.publicKey);
const overlay = [payer.publicKey, reserve.publicKey, ...atas, dest].map(String);
export type CandidateInput = {
    financialPreparation?: import("./financial-preparation.ts").FinancialPreparation;
    publishFinancialInput?: import("./execution-latency.ts").FinancialGraphInput;
    discoveryTerms?: import("./market-composite.ts").DiscoveryTerms;
    route: "sol-eurc" | "reference-markets";
    marketId?: number;
    sourceSlot: number;
    observedAtMs: number;
    principal: string;
    actorPlan?: import("./actor-market-plan.ts").ActorPlan;
    observerTrace?: ObserverTrace;
    validateObservedState?: () => boolean;
};
let staticKeys: readonly string[] | undefined;
export function candidateKeys(): readonly string[] {
    if (staticKeys)
        return staticKeys;
    const legacy = JSON.parse(gunzipSync(readFileSync("reports/sol-eurc/atomic-bank.json.gz")).toString());
    const sealed = JSON.parse(readFileSync("fixtures/controlled-sol-eurc/manifest.json", "utf8"));
    staticKeys = Object.freeze([
        ...new Set([
            ...marketKeys(markets[0]),
            ...Object.keys(legacy.accounts),
            ...sealed.accounts.map((r: {
                address: string;
            }) => r.address),
            ...overlay,
            ...mints,
            ...pools,
            String(borrowPda.getVaultMetadata(3, "main")),
        ]),
    ].filter((k) => !binaryKeys.has(k)));
    return staticKeys;
}
export function prepareCounterfactualOperator(bank: ReturnType<typeof applyCapture>, s: ShadowCapture) {
    for (const key of overlay) {
        if (s.rows[key] !== null)
            throw Error("Counterfactual operator address not verified absent " + key);
    }
    bank.fundFixtureAccount(String(payer.publicKey), 1000000000n);
    return sendSetup(bank, payer, [
        ...mints.map((m, i) => createAta(payer.publicKey, atas[i], payer.publicKey, pub(m))),
        createAta(payer.publicKey, dest, reserve.publicKey, pub(mints[1])),
    ]);
}
export async function evaluateCandidate(s: ShadowCapture, usdMark?: {
    slot: number;
    lower: string;
    solUpper: string;
    usdcUpper: string;
    eurcUpper: string;
    atMs: number;
}, maximumFromPriorQualification?: string, studyOnly = false, runtimeView?: ResidentViewIdentity) {
    async function evaluateInBank(bank: FixtureBank) {
        const health = await assessHealth(bank, s, markets[0]);
        if (health.h.classification !== "inside-liquidation-band")
            return { status: "eligibilityExpired" as const, health };
        const missing = new Promise<{
            status: string;
            needed: string[];
        }>((resolve) => {
            bank.onMissingRead = (needed) => resolve({ status: "incompleteClosure" as const, needed });
        });
        async function evaluate() {
            const needed = pools
                .flatMap((id, i) => pathKeys(i, s.rows[id] as unknown as Parameters<typeof pathKeys>[1], payer.publicKey))
                .filter((k) => !Object.hasOwn(s.rows, k) && !binaryKeys.has(k));
            if (needed.length)
                return { status: "incompleteClosure" as const, needed };
            prepareCounterfactualOperator(bank, s);
            const d = await discover(bank.connection, 3, s.slot, payer.publicKey);
            if (d.status !== "discoveryOnly" || !d.result)
                return {
                    status: d.status === "noOpportunity" ? "zeroSize" : "discoveryRejected",
                    discovery: d,
                };
            if (!usdMark ||
                Math.abs(usdMark.slot - s.slot) > 48 ||
                s.capturedAt - usdMark.atMs > 60000 ||
                usdMark.atMs > s.capturedAt + 5000)
                return { status: "needsCurrentUsdcMark" as const, discovery: d };
            const currentUsdMark = usdMark;
            const policy = loadCompositePolicy();
            const eur = health.feeds.find((f) => f.description === "EURC / USD"), sol = health.feeds.find((f) => f.description === "SOL / USD");
            if (!eur ||
                !sol ||
                eur.decimals !== 8 ||
                sol.decimals !== 8 ||
                BigInt(eur.answer) <= 0n ||
                BigInt(sol.answer) <= 0n)
                throw Error("Unsupported EURC valuation configuration");
            const upper = (n: string) => (BigInt(n) * 10050n + 999999n) / 1000000n;
            const max = (a: bigint, b: bigint) => (a > b ? a : b);
            const marks = {
                slot: usdMark.slot,
                solUpperMicroUsd: max(upper(sol.answer), BigInt(usdMark.solUpper)),
                eurcUpperMicroUsd: max(upper(eur.answer), BigInt(usdMark.eurcUpper)),
                usdcLowerMicroUsd: BigInt(usdMark.lower),
            };
            const cap = (BigInt(policy.principalCapMicroUsd) * 1000000n) /
                marks.eurcUpperMicroUsd;
            let principal = BigInt(d.result[1]) < cap ? BigInt(d.result[1]) : cap;
            if (maximumFromPriorQualification !== undefined) {
                const prior = BigInt(maximumFromPriorQualification);
                if (prior <= 0n)
                    throw Error("Invalid prior candidate ceiling");
                if (prior < principal)
                    principal = prior;
            }
            let trialPrincipals: bigint[];
            let branchProfile: typeof branchProfileId | undefined;
            if (studyOnly) {
                trialPrincipals = researchPrincipalPoints.map(BigInt);
            }
            else {
                const { qualificationForFixture } = await import("./pilot-release.ts");
                const qualified = qualificationForFixture(readFileSync("fixtures/controlled-sol-eurc/manifest.sha256", "utf8").trim());
                if (!qualified.controlled.passed)
                    throw Error("Missing qualified EURC mechanical gate");
                trialPrincipals = qualified.controlled.principals.map((p: string) => BigInt(p));
                branchProfile = qualified.branchProfile;
            }
            if (!trialPrincipals.some((p) => p <= principal))
                return {
                    status: studyOnly ? "noStudySizeBelowNaturalMaximum" : "noQualifiedSizeBelowNaturalMaximum",
                    naturalMaximum: String(principal),
                    discovery: d,
                };
            const { buildSizedEurcComposite } = await import("./eurc-composite.ts");
            const exposureTrials: {
                principal: string;
                reservedDownsideMicroUsd: string;
                wireHash: string;
            }[] = [];
            let sizeLimit = principal;
            while (trialPrincipals.some((p) => p <= sizeLimit)) {
                async function evaluateTrial(trialBank: FixtureBank) {
                    const at = Date.now();
                    const trade = await buildSizedEurcComposite(trialBank.connection, {
                        signer: payer.publicKey,
                        reserve: reserve.publicKey,
                        minSlot: s.slot,
                        principal: sizeLimit,
                        marks,
                        policy,
                        branchProfile,
                    }, trialPrincipals, trialBank);
                    const built = Date.now();
                    const before = await getEurcInventory(trialBank.connection, payer.publicKey, reserve.publicKey, s.slot);
                    const beforeLamports = trialBank.vm.getBalance(kit.address(String(payer.publicKey)))!;
                    const wire = await signedFixtureTransaction(trialBank, trade.tx), result = trialBank.send(wire);
                    const afterLamports = trialBank.vm.getBalance(kit.address(String(payer.publicKey)))!;
                    const after = await getEurcInventory(trialBank.connection, payer.publicKey, reserve.publicKey, s.slot);
                    if (!result.success)
                        return {
                            status: "fullSimulationRejected" as const,
                            health,
                            discovery: d,
                            result,
                        };
                    const delta = after.reserveUsdc - before.reserveUsdc;
                    if (delta !== trade.surplus ||
                        [before.wsol, before.usdc, before.eurc].some((n) => n !== 0n) ||
                        delta <= 0n)
                        throw Error("Natural program result failed reserve/zero-start reconciliation");
                    const message = kit
                        .getCompiledTransactionMessageDecoder()
                        .decode(trade.tx.messageBytes);
                    const events = tokenTransferTrace(result.innerInstructions, message.staticAccounts);
                    const flow = (ix: number, side: "from" | "to", account: string) => events
                        .filter((e) => e.index === ix && e[side] === account)
                        .reduce((n, e) => n + e.amount, 0n);
                    const borrowed = flow(trade.stages.borrow, "to", String(atas[2])), repaid = flow(trade.stages.repay, "from", String(atas[2])), seized = flow(trade.stages.liquidate, "to", String(atas[0])), spentSol = flow(trade.stages.swapSol, "from", String(atas[0])), debtUsed = flow(trade.stages.liquidate, "from", String(atas[2])), eurcOutput = flow(trade.stages.swapEurc, "to", String(atas[2])), usdcSpent = flow(trade.stages.swapEurc, "from", String(atas[1])), usdcOutput = flow(trade.stages.swapSol, "to", String(atas[1]));
                    const nativeCost = beforeLamports - afterLamports;
                    if (trade.branch) {
                        const account = trialBank.vm.getAccount(kit.address(trade.branch.address));
                        if (!account.exists)
                            throw Error("Branch is absent after candidate replay");
                        verifySimulatedBranch({ owner: String(account.programAddress), executable: account.executable,
                            lamports: Number(account.lamports), data: [Buffer.from(account.data).toString("base64"), "base64"] }, trade.branch);
                    }
                    if (result.feeLamports === null ||
                        nativeCost !== BigInt(result.feeLamports) + (trade.branch?.rentLamports ?? 0n) ||
                        before.backing !== after.backing ||
                        borrowed !== trade.principal ||
                        repaid !== borrowed + trade.loanFee ||
                        seized <= 0n ||
                        debtUsed !== trade.bounds.observedDebt ||
                        spentSol > trade.bounds.maximumSol ||
                        usdcSpent > trade.bounds.maximumUsdc ||
                        usdcOutput !== trade.bounds.bridgeUsdc ||
                        eurcOutput !== trade.bounds.eurcOutput ||
                        after.wsol !== seized - spentSol ||
                        after.usdc + delta !== usdcOutput - usdcSpent ||
                        after.eurc !== borrowed - debtUsed + eurcOutput - repaid)
                        throw Error("Incomplete EURC flash, collateral, cash or native reconciliation");
                    const nativeCostMicroUsd = (nativeCost * marks.solUpperMicroUsd + 999999999n) / 1000000000n;
                    const reserveOnlyNetMicroUsd = (delta * marks.usdcLowerMicroUsd) / 1000000n -
                        nativeCostMicroUsd -
                        BigInt(policy.sweepAllowanceMicroUsd);
                    if (reserveOnlyNetMicroUsd < BigInt(policy.minNetMicroUsd))
                        throw Error("Reconciled reserve contribution below the policy floor");
                    const flows = {
                        borrowed,
                        repaid,
                        seized,
                        debtUsed,
                        spentSol,
                        eurcOutput,
                        usdcOutput,
                        usdcSpent,
                        nativeCost,
                        beforeLamports,
                        afterLamports,
                        reserveOnlyNetMicroUsd,
                        residualsExcludedFromFloor: true,
                    };
                    const exposure = liquidationExposure(after, {
                        solUpperMicroUsd: marks.solUpperMicroUsd,
                        usdcUpperMicroUsd: BigInt(currentUsdMark.usdcUpper),
                        eurcUpperMicroUsd: marks.eurcUpperMicroUsd,
                    }, nativeCost);
                    if (exposure.reservedDownsideMicroUsd > pilot.burst) {
                        exposureTrials.push({
                            principal: String(trade.principal),
                            reservedDownsideMicroUsd: String(exposure.reservedDownsideMicroUsd),
                            wireHash: result.wireSha256,
                        });
                        sizeLimit = trade.principal - 1n;
                        return { status: "retrySmallerPrincipal" as const };
                    }
                    const output: CandidateInput = {
                        route: "sol-eurc",
                        sourceSlot: s.slot,
                        observedAtMs: s.capturedAt,
                        principal: String(trade.principal),
                    };
                    return {
                        ...(studyOnly
                            ? { status: "researchFullSimulation" as const, researchCandidate: output }
                            : { status: "naturalFullExecution" as const, output }),
                        health,
                        discovery: d,
                        before,
                        after,
                        marks,
                        flows,
                        exposure,
                        exposureTrials,
                        sizing: trade.sizing,
                        result,
                        wireBase64: wire.toString("base64"),
                        costs: { baseAndPriorityLamports: result.feeLamports, programExpenseLamports: String(trade.branch?.rentLamports ?? 0n) },
                        timings: {
                            constructionMs: built - at,
                            localExecutionMs: Date.now() - built,
                        },
                    };
                }
                const trial = await withCandidateTrial<Awaited<ReturnType<typeof evaluateTrial>>>(bank, evaluateTrial);
                if (trial.status === "retrySmallerPrincipal")
                    continue;
                return trial;
            }
            return {
                status: "noRiskAdmissibleQualifiedSize" as const,
                discovery: d,
                exposureTrials,
            };
        }
        try {
            return await Promise.race([evaluate(), missing]);
        }
        catch (e) {
            if (bank.missing.size)
                return { status: "incompleteClosure" as const, needed: [...bank.missing] };
            throw e;
        }
    }
    return withCandidateCapture<Awaited<ReturnType<typeof evaluateInBank>>>(s, evaluateInBank, runtimeView);
}
