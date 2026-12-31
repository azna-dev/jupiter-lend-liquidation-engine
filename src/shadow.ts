import { vaultNeighborhood, SimulationReads, nextDebtTicks } from "./market-closure.ts";
import { validationVaultAddress } from "./vault-validation-address.ts";
import { CompetitionReader, type NativeFill } from "./native-competition.ts";
import { bindIssuedActorPlan, sameZeroPreview, smallFixedDebt, lowPriorityDebt } from "./actor-market-plan.ts";
import { planDigest } from "./prepared-opportunity.ts";
import { PublicKey } from "@solana/web3.js";
import "./providers.ts";
import { publishHostHeartbeat } from "./host-fence.ts";
import { bidObservation, ShadowBids } from "./bid-shadow.ts";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { actorAdmission, sourceActorProfile } from "./source-actor.ts";
import { StateProvider } from "./state-provider.ts";
import { onlyMarketObservationsChanged, draftNetMicroUsd, PricePreviewQueue, newerDraftExists } from "./shadow-state.ts";
import { monitoredMarket } from "./market-registry.ts";
import { loadCompositePolicy } from "./composite-policy.ts";
import { FinancialGraphChanged, type FinancialGraphInput } from "./execution-latency.ts";
import { canPlanAhead, canRequestReplacement, FinancialPreparationUnavailable, type FinancialPreparation, type FinancialPreparationRequest } from "./financial-preparation.ts";
import { MirrorIngress, type MirrorSourceView } from "./mirror-ingress.ts";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { setTimeout as sleep } from "node:timers/promises";
import { markets, marketKeys, binaryKeys, checkDeployments, nativeRegistryIdentity, candidateRuntimeStatus, capture, type Band, preparedThreshold, renewClockBand, type ShadowCapture, } from "./shadow-bank.ts";
import { WorkQueue, VaultChanges, type Dependency } from "./changes.ts";
import { MarketCoverage, triggerGap, validationGap, type CoverageGap } from "./shadow-coverage.ts";
import { PaperBudget } from "./paper-budget.ts";
import { WarmWorker, CandidateLane, EvidenceWriter, encode, boundedDecisionLog } from "./shadow-pool.ts";
import { candidateKeys, type CandidateInput } from "./shadow-candidate.ts";
import { OpportunityEpisodes, competitorReceipt } from "./paper-activity.ts";
import { borrowPda } from "@jup-ag/lend";
import { pools, mints } from "./eurc-pool-wire.ts";
import { repaymentPath } from "./market-repayment.ts";
import { initialMarketKeys } from "./market-simulation.ts";
import { completeQuoteBounds } from "./quote-marks.ts";
import { AdmittedMarks, PreparedMarks, MissingPriceRecovery, parsePriceBounds, marketPrice, type AdmittedMarkEntry } from "./prepared-marks.ts";
import { causalCandidateKeys, healthPoolKeys, nativeCandidateKeys, previewCandidateRows, relatedVaultKeys } from "./market-closure.ts";
import { canPrioritizeDraft, captureFingerprint, coherentHealthCapture, FairCandidates, graphPreservesEligibility, graphPlanningRevision, matchesAdmittedScreen, revisionFingerprint, sameEligibilityInputs, sameRow, type FrozenWrites } from "./shadow-state.ts";
import { captureInterval, researchPrincipalPoints, shadowCaptureSelection, shadowStudyPolicies } from "./shadow-study-plan.ts";
export type PilotOptions = {
    experimentalMarketDecisions?: boolean;
    mirrorSocket?: string;
    primaryNativeState?: boolean;
    sourceActor?: {
        owner: string;
        reserve: string;
        minimumFreeLamports: string;
    };
    marketPrincipals?: Readonly<Record<number, readonly string[]>>;
    absoluteDeadline?: number;
    captureWindowMs?: number;
    settlementStudy?: boolean;
    seconds?: number;
    credits?: number;
    trafficBytes?: number;
    diskBytes?: number;
    maxCandidates?: number;
    matchedHealthCaptures?: number;
    preparePrices?: boolean;
    recoverMissingPrices?: boolean;
    startConfirmedInputs?: (budget: PaperBudget, source: () => string | undefined) => Promise<{
        stats: import("./confirmed-inputs.ts").ConfirmedInputs["stats"];
        hint: (slot: number, id?: number) => void;
        close: () => Promise<void>;
    }>;
    observeOpeningPrices?: (budget: PaperBudget, mints: readonly string[], generation: string) => Promise<string>;
    out?: string;
    stopSignal?: AbortSignal;
    onCandidate?: (c: CandidateInput) => Promise<unknown>;
    prepareFinancialInputs?: (request: FinancialPreparationRequest, publish: FinancialGraphInput) => Promise<FinancialPreparation>;
    reconcileMs?: number;
    maxFreshMs?: number;
};
type Decision = {
    id: number;
    band?: Band;
    error?: string;
};
type ValuationTimer = <T>(stage: string, work: () => Promise<T>) => Promise<T>;
const financialContextEvents = channel("jupiter.observer.financial-context");
const valuationEvents = channel("jupiter.observer.valuation");
const candidateEvents = channel("jupiter.observer.candidate");
const untimedValuation: ValuationTimer = (_stage, work) => work();
function integer(v: number, min: number, max: number) {
    if (!Number.isSafeInteger(v) || v < min || v > max)
        throw Error("Invalid shadow experiment limit");
    return v;
}
const clean = (e: unknown) => String(e)
    .replace(/(?:https?|wss?):\/\/\S+/g, "[endpoint]")
    .slice(0, 500);
class Bucket {
    counts = new Map<number, number>();
    n = 0;
    add(ms: number) {
        const k = Math.ceil(Math.max(0, ms) / 25) * 25;
        this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
        this.n++;
    }
    report() {
        const q = (f: number) => {
            let n = 0;
            for (const [ms, c] of [...this.counts].sort((a, b) => a[0] - b[0])) {
                if ((n += c) >= Math.ceil(this.n * f))
                    return ms;
            }
            return null;
        };
        return { n: this.n, p50: q(0.5), p95: q(0.95), p99: q(0.99), binMs: 25 };
    }
}
export async function observePilot(opts: PilotOptions = {}) {
    if (opts.settlementStudy && opts.onCandidate)
        throw Error("Settlement study is shadow-only");
    const native = opts.primaryNativeState === true;
    if (opts.sourceActor && !native)
        throw Error("Source actor requires a completed native bank");
    const actor = opts.sourceActor && sourceActorProfile(opts.sourceActor);
    if (opts.experimentalMarketDecisions && (!actor || !opts.onCandidate || !opts.prepareFinancialInputs))
        throw Error("Market decision experiment requires the native actor and financial owner");
    const closureOwner = actor ? new PublicKey(actor.owner) : undefined;
    if (opts.prepareFinancialInputs && (!native || !opts.onCandidate))
        throw Error("Financial preparation requires a native financial observer");
    if (native && !opts.mirrorSocket)
        throw Error("Native primary state requires a private view socket");
    const registry = native ? nativeRegistryIdentity() : undefined;
    const matchedLimit = integer(opts.matchedHealthCaptures ?? 0, 0, 8);
    if (matchedLimit && opts.onCandidate)
        throw Error("Matched health capture is signer-free only");
    let referenceRelease: string | undefined, eurcSizes: readonly string[] = [];
    let draftBranch: import("./actor-market-plan.ts").DraftRequest["branchProfile"];
    const { policy: pilotPolicy } = await import("./pilot-preflight.ts");
    if (pilotPolicy.route === "reference-markets") {
        const { releaseIdentity } = await import("./pilot-release.ts"), release = releaseIdentity();
        if (!release.tested || !release.marketPrincipals)
            throw Error("Missing qualified reference-market size schedule");
        if (opts.marketPrincipals && JSON.stringify(opts.marketPrincipals) !== JSON.stringify(release.marketPrincipals))
            throw Error("Market schedule differs from tested release");
        opts = { ...opts, marketPrincipals: release.marketPrincipals };
        referenceRelease = release.code;
        eurcSizes = release.controlled.principals;
        draftBranch = release.branchProfile;
    }
    const start = Date.now(), seconds = integer(opts.seconds ?? 86400, 1, 7 * 86400), deadline = Math.min(start + seconds * 1000, opts.absoluteDeadline ?? Infinity);
    if (!Number.isSafeInteger(deadline) || deadline <= start)
        throw Error("Expired shadow deadline");
    const credits = integer(opts.credits ?? 20000, 1, 1000000), traffic = integer(opts.trafficBytes ?? 3000000000, 10000, 30000000000), disk = integer(opts.diskBytes ?? 134217728, 1000000, 2000000000), maxCandidates = integer(opts.maxCandidates ?? 24, 1, 2000);
    const cadenceEnd = Math.min(deadline, start +
        integer(opts.captureWindowMs ?? seconds * 1000, 1, 7 * 86400 * 1000));
    const reconcile = integer(opts.reconcileMs ?? 10000, 1000, 60000), freshMs = integer(opts.maxFreshMs ?? 8000, 1000, 15000);
    const out = opts.out ??
        join("reports", "shadow-" +
            new Date(start).toISOString().replace(/[:.]/g, "-") +
            "-" +
            randomUUID().slice(0, 6));
    mkdirSync(out);
    const bidStudy = opts.onCandidate ? undefined : new ShadowBids(join(out, "bid-decisions.sqlite"));
    const writeText = (file: string, text: string) => {
        const path = join(out, file);
        writeFileSync(path + ".tmp", text);
        renameSync(path + ".tmp", path);
    };
    const write = (file: string, v: unknown) => writeText(file, encode(v) + "\n");
    const plan = {
        ...(opts.settlementStudy && {
            settlementStudy: {
                policies: shadowStudyPolicies,
                cadenceEnd,
                captureEnd: deadline,
                terminal: "same-bank executable exit",
                selection: shadowCaptureSelection,
                principalUnits: researchPrincipalPoints,
            },
        }),
        start,
        deadline,
        seconds,
        credits,
        trafficBytes: traffic,
        diskBytes: disk,
        maxCandidates,
        matchedHealthCaptures: matchedLimit,
        preparePrices: !!opts.preparePrices,
        reconcileMs: reconcile,
        freshMs,
        commitment: "confirmed",
        healthSource: native ? "native completed bank with verified deployment registry" : opts.mirrorSocket ? "completed descendant with confirmed RPC fallback" : "confirmed RPC",
        healthWorkers: 1,
        candidateWorkers: 2,
        scope: markets.map((v) => [v.id, v.name]),
        simulationMarkets: markets.filter(m => m.id === 3 || !opts.onCandidate || opts.marketPrincipals?.[m.id]).map(m => m.id),
        ...(opts.marketPrincipals && { qualifiedMarketPrincipals: opts.marketPrincipals }),
        oraclePolicy: "deployed liquidation view plus verified source-specific semantics",
        providerCoordination: process.env.PROVIDER_COORDINATOR_URL
            ? "Remote shared provider dispatch authority"
            : "Local SQLite; other machines are outside this limiter. Configure a shared coordinator before concurrent independent production writers.",
    };
    write("plan.json", plan);
    const b = new PaperBudget(credits, deadline, process.env.HELIUS_RPC_URL!, {
        maxWork: credits * 40,
        maxBytes: traffic,
        maxRequests: credits,
        maxQuotes: maxCandidates * 3,
    });
    const q = new WorkQueue(true), health = new WarmWorker(), candid = new CandidateLane(!!actor), writer = new EvidenceWriter(join(out, "captures"), Math.floor(disk * 0.82), !!(native && opts.startConfirmedInputs && opts.onCandidate));
    type WaitingCandidate = {
        traceId: string;
        enqueuedMonoNs: string;
        sourceView?: MirrorSourceView;
        bankDeadlineMs: number;
        healthLease?: () => boolean;
        lineage?: string;
        renewalLineage?: string;
        economicRevision?: string;
        band: Band;
        healthRows: ShadowCapture["rows"];
        episode: number;
        ingressMonoMs: number;
        spansMs: Record<string, number>;
    };
    const pendingCandidates = new FairCandidates<WaitingCandidate>((stage, market, v, depth) => remember({ kind: "candidate-queue", stage, market, depth, priority: "ready-net-usd-with-fifo", episode: v.episode,
        healthSlot: v.band.slot, revision: v.economicRevision, traceId: v.traceId, enqueuedMonoNs: v.enqueuedMonoNs, sourceView: v.sourceView, at: Date.now(), monoNs: String(process.hrtime.bigint()) }));
    const qualifiedHealth = new Map<number, WaitingCandidate>();
    const recentBands = new Map<number, {
        band: Band;
        rows: ShadowCapture["rows"];
        lineage: string;
        generation: string;
    }>();
    let serveBacklog = false;
    let reusedHealthDecisions = 0;
    let confirmedInputs: Awaited<ReturnType<NonNullable<typeof opts.startConfirmedInputs>>> | undefined;
    let zeroPreviewsReused = 0;
    const mirror = opts.mirrorSocket ? new MirrorIngress(registry?.digest) : undefined;
    const early = actor && native && opts.mirrorSocket && opts.onCandidate ? new MirrorIngress(registry?.digest, true) : undefined;
    const lead = early && markets.length === 28 && opts.experimentalMarketDecisions
        ? new MirrorIngress(registry?.digest, true) : undefined;
    const earlyWorker = early ? new WarmWorker() : undefined;
    const priceWorker = lead ? new WarmWorker() : undefined;
    const screenKeys = [...new Set(markets.flatMap(marketKeys))];
    type ScreenJob = {
        capture: ShadowCapture;
        bank: string;
        generation: string;
        lead?: boolean;
    };
    let nextScreen: ScreenJob | undefined, screening: Promise<void> | undefined, stopScreen = false;
    let finishedScreen: (ScreenJob & {
        results: Decision[];
    }) | undefined;
    const clockKey = "SysvarC1ock11111111111111111111111111111111";
    const marketHealthKeys = new Map(markets.map(m => [m.id, marketKeys(m)]));
    const covers = (id: number) => native ? !!mirror!.take(marketHealthKeys.get(id)!, 0, freshMs) : ws.covers(id);
    const markGeneration = () => native ? (mirror!.graphGeneration ?? mirror!.take([clockKey], 0, freshMs)?.generation) : ws.writes.generation;
    let clockMismatches = 0, recoveredClockBatches = 0;
    const retainedHealth: {
        snapshot: ShadowCapture;
        ids: number[];
        deploymentSeal: string;
        earliestTriggerAt: number;
        capturedMonoMs: number;
        queueMs: number;
        captureMs: number;
        decisions?: {
            id: number;
            health: unknown;
        }[];
    }[] = [];
    let retainedHealthBytes = 0;
    const episodes = new OpportunityEpisodes();
    type Signal = Parameters<typeof competitorReceipt>[1];
    type CompetitorContext = {
        signal: Signal;
        coveredAtNotification: boolean;
        lastDecision: string;
        lastDecisionSlot: number;
        lastDecisionAt: number;
        lastCandidateStatus: string | null;
    };
    const nativeCompetition = new CompetitionReader();
    const nativeEvidence: NativeFill[] = [];
    let closeCompetition: (() => Promise<void>) | undefined;
    const signals = new Map<string, CompetitorContext>();
    const competitorEvidence: CompetitorContext[] = [];
    const receiptsSample: {
        context: CompetitorContext;
        receipt: Awaited<ReturnType<typeof competitorReceipt>>;
    }[] = [];
    let omittedReceipts = 0;
    let droppedSignals = 0, omittedVerified = 0;
    let failedNotifications = 0, enrichmentFailures = 0, enrichment: Promise<void> | undefined;
    const ws = new VaultChanges(process.env.HELIUS_WS_URL!, q, b, (s) => {
        if (s.transactionFailed)
            failedNotifications++;
        remember({ ...s, observed: "liquidation instruction log", missingCausalPrestate: true });
        if (signals.size >= 24) {
            droppedSignals++;
            return;
        }
        const market = state.get(s.vault)!;
        signals.set(s.signature + ":" + s.vault, {
            signal: s, coveredAtNotification: Boolean(market.validSince && market.validSince <= s.at &&
                market.until >= s.at && market.lastDecisionSlot <= s.slot && covers(s.vault) && !q.pending.has(s.vault)),
            lastDecision: market.last, lastDecisionSlot: market.lastDecisionSlot, lastDecisionAt: market.lastCheckedAt,
            lastCandidateStatus: market.lastMarketCandidate,
        });
    }, () => { });
    const provider = new StateProvider(native ? { kind: "native-primary", mirror: mirror! } :
        { kind: "legacy-confirmed", watch: ws, read: (keys, min) => capture(b, keys, min), programs: binaryKeys,
            requireCoverage: !!opts.onCandidate, advisory: mirror });
    const state = new Map(markets.map((v) => [
        v.id,
        {
            coverage: new MarketCoverage(start),
            validSince: 0,
            lastCheckedAt: 0,
            lastDecisionSlot: 0,
            lastCovered: false,
            until: 0,
            last: "unavailable",
            checks: 0,
            errors: 0,
            inside: 0,
            observedInsideEpisodes: 0,
            lastValidInside: false,
            minTicks: Infinity,
            maxTicks: -Infinity,
            competitors: 0,
            simulatedSettlements: 0,
            lastMarketCandidate: null as string | null,
        },
    ]));
    const time = {
        queue: new Bucket(),
        capture: new Bucket(),
        local: new Bucket(),
        totalIncludingDeadline: new Bucket(),
        workerDeadline: new Bucket(),
        candidateBankRead: new Bucket(),
        candidateWorker: new Bucket(),
        candidateTotal: new Bucket(),
    };
    let cpuPeak = 0, failures = 0, totalFailures = 0, timeout = 0, candidateCount = 0, lastCaptureInterval = -1, skippedCaptureChecks = 0, full = 0, completion = 0, stop = "", lastWrite = 0, ring = 0, nextRefresh = 0, lastAll = 0, checks = 0, pauseUntil = 0, dropped = 0, historyBytes = 0;
    let deploy: {
        slot: number;
        checkedAt: number;
        seal: string;
    } | undefined;
    const deploymentKeys = [...binaryKeys];
    let deploymentProof: {
        revision: FrozenWrites;
        value: Awaited<ReturnType<typeof checkDeployments>>;
    } | undefined;
    let deploymentCacheHits = 0;
    async function refreshDeployments(minSlot: number) {
        const covered = markets.some(v => ws.covers(v.id));
        const revision = covered ? ws.writes.freeze(deploymentKeys) : undefined;
        const value = await checkDeployments(b, Math.max(minSlot, revision?.minSlot ?? 0));
        if (revision && ws.writes.current(revision) && markets.some(v => ws.covers(v.id))) {
            deploymentProof = { revision, value };
        }
        return value;
    }
    const constructedEpisodes = new Set<number>(), simulatedEpisodes = new Set<number>();
    const sampleRing: unknown[] = [];
    let omittedDecisionRows = 0;
    function writeRecentDecisions() {
        const log = boundedDecisionLog(sampleRing, Math.floor(disk * 0.15));
        writeText("recent-decisions.json", log.text);
        historyBytes = log.bytes;
        omittedDecisionRows = log.omitted;
    }
    let lastBands: Record<string, unknown> = {}, recentCandidateStatus: string | null = null;
    const seenComp = new Set<string>(), validationGaps: {
        at: number;
        error: string;
    }[] = [];
    const feedCadence = new Map<string, {
        lastSlot: string;
        latestUnix: number;
        changes: number;
        cadence: Bucket;
    }>();
    function remember(e: unknown) {
        sampleRing.push(e);
        if (sampleRing.length > 128)
            sampleRing.shift();
        const kind = (e as {
            kind?: string;
        }).kind;
        if (kind && ["clock-health", "oracle-preview", "candidate", "candidate-queue", "candidate-error", "early-construction-start", "early-zero-reused", "early-construction", "early-construction-unavailable", "valuation-input", "competitor-fill", "debt-prefetch", "draft-admission", "health-admission"].includes(kind) && candidateEvents.hasSubscribers)
            candidateEvents.publish(e);
    }
    function revoke(id: number, at: number, reason: CoverageGap) {
        const x = state.get(id)!;
        x.coverage.invalidate(at, reason);
        x.validSince = 0;
        x.until = 0;
    }
    function snapshot(now: number) {
        const summaries = markets.map((m) => {
            const { coverage, lastValidInside, ...x } = state.get(m.id)!;
            return {
                market: m.name,
                id: m.id,
                ...x,
                minTicks: Number.isFinite(x.minTicks) ? x.minTicks : null,
                maxTicks: Number.isFinite(x.maxTicks) ? x.maxTicks : null,
                ...coverage.snapshot(now),
            };
        });
        const feedTimings = Object.fromEntries([...feedCadence].map(([k, v]) => [
            k,
            {
                lastSlot: v.lastSlot,
                changes: v.changes,
                publicationIntervalMs: v.cadence.report(),
            },
        ]));
        const primary = state.get(3)!;
        const successful = primary.lastCovered &&
            primary.lastCheckedAt + freshMs >= now &&
            (stop ? true : covers(3));
        const primaryStatus = primary.last === "inside-liquidation-band"
            ? (recentCandidateStatus ?? "SIZING_CONFIRMED_BAND")
            : "WAITING_FOR_ELIGIBLE_STATE";
        return {
            startedAt: start,
            endedAt: now,
            elapsedMs: now - start,
            stopReason: stop || null,
            status: full
                ? (opts.settlementStudy ? "NATURAL_RESEARCH_SIMULATION" : "NATURAL_FULL_EXECUTION")
                : successful &&
                    !failures &&
                    (!stop || stop === "duration" || stop === "operator stop")
                    ? primaryStatus
                    : "UNAVAILABLE",
            lastCandidateStatus: recentCandidateStatus,
            knownDeployment: deploy,
            deploymentCacheHits,
            mirror: mirror?.stats,
            ...(opts.preparePrices && { preparedPrices: preparedMarks.stats }),
            zeroPreviewsReused, ...(confirmedInputs && { confirmedInputs: confirmedInputs.stats }),
            ...(opts.recoverMissingPrices && { priceRecovery: recoveryPrices.stats }),
            ...(native && { admittedPrices: { ...admittedPriceStats } }),
            valuationAttempts: { rows: valuationAttempts, omitted: omittedValuationAttempts },
            valuationDeferrals: { rows: valuationDeferrals, omitted: omittedValuationDeferrals },
            ...(referenceRelease && { referenceRelease }),
            marketSummaries: summaries,
            competitors: { firstVerified: competitorEvidence, omittedVerified, droppedSignals,
                failedNotifications, enrichmentFailures, unenriched: signals.size, receiptsSample, omittedReceipts,
                ...(closeCompetition && { native: nativeCompetition.stats, processedFills: nativeEvidence }),
                basis: closeCompetition ? "Successful native processed transactions with positive vault events, deduplicated per signature and vault. Finalization is separate." :
                    "Decision context at local notification arrival; competitor fills and timing are independent of operator execution." },
            healthyDefinition: "After a completed valid decision until the earliest relevant notification, observed gap, decision TTL or end. Repeated same-bank checks do not establish a capture probability.",
            counts: {
                assessments: checks,
                failures: totalFailures,
                consecutiveFailures: failures,
                timeouts: timeout,
                candidateCaptures: candidateCount,
                skippedCaptureChecks,
                admittedDistinct: episodes.opened,
                completeNaturalSimulations: full,
                callbackCompletions: completion,
            },
            solEurcFunnel: {
                observedEligibleEpisodes: primary.observedInsideEpisodes,
                observedSupportedSizeAndConstructedEpisodes: constructedEpisodes.size,
                observedCompleteSimulationEpisodes: simulatedEpisodes.size,
                liveAdmission: null, liveLanding: null, liveLiquidation: null, liveSettlement: null,
                basis: "Distinct episodes opened by fresh covered inside-band decisions. Later stages count candidate worker results from those episodes. Live outcomes require lifecycle receipts.",
            },
            latencyMs: Object.fromEntries(Object.entries(time).map(([k, v]) => [k, v.report()])),
            feedTimings,
            latestBands: lastBands,
            calibration: {
                meter: b.snapshot(),
                peakRssBytes: cpuPeak,
                retainedEvidenceBytes: writer.retainedBytes, rotatedFiles: writer.rotated, oversizeDiagnostics: writer.oversize,
                journalBytes: historyBytes,
                omittedDecisionRows,
                droppedOrdinarySnapshots: dropped,
                writerHighWater: writer.peakPending,
                websocketNotifications: ws.received,
                duplicateNotifications: ws.duplicateNotifications,
                outOfOrderNotifications: ws.outOfOrderNotifications,
                sameSlotOrderingUnavailable: ws.ambiguousSameSlotWrites,
                clockMismatches, recoveredClockBatches,
                matchedHealthCaptures: retainedHealth.length,
                streamGeneration: ws.writes.generation,
                candidateQueue: { offered: pendingCandidates.offered, reusedHealthDecisions, coalesced: pendingCandidates.superseded,
                    invalidated: pendingCandidates.stale, started: pendingCandidates.taken, pending: pendingCandidates.size },
                wsGaps: ws.gaps.slice(-16),
                validationGaps,
            },
            submissionTelemetry: "Only the downstream live lifecycle can report signing, submission acknowledgments, landing and settlement.",
            shadowSubmissions: 0,
            shadowRealizedProfitUsd: 0,
        };
    }
    const wake = () => q.wake?.();
    opts.stopSignal?.addEventListener("abort", wake);
    let interrupted = false;
    const interrupt = () => {
        interrupted = true;
        wake();
    };
    process.once("SIGTERM", interrupt);
    process.once("SIGINT", interrupt);
    function subscriptions() {
        for (const v of markets) {
            const keys = marketKeys(v);
            const deps: Dependency[] = [
                { address: keys[0], role: "vaultConfig" },
                { address: keys[1], role: "vaultState" },
                { address: v.oracle, role: "oracleConfig" },
                ...v.sources.map((s) => ({ address: s.address, role: "oracleSource" })),
                ...keys
                    .slice(3 + v.sources.length, -2)
                    .map((address) => ({ address, role: "liquidity" })),
            ];
            if (v.id === 3 || !opts.onCandidate || opts.marketPrincipals?.[v.id])
                deps.push(...repaymentPath(v.col, v.debt).map(({ pool: address }) => ({ address, role: "pool" })), ...[...binaryKeys].map((address) => ({
                    address,
                    role: "deployment",
                })));
            ws.update(v.id, deps, String(borrowPda.getVaultState(v.id, "main")));
        }
    }
    class MissingCandidateMark extends Error {
    }
    const preparedMarks = new PreparedMarks();
    const priorityPolicy = actor ? loadCompositePolicy() : undefined;
    const priorityPrices = new Map<number, {
        generation: string;
        batch: import("./prepared-marks.ts").PriceBatch;
    }>();
    const recoveryPrices = new MissingPriceRecovery(markets, mints);
    const admittedMarks = new AdmittedMarks(markets.map(m => m.id));
    const admittedPriceStats = { reads: 0, hits: 0, misses: 0, waits: 0 };
    const valuationAttempts: {
        marketId: number;
        slot: number;
        generation?: string;
        traceId?: string;
        episodeId?: string;
        attempt?: number;
        reason?: string;
        atMs: number;
        outcome: string;
    }[] = [];
    let omittedValuationAttempts = 0;
    const valuationDeferrals: {
        name: "awaitBank";
        marketId: number;
        sourceSlot: number;
        requiredSlot: number;
        generation: string;
        traceId: string;
        episodeId: string;
        expiresAtMs: number;
        phase: "candidate-admission";
        candidateCaptures: number;
        priceRequests: number;
        blockTimeRequests: number;
    }[] = [];
    let omittedValuationDeferrals = 0;
    let latestConfirmedHealthSlot = 0;
    const valuationTokens = [...new Set([mints[0], mints[1], ...markets.flatMap(m => [m.col, m.debt])])];
    async function readPriceBatch(slot: number, tokens: string[], elapsed: ValuationTimer = untimedValuation, generation?: string, quoteFallback = true) {
        const key = process.env.JUPITER_API_KEY;
        if (!key)
            throw Error("Missing candidate price credential");
        const audit = (detail: Record<string, unknown>) => {
            if (quoteFallback && opts.onCandidate)
                remember({ kind: "valuation-input", slot, generation, ...detail });
        };
        const reject = (mint: string, reason: string, providerSlot?: number) => audit({ provider: "jupiter-price-v3",
            mint, reason, providerSlot, slotLag: providerSlot === undefined ? undefined : slot - providerSlot, maxSlotDistance: 48 });
        const bounds = await elapsed("valuationPriceRequest", async () => {
            if (generation && opts.observeOpeningPrices)
                return parsePriceBounds(await opts.observeOpeningPrices(b, tokens, generation), tokens, slot, reject);
            const response = await b.request("https://api.jup.ag/price/v3?ids=" + tokens.join(","), { headers: { "x-api-key": key } });
            if (!response.ok)
                throw Error("Jupiter mark HTTP " + response.status);
            return parsePriceBounds(await response.text(), tokens, slot, reject);
        });
        if (opts.onCandidate && quoteFallback && tokens.some(token => !bounds.has(token))) {
            const missing = tokens.filter(m => !bounds.has(m));
            try {
                await elapsed("valuationQuoteBounds", () => completeQuoteBounds(bounds, tokens, slot, url => b.request(url, { headers: { "x-api-key": key }, redirect: "error" })));
            }
            catch (error) {
                audit({ provider: "jupiter-two-sided-quote", missing, reason: clean(error) });
                throw error;
            }
            for (const mint of missing) {
                const row = bounds.get(mint);
                audit({ provider: "jupiter-two-sided-quote", mint,
                    reason: row ? "recovered" : !bounds.has(mints[1]) && !bounds.has(mints[0]) ? "missing-USD-anchor" : "no-qualified-fallback",
                    oldestSlot: row?.slot, newestSlot: row?.latestSlot });
            }
        }
        if (!bounds.size)
            throw new MissingCandidateMark("No usable USD marks");
        const oldest = Math.min(...[...bounds.values()].map(v => v.slot));
        const unix = await elapsed("valuationBlockTime", () => b.rpc("getBlockTime", [oldest]));
        if (!Number.isSafeInteger(unix) || unix * 1000 > Date.now() || Date.now() - unix * 1000 > 60000) {
            audit({ provider: "solana-block-time", reason: !Number.isSafeInteger(unix) ? "invalid-block-time" :
                    unix * 1000 > Date.now() ? "future-block-time" : "block-time-too-old", oldestSlot: oldest, blockUnix: unix,
                observedUnixMs: Date.now(), maxAgeMs: 60000 });
            throw Error("Candidate valuation clock stale at slot " + oldest);
        }
        const batch = { bounds, atMs: unix * 1000 };
        if (priorityPolicy && generation && mirror?.graphGeneration === generation) {
            for (const market of markets)
                if (bounds.has(market.col) && bounds.has(market.debt) &&
                    bounds.has(mints[0]) && bounds.has(mints[1])) {
                    const old = priorityPrices.get(market.id);
                    if (old?.generation !== generation || old.batch.atMs <= batch.atMs)
                        priorityPrices.set(market.id, { generation, batch });
                }
        }
        return batch;
    }
    const earlyPrices = new Map<number, {
        generation: string;
        batch: Awaited<ReturnType<typeof readPriceBatch>>;
    }>();
    let earlyRead: Promise<void> | undefined;
    const draftWorker = early ? new WarmWorker() : undefined;
    type Draft = import("./actor-market-plan.ts").MarketDraft;
    const drafts = new Map<number, Draft>();
    let draftWork: Promise<void> | undefined;
    let inFlightPrices: {
        markets: Set<number>;
        generation: string;
        done: Promise<void>;
    } | undefined;
    type DraftJob = {
        work: ScreenJob;
        decision: Decision;
        episode: object;
    };
    const draftQueue = new Map<number, DraftJob>();
    const currentDrafts = new Map<number, DraftJob>();
    const simulationReads = new SimulationReads();
    const draftDependencies = new Map<number, {
        generation: string;
        keys: Set<string>;
    }>();
    const warmed = new Map<number, string>();
    function warmDebtRows(id: number, top: number, generation: string, slot: number, admitted?: ShadowCapture["rows"]) {
        if (!mirror || !expandedNativeKeys || !opts.onCandidate || ![1, 3, 11, 13, 14, 17, 21, 25, 27, 57].includes(id) ||
            !Number.isInteger(top) || Math.abs(top) > 16383)
            return;
        const stamp = generation + "/" + top + "/" + Math.floor(slot / 256);
        const predict = [1, 3, 13, 14, 21].includes(id);
        if (warmed.get(id) === stamp || (!predict && !mirror.canWarm(9)))
            return;
        warmed.set(id, stamp);
        setImmediate(() => {
            if (!mirror || stopScreen || mirror.graphGeneration !== generation) {
                warmed.delete(id);
                return;
            }
            if (!mirror.canWarm(9)) {
                if (predict)
                    mirror.hintTickWindow(generation, id, slot, nextDebtTicks(id, top));
                else
                    warmed.delete(id);
                return;
            }
            const stateKey = String(validationVaultAddress("state", id));
            const bitmap = String(validationVaultAddress("bitmap", id, (top + 16383) >> 11));
            const view = mirror.take([stateKey, bitmap], slot, freshMs) ?? mirror.take([stateKey], slot, freshMs);
            const rows = view?.graph && view.valid() && view.generation === generation ? view.snapshot.rows : admitted;
            const keys = rows ? vaultNeighborhood(id, rows) : [];
            if (!keys.length) {
                warmed.delete(id);
                return;
            }
            const observedSlot = view?.snapshot.slot ?? slot;
            const batch = mirror.acquire(keys, observedSlot, freshMs, { market: id, stage: 8 });
            if (batch.status === "NeedsAccounts")
                remember({ kind: "debt-prefetch", market: id, slot: observedSlot,
                    monoNs: String(process.hrtime.bigint()), missingAccounts: batch.keys });
        });
    }
    const readyDrafts = new Map<number, DraftJob>();
    const leads = new Map<number, {
        job: DraftJob;
        result: Draft;
        capture: ShadowCapture;
    }>();
    function confirmLead(id: number) {
        const leadJob = leads.get(id);
        if (!leadJob || !mirror || stopScreen)
            return;
        const { job, result, capture } = leadJob, { work } = job;
        const keys = Object.keys(capture.rows);
        const bank = mirror.take(keys, capture.slot, Math.min(freshMs, 1500));
        if (!bank)
            return;
        leads.delete(id);
        const exact = matchesAdmittedScreen(keys, { ...work, capture }, bank);
        remember({ kind: "oracle-preview", market: id, slot: capture.slot, stage: exact ? "confirmed" : "superseded",
            latestSlot: bank.snapshot.slot, monoNs: String(process.hrtime.bigint()) });
        if (!exact || !bank.graph || !result.sizing || !bank.valid())
            return;
        const prior = currentDrafts.get(id);
        if (prior && (prior.work.generation !== work.generation || prior.work.capture.slot > capture.slot))
            return;
        const verified = { ...job, work: { ...work, lead: false }, episode: prior?.episode ?? job.episode };
        currentDrafts.set(id, verified);
        drafts.set(id, result);
        prioritizeScreen(id, verified);
    }
    const lastPriority = new Map<number, {
        episode: object;
        bank: string;
        slot: number;
    }>();
    const sourceWaits = new Set<number>();
    const blockedCandidates = new Map<number, {
        keys: string[];
        slot: number;
        generation: string;
    }>();
    function releaseCandidates() {
        if (!mirror)
            return;
        for (const [id, wait] of blockedCandidates) {
            if (mirror.graphGeneration !== wait.generation) {
                blockedCandidates.delete(id);
                continue;
            }
            const next = mirror.acquire(wait.keys, wait.slot, Math.min(freshMs, 1500), { market: id, stage: 8 });
            if (next.status !== "Ready")
                continue;
            blockedCandidates.delete(id);
            remember({ kind: "candidate-dependency-ready", market: id, slot: next.lease.snapshot.slot,
                requestedSlot: wait.slot, count: wait.keys.length, monoNs: String(process.hrtime.bigint()) });
            q.push(id, "market writes applied", next.lease.snapshot.slot);
        }
        wake();
        for (const id of leads.keys())
            confirmLead(id);
        for (const id of readyDrafts.keys())
            admitSizedDraft(id);
        requestCandidateDispatch();
    }
    function prioritizeScreen(id: number, job: DraftJob) {
        const { work } = job, previous = lastPriority.get(id);
        const sized = drafts.get(id)?.sizing;
        if (sized && lowPriorityDebt(id, BigInt(sized.terms.debt)))
            return;
        if (!canPrioritizeDraft(drafts.get(id), work.capture.slot, work.generation, work.bank) ||
            (previous?.episode === job.episode && previous.bank === work.bank && previous.slot === work.capture.slot))
            return;
        readyDrafts.set(id, job);
        admitSizedDraft(id);
    }
    function admitSizedDraft(id: number) {
        const job = readyDrafts.get(id);
        if (!job || !mirror || !native || stopScreen || (id !== 3 && !opts.marketPrincipals?.[id]?.length))
            return;
        const { work, decision } = job, band = decision.band, status = state.get(id)!;
        const slot = work.capture.slot, queued = pendingCandidates.peek(id);
        if (currentDrafts.get(id)?.episode !== job.episode || band?.h.classification !== "inside-liquidation-band" ||
            band.slot !== slot || status.lastDecisionSlot > slot || (queued && (queued.band.slot > slot ||
            (queued.band.slot === slot && queued.sourceView?.bank === work.bank && queued.healthLease?.())))) {
            readyDrafts.delete(id);
            return;
        }
        const keys = marketHealthKeys.get(id)!, age = Math.min(freshMs, 1500);
        const current = mirror.acquire(keys, slot, age, { market: id, stage: 1 });
        const log = (reason: string, details: object = {}) => remember({ kind: "draft-admission", market: id, slot, bank: work.bank,
            monoNs: String(process.hrtime.bigint()), reason, ...details });
        if (current.status !== "Ready") {
            log(current.status, { keys: "keys" in current ? current.keys : undefined });
            return;
        }
        readyDrafts.delete(id);
        const lease = current.lease;
        if (!lease.graph || !matchesAdmittedScreen(keys, work, lease)) {
            log("requires-fresh-health", { currentSlot: lease.snapshot.slot, currentBank: lease.bankId });
            q.push(id, "positive draft recheck", lease.snapshot.slot);
            return;
        }
        if (!status.lastValidInside)
            status.observedInsideEpisodes++;
        status.lastValidInside = true;
        const now = performance.now(), ingress = now - Number(process.hrtime.bigint() - BigInt(lease.sourceView.firstIngressMonoNs)) / 1e6;
        const waiting = { traceId: randomUUID(), enqueuedMonoNs: String(process.hrtime.bigint()), sourceView: lease.sourceView,
            bankDeadlineMs: lease.snapshot.capturedAt + age, healthLease: lease.valid, lineage: lease.lineageId,
            renewalLineage: lease.renewalLineageId, economicRevision: graphPlanningRevision(lease.generation, lease.graph[id]),
            band, healthRows: lease.snapshot.rows, episode: status.observedInsideEpisodes, ingressMonoMs: ingress,
            spansMs: { admittedDraft: now - ingress } };
        qualifiedHealth.set(id, waiting);
        pendingCandidates.offer(id, waiting);
        lastPriority.set(id, { episode: job.episode, bank: work.bank, slot });
        log("queued", { traceId: waiting.traceId, priorityFromSlot: drafts.get(id)?.slot });
        requestCandidateDispatch();
    }
    function nextDraft() {
        if (stopScreen || draftWork)
            return;
        for (const [id, job] of draftQueue) {
            draftQueue.delete(id);
            if (currentDrafts.get(id) === job && draftWorker) {
                const attempt = startDraft(job, draftWorker);
                if (attempt) {
                    draftWork = attempt.finally(() => { draftWork = undefined; nextDraft(); });
                    return;
                }
            }
        }
    }
    function startDraft({ work, decision, episode }: DraftJob, worker: WarmWorker) {
        const market = markets.find(m => m.id === decision.id), band = decision.band;
        if (!actor || !market || !band || !mirror || stopScreen)
            return;
        const base = seeds.get(market.id), profile = draftKeys.get(market.id);
        const sizes = market.id === 3 ? eurcSizes : opts.marketPrincipals?.[market.id];
        if (!base || !profile || !sizes?.length)
            return;
        if (work.lead && (Date.now() - work.capture.capturedAt > 500 || mirror.graphGeneration !== work.generation ||
            (finishedScreen?.generation === work.generation && finishedScreen.capture.slot >= work.capture.slot)))
            return;
        const known = draftDependencies.get(market.id);
        const required = [...new Set([...base, ...actor.addresses, ...mirror.enrolledMarketKeys(market.id, work.generation), ...(known?.generation === work.generation ? known.keys : [])])];
        const rows = previewCandidateRows(market, required, profile, work.capture.rows, binaryKeys, keys => mirror!.previewRows(keys, work.generation, work.capture.slot), closureOwner);
        if (!rows)
            return;
        const capture = { ...work.capture, rows };
        const cached = earlyPrices.get(market.id);
        const mark = cached?.generation === work.generation ? marketPrice(cached.batch, market, mints, capture.slot, Date.now(), true) : undefined;
        const request: import("./actor-market-plan.ts").DraftRequest = { marketId: market.id, owner: actor.owner, reserve: actor.reserve,
            generation: work.generation, bankId: work.bank, rate: band.h.rate, branchProfile: draftBranch,
            principal: sizes.reduce((a, b) => BigInt(a) > BigInt(b) ? a : b), marks: mark };
        if (!work.lead && sameZeroPreview(drafts.get(market.id), request, capture)) {
            zeroPreviewsReused++;
            remember({ kind: "early-zero-reused", market: market.id, slot: capture.slot, bank: work.bank,
                generation: work.generation, priced: !!mark });
            return;
        }
        const started = performance.now();
        remember({ kind: work.lead ? "oracle-preview" : "early-construction-start", stage: work.lead ? "sizing" : undefined, market: market.id, slot: capture.slot, bank: work.bank,
            generation: work.generation, startNs: String(process.hrtime.bigint()), priced: !!mark });
        return worker.run<Draft>({ draft: request, capture }, Math.min(deadline, Date.now() + 3000)).then(result => {
            if (work.lead) {
                remember({ kind: "oracle-preview", market: market.id, slot: capture.slot, stage: "sized", status: result.status,
                    monoNs: String(process.hrtime.bigint()), ms: performance.now() - started, terms: result.sizing?.terms });
                if (!stopScreen && result.sizing && mirror?.graphGeneration === work.generation) {
                    leads.set(market.id, { job: { work, decision, episode }, result, capture });
                    confirmLead(market.id);
                }
                return;
            }
            const current = currentDrafts.get(market.id);
            const applicable = !stopScreen && current?.episode === episode && current.work.generation === work.generation &&
                current.work.capture.slot >= capture.slot && !newerDraftExists(drafts.get(market.id), work.generation, capture.slot);
            if (applicable) {
                drafts.set(market.id, result);
                readyDrafts.delete(market.id);
                if (result.sizing) {
                    if (!lowPriorityDebt(market.id, BigInt(result.sizing.terms.debt)))
                        confirmedInputs?.hint(capture.slot, market.id);
                    prioritizeScreen(market.id, current);
                    const waiting = pendingCandidates.peek(market.id);
                    if (waiting && candidateTask)
                        queueWait(market.id, waiting, "executor-busy");
                    requestCandidateDispatch();
                }
                if (result.needed?.length && mirror?.graphGeneration === work.generation) {
                    const learned = known?.generation === work.generation ? known : { generation: work.generation, keys: new Set<string>() };
                    for (const key of result.needed)
                        if (!binaryKeys.has(key)) {
                            learned.keys.delete(key);
                            learned.keys.add(key);
                            if (learned.keys.size > 64)
                                learned.keys.delete(learned.keys.values().next().value!);
                        }
                    draftDependencies.set(market.id, learned);
                    warmDebtRows(market.id, band.h.topTick, work.generation, capture.slot);
                }
            }
            remember({ kind: "early-construction", market: market.id, slot: capture.slot, bank: work.bank, generation: work.generation,
                endNs: String(process.hrtime.bigint()), status: result.status, reason: result.reason, needed: result.needed,
                sizing: result.sizing?.terms, ms: performance.now() - started });
        }).catch(e => remember({ kind: "early-construction-unavailable", market: market.id, reason: clean(e) }));
    }
    const previews = new PricePreviewQueue<ScreenJob>(async (work, current) => {
        if (!priceWorker || stopScreen || mirror?.graphGeneration !== work.generation)
            return;
        const slot = work.capture.slot;
        const started = performance.now();
        remember({ kind: "oracle-preview", stage: "screen-start", slot, ageMs: Date.now() - work.capture.capturedAt,
            monoNs: String(process.hrtime.bigint()) });
        const results = await priceWorker.run<Decision[]>({ capture: work.capture, ids: [1, 3, 13], nativeActorHealth: true }, Math.min(deadline, Date.now() + 3000));
        remember({ kind: "oracle-preview", stage: "screen-complete", slot, ms: performance.now() - started,
            monoNs: String(process.hrtime.bigint()), errors: results.filter(r => !r.band).length });
        for (const decision of results) {
            if (!current() || stopScreen || mirror?.graphGeneration !== work.generation ||
                Date.now() - work.capture.capturedAt > 500)
                return;
            if (decision.band?.h.classification !== "inside-liquidation-band")
                continue;
            confirmedInputs?.hint(slot, decision.id);
            await startDraft({ work, decision, episode: {} }, priceWorker);
        }
    }, (work, e) => remember({ kind: "oracle-preview", stage: "screen-error", slot: work.capture.slot, reason: clean(e) }));
    const earlyInside = new Set<number>();
    const walletOpening = new Map<number, string>();
    function startScreen(job: ScreenJob) {
        if (job.lead) {
            previews.offer(job);
            return;
        }
        previews.completed(job.generation, job.capture.slot);
        if (nextScreen && job.generation === nextScreen.generation && job.capture.slot < nextScreen.capture.slot)
            return;
        nextScreen = job;
        if (screening || !earlyWorker || stopScreen)
            return;
        screening = (async () => {
            while (nextScreen && !stopScreen) {
                const work = nextScreen;
                nextScreen = undefined;
                const startNs = String(process.hrtime.bigint());
                try {
                    const results = await earlyWorker.run<Decision[]>({ capture: work.capture, ids: markets.map(m => m.id),
                        nativeActorHealth: true }, Math.min(deadline, Date.now() + 3000));
                    if (stopScreen)
                        break;
                    finishedScreen = { ...work, results };
                    const inside = results.filter(r => r.band?.h.classification === "inside-liquidation-band").map(r => r.id);
                    remember({ kind: "early-health", slot: work.capture.slot, bank: work.bank, generation: work.generation,
                        startNs, endNs: String(process.hrtime.bigint()), inside, errors: results.filter(r => !r.band).length });
                    for (const decision of results) {
                        if (newerDraftExists(drafts.get(decision.id), work.generation, work.capture.slot))
                            continue;
                        if (!inside.includes(decision.id)) {
                            readyDrafts.delete(decision.id);
                            walletOpening.delete(decision.id);
                            earlyInside.delete(decision.id);
                            drafts.delete(decision.id);
                            draftQueue.delete(decision.id);
                            currentDrafts.delete(decision.id);
                            earlyPrices.delete(decision.id);
                            draftDependencies.delete(decision.id);
                            continue;
                        }
                        const prior = currentDrafts.get(decision.id);
                        const job = { work, decision, episode: prior?.work.generation === work.generation ? prior.episode : {} };
                        if (prior?.episode !== job.episode) {
                            drafts.delete(decision.id);
                            lastPriority.delete(decision.id);
                        }
                        currentDrafts.set(decision.id, job);
                        prioritizeScreen(decision.id, job);
                        draftQueue.set(decision.id, job);
                    }
                    nextDraft();
                    const opening = inside.filter(id => !earlyInside.has(id));
                    for (const id of inside)
                        if (walletOpening.get(id) !== work.generation) {
                            walletOpening.set(id, work.generation);
                            confirmedInputs?.hint(work.capture.slot, id);
                        }
                    if (opening.length && !earlyRead && !candidateTask && !recoveryPrices.refreshing &&
                        !preparedMarks.refreshing && opts.preparePrices && process.env.JUPITER_API_KEY &&
                        b.quoteAttempts + maxCandidates + 3 < b.limits.maxQuotes && b.estimatedCredits + 10 < credits &&
                        b.attempts + 10 < b.limits.maxRequests && Date.now() + 3000 < deadline) {
                        for (const id of opening)
                            earlyInside.add(id);
                        const tokens = [...new Set([mints[0], mints[1], ...markets.filter(v => opening.includes(v.id)).flatMap(v => [v.col, v.debt])])];
                        earlyRead = readPriceBatch(work.capture.slot, tokens, untimedValuation, work.generation).then(batch => {
                            if (stopScreen)
                                return;
                            for (const id of opening) {
                                const current = currentDrafts.get(id);
                                if (current?.work.generation !== work.generation)
                                    continue;
                                earlyPrices.set(id, { generation: work.generation, batch });
                                draftQueue.set(id, current);
                            }
                            nextDraft();
                        }).catch(() => { }).finally(() => { earlyRead = undefined; inFlightPrices = undefined; });
                        inFlightPrices = { markets: new Set(opening), generation: work.generation, done: earlyRead };
                    }
                }
                catch (e) {
                    remember({ kind: "early-health-unavailable", slot: work.capture.slot, error: clean(e) });
                }
            }
        })().finally(() => { screening = undefined; });
    }
    async function publishMarks(batch: Awaited<ReturnType<typeof readPriceBatch>>, generation: string, market: (typeof markets)[number]) {
        const tokens = [...new Set([mints[0], mints[1], market.debt, market.col])];
        await mirror!.publishInput(generation, 4, market.id, tokens.map(k => [k, batch.bounds.get(k) ?? null]));
        return admittedMarks.admit(batch, generation, market.id);
    }
    function recoverPrices(slot: number, generation: string) {
        const current = () => !interrupted && !opts.stopSignal?.aborted && !b.stopReason &&
            Date.now() < deadline && mirror?.graphGeneration === generation;
        recoveryPrices.refresh(slot, generation, 0, current, async (tokens) => {
            if (!current())
                throw Error("Price recovery source changed");
            return readPriceBatch(slot, tokens, untimedValuation, generation);
        }, async (batch, market) => {
            await preparedMarks.drain();
            if (!current() || !marketPrice(batch, market, mints, slot, Date.now(), false))
                throw Error("Recovered price expired before graph publication");
            return publishMarks(batch, generation, market);
        }, market => q.push(market.id, "recovered independent price"));
    }
    async function mark(slot: number, market: (typeof markets)[number], generation?: string, elapsed: ValuationTimer = untimedValuation, context?: {
        traceId: string;
        episodeId: string;
        attempt: number;
        reason: string;
    }) {
        const { debt, col: collateral } = market;
        admittedPriceStats.reads++;
        const audit = { marketId: market.id, slot, generation, ...context, atMs: Date.now(), outcome: "pending" };
        if (valuationAttempts.length === 64) {
            valuationAttempts.shift();
            omittedValuationAttempts++;
        }
        valuationAttempts.push(audit);
        try {
            const flight = inFlightPrices;
            if (flight && flight.generation === generation && flight.markets.has(market.id))
                await elapsed("joinOpeningPrice", () => flight.done);
            const earlyPrice = earlyPrices.get(market.id);
            earlyPrices.delete(market.id);
            const batch = (earlyPrice && earlyPrice.generation === generation &&
                marketPrice(earlyPrice.batch, market, mints, slot, Date.now(), true)) ? earlyPrice.batch :
                await readPriceBatch(slot, [...new Set([mints[0], mints[1], debt, collateral])], elapsed, generation);
            const result = marketPrice(batch, { col: collateral, debt }, mints, slot, Date.now(), false);
            if (!result)
                throw new MissingCandidateMark("Stale or missing candidate mark");
            const entry = generation ? await elapsed("valuationGraphAdmission", () => publishMarks(batch, generation, market)) : undefined;
            audit.outcome = "admitted";
            return { value: result, entry };
        }
        catch (error) {
            if (error instanceof MissingCandidateMark && opts.recoverMissingPrices && generation) {
                recoveryPrices.missing(market.id, generation);
                recoverPrices(slot, generation);
            }
            audit.outcome = clean(error);
            throw error;
        }
    }
    function prepareWhileIdle() {
        if (!opts.preparePrices || recoveryPrices.refreshing || !process.env.JUPITER_API_KEY || candidateTask || pendingCandidates.size ||
            !latestConfirmedHealthSlot || !markets.some(m => covers(m.id)) ||
            b.quoteAttempts + maxCandidates + 3 >= b.limits.maxQuotes || b.estimatedCredits + 10 >= credits ||
            b.attempts + 10 >= b.limits.maxRequests || Date.now() + 3000 >= deadline)
            return;
        const generation = markGeneration();
        if (generation === undefined)
            return;
        const usable = () => !interrupted && !opts.stopSignal?.aborted && !b.stopReason &&
            Date.now() < deadline && markGeneration() === generation;
        const interval = Math.max(12000, Math.ceil(seconds * 1000 / Math.max(1, maxCandidates * 2 - 3)));
        preparedMarks.refresh(Date.now(), interval, generation, usable, async () => {
            const batch = await readPriceBatch(latestConfirmedHealthSlot, valuationTokens, untimedValuation, typeof generation === "string" ? generation : undefined, false);
            if (native && typeof generation === "string" && mirror!.take([clockKey], 0, freshMs)?.graph) {
                for (const market of markets) {
                    if (!usable())
                        throw Error("Price preparation source changed");
                    await publishMarks(batch, generation, market);
                }
            }
            return batch;
        });
    }
    const recentChecks = new Map<number, {
        fingerprint: string;
        retry: number;
    }>();
    const draftKeys = new Map<number, readonly string[]>();
    let expandedNativeKeys = false;
    const seeds = new Map<number, readonly string[]>();
    const settledMarketEpisodes = new Set<string>();
    const callbackEpisodes = new Set<string>();
    let candidateTask: Promise<void> | undefined;
    let recordMarketUpdate: ((market: number, detail: Record<string, unknown>) => void) | undefined;
    async function candidate(v: (typeof markets)[number], waiting: WaitingCandidate) {
        let s = waiting.band;
        const { episode: coveredEpisode, ingressMonoMs, traceId } = waiting;
        const spansMs = { ...waiting.spansMs };
        const marketDecisions: Record<string, unknown>[] = [];
        const candidateEvent = (stage: string, fields: Record<string, unknown> = {}) => {
            const row = { kind: "candidate", stage, traceId, market: v.id, healthSlot: s.slot,
                economicRevision: waiting.economicRevision, sourceView: waiting.sourceView, at: Date.now(), monoNs: String(process.hrtime.bigint()), ...fields };
            remember(row);
            if (opts.experimentalMarketDecisions && (stage === "market-update" || stage.startsWith("experimental-market-"))) {
                if (marketDecisions.length === 32)
                    marketDecisions.shift();
                marketDecisions.push(row);
            }
        };
        spansMs.candidateQueue = Number(process.hrtime.bigint() - BigInt(waiting.enqueuedMonoNs)) / 1e6;
        candidateEvent("queue-exit", { queueDepth: pendingCandidates.size, enqueuedMonoNs: waiting.enqueuedMonoNs,
            workerSpans: { ...spansMs } });
        if (opts.experimentalMarketDecisions)
            recordMarketUpdate = (id, detail) => {
                if (id === v.id)
                    candidateEvent("market-update", detail);
            };
        const valuation = { reads: 0, admittedHits: 0, admittedMisses: 0 };
        const elapsed = async <T>(name: string, work: () => Promise<T>) => {
            const startedNs = process.hrtime.bigint();
            let completed = false;
            try {
                const result = await work();
                completed = true;
                return result;
            }
            finally {
                const endedNs = process.hrtime.bigint(), durationMs = Number(endedNs - startedNs) / 1e6;
                spansMs[name] = (spansMs[name] ?? 0) + durationMs;
                if (name === "valuation" || name === "ownerContextPreparation")
                    candidateEvent("preparation-phase", { phase: name, completed, startedNs: String(startedNs), endedNs: String(endedNs), durationMs });
            }
        };
        if (v.id !== 3 && opts.onCandidate && !opts.marketPrincipals?.[v.id]) {
            candidateEvent("skip", { reason: "unqualified-market" });
            return;
        }
        const episodeId = start + "/" + v.id + "/" + coveredEpisode;
        if (settledMarketEpisodes.has(episodeId) || (v.id !== 3 && coveredEpisode === undefined)) {
            candidateEvent("skip", { reason: "settled-or-uncovered-episode", episodeId });
            return;
        }
        const fingerprintFor = (revision: string | undefined) => [
            coveredEpisode, waiting.lineage ?? "legacy", revision ?? "legacy",
            s.h.topTick,
            s.h.rate,
            s.h.liquidationTick,
            ...s.feeds.map((f) => f.publishedSlot),
        ].join("/");
        const fingerprint = fingerprintFor(waiting.economicRevision);
        if (recentChecks.get(v.id)?.fingerprint === fingerprint &&
            Date.now() < recentChecks.get(v.id)!.retry) {
            candidateEvent("skip", { reason: "same-fingerprint-backoff", fingerprint });
            return;
        }
        if (opts.settlementStudy && v.id === 3) {
            const interval = captureInterval(Date.now(), start, cadenceEnd, maxCandidates, deadline);
            if (interval === null || interval <= lastCaptureInterval) {
                skippedCaptureChecks++;
                return;
            }
            lastCaptureInterval = interval;
        }
        recentChecks.set(v.id, { fingerprint, retry: Date.now() + 15000 });
        let file = "";
        const profileKeys = expandedNativeKeys ? (draftKeys.get(v.id) ?? []).filter(key => !binaryKeys.has(key)) : [];
        const initialKeys = [...seeds.get(v.id)!, ...profileKeys, ...(actor?.addresses ?? [])];
        let requiredKeys = new Set(initialKeys);
        const candidateAccounts = (rows: ShadowCapture["rows"]) => {
            if (!native)
                return causalCandidateKeys(v, [...requiredKeys], rows, binaryKeys, 100, closureOwner);
            const source = waiting.sourceView;
            const poolKeys = [String(validationVaultAddress("state", v.id)), ...repaymentPath(v.col, v.debt).map(leg => leg.pool)];
            const local = source && mirror!.previewRows(poolKeys, source.generation, source.slot);
            return nativeCandidateKeys(v, [...requiredKeys], { ...local, ...rows }, binaryKeys, closureOwner);
        };
        let keys = new Set(candidateAccounts(waiting.healthRows));
        let clockRetries = 0, rechecks = 0, maximumFromPriorQualification: string | undefined;
        let minSlot = s.slot, markNow: ReturnType<typeof marketPrice>;
        let markGenerationId: string | number | undefined;
        let markEntry: AdmittedMarkEntry | undefined;
        let financialPreparation: FinancialPreparation | undefined;
        let priorOwnerBank: FinancialPreparation | undefined;
        let replacementRequested = false;
        const startingLineage = waiting.lineage;
        const renewalLineage = waiting.renewalLineage;
        const originSlot = s.slot;
        let previousPhase = "queue-exit";
        for (let i = 0; i < 8; i++) {
            if (native && startingLineage && waiting.healthLease && !waiting.healthLease()) {
                const healthKeys = marketHealthKeys.get(v.id)!;
                const latest = mirror!.acquire(healthKeys, Math.max(minSlot, s.slot + 1), 1500, { market: v.id, stage: 1 });
                const status = state.get(v.id)!;
                const record = (reason: string, slot?: number) => candidateEvent("candidate-refresh", {
                    reason, previousPhase, originSlot, successorSlot: slot, attempt: i, spansMs: { ...spansMs },
                    pendingKeys: "keys" in latest ? latest.keys : undefined,
                    startingLineage, previousLineage: waiting.lineage, observedLineage: latest.status === "Ready" ? latest.lease.lineageId : undefined,
                    provedRenewal: latest.status === "Ready" && latest.lease.renewalLineageId === renewalLineage &&
                        latest.lease.lineageId !== waiting.lineage,
                    observedSourceView: latest.status === "Ready" ? latest.lease.sourceView : undefined
                });
                if (interrupted || opts.stopSignal?.aborted || Date.now() >= deadline ||
                    latest.status !== "Ready" || latest.lease.renewalLineageId !== renewalLineage ||
                    status.observedInsideEpisodes !== coveredEpisode || !latest.lease.graph) {
                    const reason = interrupted || opts.stopSignal?.aborted ? "operator-stop" : Date.now() >= deadline ? "observer-deadline" :
                        latest.status !== "Ready" ? latest.status : latest.lease.renewalLineageId !== renewalLineage ? "source-lineage-changed" :
                            status.observedInsideEpisodes !== coveredEpisode ? "eligibility-episode-changed" : "missing-successor-graph";
                    record(reason, latest.status === "Ready" ? latest.lease.snapshot.slot : undefined);
                    if (reason === "PendingRelevantWrites" || reason === "Stale")
                        q.push(v.id, "successor health recheck", Math.max(minSlot, s.slot + 1));
                    recentChecks.delete(v.id);
                    return;
                }
                const successor = latest.lease, bank = successor.snapshot;
                const cachedHealth = qualifiedHealth.get(v.id);
                const current = cachedHealth?.band.slot === bank.slot && cachedHealth.lineage === successor.lineageId &&
                    cachedHealth.episode === coveredEpisode && cachedHealth.healthLease?.();
                const renewed = lead && waiting.lineage === successor.lineageId && waiting.sourceView?.generation === successor.generation
                    ? renewClockBand(v, waiting.band, waiting.healthRows, bank) : undefined;
                const band = current ? cachedHealth.band : renewed ?? (await elapsed("successorHealth", () => candid.run<Decision[]>({
                    capture: bank, ids: [v.id], revalidate: true, nativeActorHealth: !!actor,
                    runtimeView: { source: "observer-revalidation", generation: successor.generation, registry: registry!.digest }
                }, Math.min(deadline, Date.now() + 1500))))[0]?.band;
                if (!successor.valid()) {
                    record("changed-during-health", bank.slot);
                    continue;
                }
                if (!band || band.marketId !== v.id || band.slot !== bank.slot || band.h.slot !== bank.slot ||
                    status.observedInsideEpisodes !== coveredEpisode) {
                    record(band?.h.classification ?? "unverified", bank.slot);
                    recentChecks.delete(v.id);
                    return;
                }
                record(band.h.classification, bank.slot);
                if (band.h.classification !== "inside-liquidation-band") {
                    if (!opts.experimentalMarketDecisions || successor.lineageId !== waiting.lineage) {
                        recentChecks.delete(v.id);
                        return;
                    }
                    candidateEvent("experimental-market-decision", { wouldStop: true, action: "continue-to-sizing",
                        decision: band.h.classification, slot: bank.slot, topTick: band.h.topTick, liquidationTick: band.h.liquidationTick });
                }
                const poolView = mirror!.take(healthPoolKeys([v], healthKeys), bank.slot, 1500);
                const rows = poolView?.snapshot.slot === bank.slot && poolView.bankId === successor.bankId &&
                    poolView.lineageId === successor.lineageId ? poolView.snapshot.rows : bank.rows;
                if (successor.lineageId !== waiting.lineage)
                    requiredKeys = new Set(initialKeys);
                waiting = { ...waiting, band, healthRows: rows, healthLease: successor.valid, lineage: successor.lineageId, sourceView: successor.sourceView,
                    economicRevision: graphPlanningRevision(successor.generation, latest.lease.graph![v.id]) };
                s = band;
                minSlot = bank.slot;
                keys = new Set(candidateAccounts(rows));
                markNow = undefined;
                markEntry = undefined;
                financialPreparation = undefined;
                maximumFromPriorQualification = undefined;
            }
            const readStarted = performance.now(), priorSubscriptionMs = spansMs.subscriptionReady ?? 0;
            const draft = drafts.get(v.id), source = waiting.sourceView;
            const hintView = draft?.needed?.length && native ? mirror!.take([clockKey], minSlot, Math.min(freshMs, 1500)) : undefined;
            const hints = draft && source && hintView && waiting.healthLease?.() && waiting.band.slot === source.slot &&
                draft.marketId === v.id && draft.generation === source.generation && draft.bankId === source.bank && draft.slot === source.slot &&
                hintView.generation === source.generation && hintView.bankId === source.bank && hintView.snapshot.slot === source.slot
                ? draft.needed?.filter(key => !binaryKeys.has(key)).slice(0, 64) ?? [] : [];
            const enrolled = native && source ? mirror!.enrolledMarketKeys(v.id, source.generation) : [];
            const learned = native && source ? simulationReads.names(v.id, source.generation, source.slot) : [];
            const top = waiting.band.h.topTick;
            if (native && source && Number.isInteger(top) && Math.abs(top) <= 16383)
                learned.push(String(validationVaultAddress("tick", v.id, top)));
            let admissionKeys = [...new Set([...keys, ...enrolled, ...hints, ...learned])];
            const acquire = (selected: string[]) => provider.acquire({ market: v.id, keys: selected, minSlot, maxAgeMs: Math.min(freshMs, 1500),
                health: waiting.healthLease, signal: opts.stopSignal, deadline, elapsed });
            let admission = await acquire(admissionKeys);
            let missingRoute: string[] | undefined;
            if (native && draft?.status === "noOpportunity" && admission.status === "NeedsAccounts" && admission.keys?.length) {
                const mandatory = new Set([...requiredKeys, ...enrolled, ...hints, ...learned]);
                if (admission.keys.every(key => !mandatory.has(key))) {
                    missingRoute = admission.keys;
                    admissionKeys = admissionKeys.filter(key => !missingRoute!.includes(key));
                    admission = await acquire(admissionKeys);
                }
            }
            if (admission.status !== "Ready") {
                if (admission.status === "NeedsAccounts" && source && native && waiting.healthLease?.()) {
                    const exactView = mirror!.take([String(validationVaultAddress("state", v.id))], source.slot, freshMs);
                    const rows = exactView?.bankId === source.bank && exactView.generation === source.generation &&
                        exactView.snapshot.slot === source.slot && exactView.valid() ? mirror!.previewRows([...requiredKeys], source.generation, source.slot) : undefined;
                    const related = rows && relatedVaultKeys(v.id, rows, admission.keys ?? []);
                    if (related?.length) {
                        const batch = mirror!.acquire(related, source.slot, freshMs, { market: v.id, stage: 8 });
                        if (batch.status === "NeedsAccounts")
                            candidateEvent("vault-dependency-batch", { slot: source.slot, missingAccounts: batch.keys });
                    }
                }
                candidateEvent("state-admission", { reason: admission.status, minSlot, missingAccounts: admission.keys });
                state.get(v.id)!.lastMarketCandidate = admission.status;
                if (native && (admission.status === "PendingRelevantWrites" || admission.status === "NeedsAccounts") && source) {
                    blockedCandidates.set(v.id, { keys: admission.keys?.length ? admission.keys : admissionKeys, slot: minSlot, generation: source.generation });
                    releaseCandidates();
                }
                recentChecks.delete(v.id);
                return;
            }
            const lease = admission.lease, exact = lease.snapshot, frozen = lease.legacy, mirrorInput = lease.native;
            if (markGenerationId !== lease.generation || (mirrorInput?.graph &&
                !admittedMarks.current(markEntry, mirrorInput.generation, v.id)))
                markNow = undefined;
            markGenerationId = lease.generation;
            let reviewedMarketSuccessor: (() => boolean) | undefined;
            const stillCurrent = () => !interrupted && !opts.stopSignal?.aborted && Date.now() < deadline &&
                (lease.valid() || !!reviewedMarketSuccessor?.());
            if (!stillCurrent()) {
                candidateEvent("skip", { reason: "stateChangedBeforeValuation" });
                recentChecks.delete(v.id);
                state.get(v.id)!.lastMarketCandidate = "stateChangedBeforeValuation";
                return;
            }
            if (actor) {
                const status = mirrorInput?.graph && mirror!.actorScope(actor.addresses)
                    ? actorAdmission(actor, exact.rows) : "ActorScopeUnavailable";
                if (status !== "Ready") {
                    candidateEvent("actor-admission", { reason: status });
                    state.get(v.id)!.lastMarketCandidate = status;
                    if (v.id === 3)
                        recentCandidateStatus = status;
                    return;
                }
            }
            const preview = drafts.get(v.id), sizes = v.id === 3 ? eurcSizes : opts.marketPrincipals?.[v.id];
            if (actor && opts.prepareFinancialInputs && sizes?.length && mirrorInput?.graph &&
                preview && (preview.status === "noOpportunity" ||
                (preview.sizing && smallFixedDebt(v.id, BigInt(preview.sizing.terms.debt)))) &&
                preview.generation === mirrorInput.generation &&
                preview.slot <= exact.slot && exact.slot - preview.slot <= 32) {
                const view = { source: "native-completed", generation: mirrorInput.generation, bankId: mirrorInput.bankId,
                    sequence: mirrorInput.sequence, registry: registry!.digest };
                const proof = await elapsed("currentBankSizeProbe", () => candid.run<import("./actor-market-plan.ts").SizeProbe>({
                    revalidate: true, capture: exact, runtimeView: view, sizeProbe: { market: v.id, owner: actor.owner, principals: sizes }
                }, Math.min(deadline, waiting.bankDeadlineMs))).catch(error => {
                    candidateEvent("size-probe-unavailable", { slot: exact.slot, reason: clean(error) });
                    return undefined;
                });
                candidateEvent("size-probe", { slot: exact.slot, bank: mirrorInput.bankId, status: proof?.status ?? "unknown",
                    principals: proof?.principals ?? [], reason: proof?.reason, previewSlot: preview.slot });
                if ([11, 14, 25, 27, 57].includes(v.id) && proof?.status === "repayment-impossible" && proof.slot === exact.slot &&
                    proof.bounds?.length && proof.principals.length === sizes.length &&
                    sizes.every((value, index) => value === proof.principals[index])) {
                    state.get(v.id)!.lastMarketCandidate = "repaymentImpossible";
                    candidateEvent("skip", { reason: "current-bank-repayment-impossible", slot: exact.slot,
                        principals: proof.principals, bounds: proof.bounds });
                    recentChecks.delete(v.id);
                    return;
                }
                if (proof?.status === "zero" && proof.slot === exact.slot && proof.principals.length === sizes.length &&
                    sizes.every((value, index) => value === proof.principals[index])) {
                    state.get(v.id)!.lastMarketCandidate = "zeroSize";
                    candidateEvent("skip", { reason: "current-bank-zero-liquidatable-size", slot: exact.slot,
                        collateral: "0", debt: "0", principals: proof.principals });
                    recentChecks.delete(v.id);
                    return;
                }
            }
            if (missingRoute) {
                if (native && source) {
                    blockedCandidates.set(v.id, { keys: missingRoute, slot: minSlot, generation: source.generation });
                    releaseCandidates();
                }
                candidateEvent("state-admission", { reason: "NeedsAccounts", minSlot, missingAccounts: missingRoute });
                state.get(v.id)!.lastMarketCandidate = "NeedsAccounts";
                recentChecks.delete(v.id);
                return;
            }
            const ahead = opts.experimentalMarketDecisions && priorOwnerBank &&
                mirrorInput?.generation === priorOwnerBank.generation && canPlanAhead(priorOwnerBank, exact.slot)
                ? priorOwnerBank : undefined;
            if (!ahead && priorOwnerBank && mirrorInput?.generation === priorOwnerBank.generation &&
                exact.slot > priorOwnerBank.firstSlot) {
                const replace = opts.experimentalMarketDecisions && opts.prepareFinancialInputs && mirrorInput.graph &&
                    waiting.healthLease?.() && lease.valid() && !interrupted && !opts.stopSignal?.aborted &&
                    Date.now() < deadline && canRequestReplacement(priorOwnerBank, exact.slot, replacementRequested);
                candidateEvent(replace ? "financial-preparation-replacing" : "financial-preparation-deferred", { reason: "confirmed-context-behind-successor",
                    originSlot, requestedSlot: priorOwnerBank.sourceSlot, firstSlot: priorOwnerBank.firstSlot,
                    successorSlot: exact.slot, slotsAhead: exact.slot - priorOwnerBank.firstSlot,
                    remainingMs: priorOwnerBank.expiresAtMs - Date.now(), hasPlan: !!priorOwnerBank.planning,
                    markSlot: priorOwnerBank.planning?.marks.slot });
                if (!replace) {
                    state.get(v.id)!.lastMarketCandidate = "financialPreparationDeferred";
                    recentChecks.delete(v.id);
                    return;
                }
                replacementRequested = true;
                priorOwnerBank = undefined;
                financialPreparation = undefined;
            }
            if (native && mirrorInput?.graph && opts.onCandidate && !markNow) {
                const at = performance.now();
                const admitted = admittedMarks.inspect(v, mints, exact.slot, Date.now(), mirrorInput.generation);
                spansMs.valuationReuse = (spansMs.valuationReuse ?? 0) + performance.now() - at;
                if (admitted.status === "AwaitBank") {
                    admittedPriceStats.waits++;
                    recentChecks.delete(v.id);
                    state.get(v.id)!.lastMarketCandidate = "awaitingAdmittedMarkBank";
                    if (v.id === 3)
                        recentCandidateStatus = "awaitingAdmittedMarkBank";
                    const deferred = { name: "awaitBank" as const, marketId: v.id, sourceSlot: exact.slot,
                        requiredSlot: admitted.minSlot, generation: mirrorInput.generation, traceId, episodeId,
                        expiresAtMs: admitted.expiresAtMs, phase: "candidate-admission" as const,
                        candidateCaptures: candidateCount, priceRequests: b.quoteService["/price/v3"]?.attempts ?? 0,
                        blockTimeRequests: b.rpcMethods.getBlockTime?.attempts ?? 0 };
                    if (valuationDeferrals.length === 64) {
                        valuationDeferrals.shift();
                        omittedValuationDeferrals++;
                    }
                    valuationDeferrals.push(deferred);
                    if (valuationEvents.hasSubscribers)
                        valuationEvents.publish(deferred);
                    candidateEvent("valuation-deferred", deferred);
                    return;
                }
                markNow = admitted.status === "Ready" ? admitted.mark : undefined;
                markEntry = admitted.status === "Ready" ? admitted.entry : undefined;
                if (admitted.status === "Ready") {
                    valuation.admittedHits++;
                    admittedPriceStats.hits++;
                }
                else {
                    valuation.admittedMisses++;
                    admittedPriceStats.misses++;
                }
            }
            else if (i === 0 && opts.preparePrices && covers(v.id)) {
                markNow = preparedMarks.take(v, mints, exact.slot, Date.now(), lease.generation, mirrorInput?.graph ? batch => admittedMarks.matches(batch, mirrorInput.generation, v.id) : undefined);
                if (markNow && mirrorInput?.graph) {
                    const admitted = admittedMarks.take(v, mints, exact.slot, Date.now(), mirrorInput.generation);
                    markNow = admitted?.mark;
                    markEntry = admitted?.entry;
                }
            }
            if (opts.recoverMissingPrices && opts.onCandidate && !markNow && mirrorInput?.graph &&
                recoveryPrices.needs(v.id, mirrorInput.generation)) {
                const generation = mirrorInput.generation;
                recoverPrices(exact.slot, generation);
                recentChecks.delete(v.id);
                candidateEvent("valuation-deferred", { reason: "no-current-independent-price", slot: exact.slot,
                    recovery: recoveryPrices.stats });
                return;
            }
            if (markNow)
                recoveryPrices.clear(v.id);
            if (!file) {
                file = writer.candidateName(candidateCount, maxCandidates);
                candidateCount++;
            }
            if (opts.onCandidate && !markNow) {
                previousPhase = "valuation";
                valuation.reads++;
                const observed = await elapsed("valuation", () => mark(exact.slot, v, mirrorInput?.graph ? mirrorInput.generation : undefined, elapsed, { traceId, episodeId, attempt: i, reason: "missing-admitted-mark" }));
                markNow = observed.value;
                markEntry = observed.entry;
                if (mirrorInput?.graph && !lease.valid())
                    continue;
            }
            if (ahead) {
                financialPreparation = ahead;
                candidateEvent("successor-planning", { firstSlot: ahead.firstSlot, successorSlot: exact.slot, attempt: i });
                if (!lease.valid())
                    continue;
            }
            else if (opts.prepareFinancialInputs) {
                previousPhase = "owner-preparation";
                if (!mirrorInput?.graph) {
                    candidateEvent("financial-preparation-deferred", { reason: "graph-unavailable" });
                    state.get(v.id)!.lastMarketCandidate = "financialGraphUnavailable";
                    recentChecks.delete(v.id);
                    return;
                }
                const request: FinancialPreparationRequest = {
                    ...(v.id === 3 ? { route: "sol-eurc" as const } : { route: "reference-markets" as const, marketId: v.id }),
                    sourceSlot: exact.slot, observedAtMs: exact.capturedAt, generation: mirrorInput.generation, overlap: !!opts.experimentalMarketDecisions
                };
                try {
                    financialPreparation = await elapsed("ownerContextPreparation", () => opts.prepareFinancialInputs!(request, async (category, value, sourceSlot) => {
                        if (opts.stopSignal?.aborted || interrupted)
                            throw new FinancialPreparationUnavailable("Observer stopped during financial preparation");
                        const scope = category === 0 || category === 5 ? 0 : v.id;
                        await mirror!.publishInput(mirrorInput.generation, category, scope, value, sourceSlot);
                    }));
                    priorOwnerBank = financialPreparation;
                }
                catch (error) {
                    if (!(error instanceof FinancialPreparationUnavailable))
                        throw error;
                    candidateEvent("financial-preparation-deferred", { reason: clean(error) });
                    state.get(v.id)!.lastMarketCandidate = "financialPreparationDeferred";
                    recentChecks.delete(v.id);
                    return;
                }
                if (!lease.valid())
                    continue;
            }
            if (opts.experimentalMarketDecisions && mirrorInput?.graph && financialPreparation) {
                const token = financialPreparation, original = mirrorInput, observedKeys = admissionKeys;
                const inputs = mirror!.financialInputFence(original.generation, v.id);
                const healthKeys = marketHealthKeys.get(v.id)!;
                const marketData = new Set(healthKeys.filter((key, index) => index > 0 && key !== v.oracle && index < healthKeys.length - 1));
                let loggedSlot = 0;
                let lastFailure: string | undefined;
                const rejectSuccessor = (reason: string, successorSlot?: number) => {
                    if (lastFailure !== reason) {
                        lastFailure = reason;
                        candidateEvent("experimental-market-rejected", { sourceSlot: exact.slot, successorSlot, reason,
                            remainingMs: token.expiresAtMs - Date.now() });
                    }
                    return false;
                };
                reviewedMarketSuccessor = () => {
                    if (!inputs?.())
                        return rejectSuccessor("financial-input-changed");
                    if (Date.now() > token.expiresAtMs)
                        return rejectSuccessor("expired-preparation");
                    const update = mirror!.acquire(observedKeys, exact.slot + 1, 1500);
                    if (update.status !== "Ready")
                        return rejectSuccessor(update.status);
                    const latest = update.lease, slot = latest.snapshot.slot;
                    if (!latest.graph)
                        return rejectSuccessor("missing-graph", slot);
                    if (latest.lineageId !== original.lineageId || latest.generation !== original.generation)
                        return rejectSuccessor("lineage-or-generation-changed", slot);
                    if (latest.graph[v.id][3] !== original.graph![v.id][3] || latest.graph[v.id][4] !== original.graph![v.id][4])
                        return rejectSuccessor("financial-dependency-changed", slot);
                    if (!onlyMarketObservationsChanged(exact, latest.snapshot, marketData))
                        return rejectSuccessor("non-market-account-changed", slot);
                    lastFailure = undefined;
                    if (loggedSlot !== latest.snapshot.slot) {
                        loggedSlot = latest.snapshot.slot;
                        candidateEvent("experimental-market-update", { sourceSlot: exact.slot, successorSlot: loggedSlot,
                            action: "continue-with-independent-financial-review" });
                    }
                    return true;
                };
            }
            spansMs.valuation ??= 0;
            time.candidateBankRead.add(Math.max(0, performance.now() - readStarted - ((spansMs.subscriptionReady ?? 0) - priorSubscriptionMs)));
            minSlot = exact.slot;
            const cached = opts.onCandidate && deploymentProof && ws.covers(v.id) &&
                ws.writes.current(deploymentProof.revision) && Date.now() - deploymentProof.value.checkedAt < 60000
                ? deploymentProof.value : undefined;
            const checkedDeployment = native ? { seal: registry!.seal, slot: exact.slot, checkedAt: exact.capturedAt } : cached ?? await elapsed("deploymentCheck", () => refreshDeployments(exact.slot));
            if (cached)
                deploymentCacheHits++;
            if (!stillCurrent()) {
                recentChecks.delete(v.id);
                state.get(v.id)!.lastMarketCandidate = "stateChangedDuringCapture";
                return;
            }
            if (mirrorInput?.graph) {
                const currentFingerprint = fingerprintFor(graphPlanningRevision(mirrorInput.generation, mirrorInput.graph[v.id]));
                recentChecks.set(v.id, { fingerprint: currentFingerprint, retry: Date.now() + 15000 });
            }
            if (financialPreparation && financialContextEvents.hasSubscribers)
                financialContextEvents.publish({ name: "ownerContextValidated", slot: exact.slot,
                    generation: mirrorInput!.generation, id: financialPreparation.id });
            if (actor && (!financialPreparation || !mirrorInput?.graph)) {
                state.get(v.id)!.lastMarketCandidate = "actorContextUnavailable";
                return;
            }
            const handoff = (input: CandidateInput, bank = exact) => {
                if (!stillCurrent())
                    throw Error("Candidate dependency versions changed before handoff");
                const dependencyFingerprint = captureFingerprint(bank.rows, bank.slot, checkedDeployment.seal);
                const handoffMonoMs = performance.now();
                let signedContext: (() => boolean) | undefined;
                const valid = () => stillCurrent() && (signedContext?.() ?? true) && (!input.actorPlan ||
                    !!financialPreparation?.planning && Date.now() <= financialPreparation.expiresAtMs &&
                        Date.now() >= financialPreparation.planning.marks.atMs && Date.now() - financialPreparation.planning.marks.atMs <= 60000);
                if (input.actorPlan && financialPreparation)
                    bindIssuedActorPlan(financialPreparation, input.actorPlan, valid);
                const offer = { ...input, validateObservedState: valid, observerTrace: { traceId, episodeId, marketId: v.id,
                        sourceSlot: bank.slot, dependencyFingerprint, ingressMonoMs, handoffMonoMs, spansMs: { ...spansMs }, valuation: { ...valuation },
                        ...(opts.experimentalMarketDecisions && { marketDecisions }),
                        stream: native && mirrorInput ? { source: "native-completed" as const, generation: mirrorInput.generation,
                            bankId: mirrorInput.bankId, sequence: mirrorInput.sequence, registry: registry!.digest,
                            watchedAccounts: admissionKeys.length } : frozen ? { source: "confirmed-accountSubscribe" as const, generation: frozen.generation,
                            watchedAccounts: frozen.versions.size, parentSlot: null, writeOrder: "unavailable" as const,
                            revisionFingerprint: revisionFingerprint(frozen) } : null } };
                if (!input.actorPlan)
                    Object.defineProperty(offer, "preparedCapture", { value: bank });
                if (financialPreparation)
                    Object.defineProperty(offer, "financialPreparation", { value: financialPreparation });
                if (native && mirrorInput?.graph) {
                    const publish: FinancialGraphInput = async (category, value, sourceSlot) => {
                        const scope = category === 0 || category === 5 ? 0 : v.id;
                        await mirror!.publishInput(mirrorInput.generation, category, scope, value, sourceSlot);
                        if (category === 0 && !signedContext) {
                            const message = mirror!.acquire(admissionKeys, bank.slot, 1500, { market: v.id, stage: 10 });
                            signedContext = message.status === "Ready" && message.lease.generation === mirrorInput.generation ?
                                () => message.lease.valid() || !!reviewedMarketSuccessor?.() : () => false;
                        }
                    };
                    Object.defineProperty(offer, "publishFinancialInput", { value: publish });
                }
                return offer;
            };
            const dispatch = async (offer: CandidateInput) => {
                try {
                    candidateEvent("owner-handoff", { sourceSlot: offer.sourceSlot, principal: offer.principal, route: offer.route });
                    const result = await opts.onCandidate!(offer);
                    candidateEvent("owner-outcome", { result });
                    return result;
                }
                catch (error) {
                    candidateEvent("owner-error", { reason: clean(error) });
                    if (!(error instanceof FinancialGraphChanged))
                        throw error;
                    recentChecks.delete(v.id);
                    q.push(v.id, "financial inputs changed");
                    return { status: "deferred", reason: "financial inputs changed before route construction" };
                }
            };
            const deferredEvidence: (() => Promise<unknown>)[] = [];
            const evidence = async (name: string, save: () => Promise<unknown>) => {
                if (opts.onCandidate)
                    deferredEvidence.push(() => elapsed(name, save));
                else
                    await elapsed(name, save);
            };
            if (opts.onCandidate)
                write("current-attempt.json", { traceId, episodeId, marketId: v.id, capture: file + "-" + i,
                    slot: exact.slot, capturedAt: exact.capturedAt, deployment: checkedDeployment.seal });
            const evaluatedMark = markNow;
            const evaluatedCeiling = maximumFromPriorQualification;
            try {
                await evidence("captureEvidence", () => writer.submit(file + "-" + i + ".json.gz", {
                    exact,
                    marketId: v.id,
                    deployment: checkedDeployment,
                    usdMark: evaluatedMark ?? null,
                    maximumFromPriorQualification: evaluatedCeiling ?? null,
                    provenance: mirrorInput ? { source: "processed-complete", bank: mirrorInput.bankId,
                        generation: mirrorInput.generation, sequence: mirrorInput.sequence, operator: "counterfactual" } :
                        "confirmed-mainnet plus counterfactual operator-only overlay",
                }, true));
                const localStarted = Date.now();
                candidateEvent("sizing-started", { attempt: i, slot: exact.slot });
                const result = await elapsed("candidateWorker", () => candid
                    .run<{
                    status: string;
                    unused?: string;
                    limit?: string;
                    amountRetry?: {
                        from: string;
                        to: string;
                        reason: string;
                    };
                    needed?: string[];
                    output?: CandidateInput;
                    researchCandidate?: CandidateInput;
                }>({
                    candidate: true,
                    ...(actor && { actorJob: { actor: opts.sourceActor, financial: financialPreparation,
                            draft: drafts.get(v.id)?.generation === lease.generation ? drafts.get(v.id) : undefined,
                            experimentalMarketDecisions: opts.experimentalMarketDecisions === true,
                            lineage: mirrorInput!.lineageId, dependencies: mirrorInput!.dependencyWitness(), revisions: Array.from(mirrorInput!.graph![v.id], r => r === undefined ? null : String(r)) } }),
                    marketId: v.id,
                    threshold: preparedThreshold(waiting.band, v, waiting.healthRows, exact),
                    qualified: opts.marketPrincipals?.[v.id],
                    studyOnly: opts.settlementStudy === true,
                    capture: exact,
                    runtimeView: mirrorInput ? { source: "native-completed", generation: mirrorInput.generation,
                        bankId: mirrorInput.bankId, sequence: mirrorInput.sequence, registry: registry!.digest } :
                        { source: "confirmed-accountSubscribe", generation: lease.generation },
                    usdMark: markNow,
                    maximumFromPriorQualification,
                }, Math.min(deadline, Date.now() + 9000))
                    .catch(async (error) => {
                    candidateEvent("sizing-error", { slot: exact.slot, reason: clean(error) });
                    if (!opts.settlementStudy)
                        throw error;
                    const reason = clean(error);
                    const status = reason.includes("Confirmed clock differs from capture")
                        ? "clockMismatch"
                        : "workerUnavailable";
                    await writer.submit(file + "-" + i + "-decision.json.gz", { status, reason }, true);
                    if (status === "clockMismatch" && clockRetries++ === 0)
                        return {
                            status: "retryClock",
                            needed: undefined,
                            output: undefined,
                            researchCandidate: undefined,
                        };
                    throw error;
                }));
                if (result.status === "retryClock") {
                    minSlot = exact.slot + 1;
                    continue;
                }
                if (native && result.status === "incompleteClosure" && mirrorInput?.graph &&
                    mirror?.graphGeneration === mirrorInput.generation) {
                    const names = (result.needed ?? []).filter(key => !binaryKeys.has(key) && !admissionKeys.includes(key));
                    simulationReads.remember(v.id, mirrorInput.generation, exact.slot, names);
                    if (names.length) {
                        blockedCandidates.set(v.id, { keys: names, slot: exact.slot, generation: mirrorInput.generation });
                        releaseCandidates();
                    }
                    candidateEvent("simulation-dependencies", { slot: exact.slot, missingAccounts: names });
                }
                time.candidateWorker.add(Date.now() - localStarted);
                if ("amountRetry" in result && result.amountRetry)
                    candidateEvent("qualified-amount-retry", { slot: exact.slot, ...result.amountRetry, outcome: result.status });
                if (result.status === "unspentUsdcExceedsRisk" || result.status === "noFundedRepayment" || result.status === "minimumInventoryExceedsRisk")
                    candidateEvent("repayment-declined", { slot: exact.slot, reason: result.status, elapsedMs: Date.now() - localStarted,
                        ...("unused" in result && { unusedUsdcUnits: result.unused, maxUnusedUsdcUnits: result.limit }) });
                candidateEvent("sizing-complete", { attempt: i, status: result.status, slot: exact.slot,
                    evidence: file + "-" + i + "-decision.json.gz", route: result.output?.route, principal: result.output?.principal,
                    terms: result.output?.discoveryTerms, generation: lease.generation, bank: mirrorInput?.bankId, sequence: mirrorInput?.sequence });
                if (v.id === 3 && coveredEpisode !== undefined &&
                    ["fullSimulationRejected", "naturalFullExecution", "researchFullSimulation", "noRiskAdmissibleQualifiedSize"].includes(result.status)) {
                    constructedEpisodes.add(coveredEpisode);
                    if (result.status === "naturalFullExecution" || result.status === "researchFullSimulation")
                        simulatedEpisodes.add(coveredEpisode);
                }
                const studyEpisode = opts.settlementStudy && result.status === "researchFullSimulation"
                    ? episodes.observe(3, Date.now(), true, "")?.opportunityId
                    : undefined;
                await evidence("decisionEvidence", () => writer.submit(file + "-" + i + "-decision.json.gz", { ...result, marketId: v.id, market: v.name, coveredEpisode, studyEpisode }, true));
                if (!stillCurrent()) {
                    recentChecks.delete(v.id);
                    state.get(v.id)!.lastMarketCandidate = "stateChangedDuringSizing";
                    if (actor && financialContextEvents.hasSubscribers)
                        financialContextEvents.publish({
                            name: "actorPreparationRevoked", marketId: v.id, slot: exact.slot, generation: lease.generation, status: result.status
                        });
                    if (startingLineage && !waiting.healthLease?.() && !opts.stopSignal?.aborted) {
                        previousPhase = "sizing";
                        continue;
                    }
                    return;
                }
                if (bidStudy && !["needsCurrentUsdcMark", "retryClock", "incompleteClosure"].includes(result.status)) {
                    const assessed = result.output ?? result.researchCandidate;
                    const sizeOK = v.id === 3 ? assessed?.principal === "300000000" : !!assessed && !!opts.marketPrincipals?.[v.id]?.includes(assessed.principal);
                    bidStudy.submit(bidObservation({ episode: start + "/" + episodeId, fingerprint: captureFingerprint(exact.rows, exact.slot, checkedDeployment.seal),
                        deployment: referenceRelease ?? checkedDeployment.seal, market: v.name, slot: exact.slot, observedAtMs: exact.capturedAt,
                        nowMs: Date.now(), qualified: !!referenceRelease && sizeOK }, result, markNow));
                }
                state.get(v.id)!.lastMarketCandidate = result.status;
                if (v.id === 3)
                    recentCandidateStatus = result.status;
                if (result.status === "actorPlanPrepared" && actor && result.output && opts.onCandidate) {
                    const c = result.output, plan = c.actorPlan, installed = plan?.content.witness.installed;
                    const runtime = candidateRuntimeStatus();
                    if (!plan || !installed || !mirrorInput?.graph || runtime.mode !== "resident" || runtime.runtime.id !== installed.runtimeId ||
                        installed.registry !== registry!.digest || installed.sequence !== mirrorInput.sequence || installed.slot !== exact.slot ||
                        installed.programSeal !== checkedDeployment.seal || plan.content.witness.clockBase64 !== exact.rows[clockKey]?.data[0] ||
                        planDigest(plan.content.addresses) !== planDigest(actor.addresses) ||
                        planDigest(plan.content.witness.dependencies) !== planDigest(mirrorInput.dependencyWitness()) ||
                        planDigest(plan.content.witness.revisions) !== planDigest(Array.from(mirrorInput.graph[v.id], r => r === undefined ? null : String(r))) ||
                        planDigest(plan.content.witness.absent) !== planDigest(Object.keys(exact.rows).filter(k => exact.rows[k] === null).sort()) ||
                        plan.content.witness.lineageId !== mirrorInput.lineageId || installed.bankId !== mirrorInput?.bankId || installed.generation !== lease.generation ||
                        installed.contentId !== captureFingerprint(exact.rows, exact.slot, checkedDeployment.seal) ||
                        plan.content.time.captureMs !== exact.capturedAt || plan.content.time.markSlot !== financialPreparation?.planning?.marks.slot ||
                        plan.content.time.markMs !== financialPreparation?.planning?.marks.atMs || plan.content.time.firstFinancialSlot !== financialPreparation?.firstSlot ||
                        plan.content.time.expiresAtMs !== financialPreparation?.expiresAtMs ||
                        plan.content.authority.contextId !== financialPreparation?.id || (c.marketId ?? 3) !== v.id ||
                        !financialPreparation?.planning?.qualified?.includes(c.principal) || !stillCurrent()) {
                        candidateEvent("skip", { reason: "actor-witness-or-financial-qualification-changed" });
                        return;
                    }
                    const episode = episodes.observe(v.id, Date.now(), true, "");
                    if (!episode || callbackEpisodes.has(episode.opportunityId)) {
                        candidateEvent("skip", { reason: "episode-already-handled-or-unavailable" });
                        return;
                    }
                    const receipt = await dispatch(handoff(c));
                    if ((receipt as {
                        status?: string;
                    } | null)?.status !== "deferred")
                        callbackEpisodes.add(episode.opportunityId);
                    return;
                }
                if (result.status === "cashCycleSimulationSettled") {
                    if (result.output && opts.onCandidate) {
                        if (!opts.marketPrincipals?.[v.id]?.includes(result.output.principal) ||
                            result.output.marketId !== v.id || result.output.route !== "reference-markets")
                            throw Error("Market candidate scope mismatch");
                        const fresh = await lease.recheck();
                        if (!fresh || !stillCurrent()) {
                            candidateEvent("skip", { reason: "stale-after-sizing" });
                            return;
                        }
                        const clock = "SysvarC1ock11111111111111111111111111111111";
                        const clk = Buffer.from(fresh.rows[clock]?.data[0] ?? "", "base64");
                        const unchanged = clk.length === 40 && clk.readBigUInt64LE() === BigInt(fresh.slot) &&
                            fresh.slot - exact.slot <= 32 && admissionKeys.every(k => k === clock || sameRow(exact.rows[k], fresh.rows[k]));
                        if (!unchanged) {
                            if (++rechecks > 2) {
                                state.get(v.id)!.lastMarketCandidate = "stateChangedAfterSizing";
                                return;
                            }
                            minSlot = fresh.slot;
                            continue;
                        }
                        if (!sameEligibilityInputs(exact, fresh)) {
                            const [decision] = await elapsed("revalidationWorker", () => candid.run<Decision[]>({ capture: fresh, ids: [v.id], revalidate: true, nativeActorHealth: !!actor,
                                runtimeView: { source: "observer-revalidation", generation: lease.generation, registry: registry?.digest } }, Math.min(deadline, Date.now() + 1500)));
                            if (decision?.band?.h.classification !== "inside-liquidation-band") {
                                candidateEvent("skip", { reason: "revalidation-outside-band", decision });
                                return;
                            }
                        }
                        if (!stillCurrent() || !markNow ||
                            Math.abs(markNow.slot - fresh.slot) > 48 || fresh.capturedAt - markNow.atMs > 60000) {
                            candidateEvent("skip", { reason: "stale-state-or-mark" });
                            return;
                        }
                        const current = { ...result.output, observedAtMs: fresh.capturedAt, sourceSlot: fresh.slot };
                        const episode = episodes.observe(v.id, Date.now(), true, "");
                        if (episode && !callbackEpisodes.has(episode.opportunityId)) {
                            const traced = handoff(current, fresh);
                            const receipt = await dispatch(traced);
                            await writer.submit(file + "-execution.json.gz", { candidate: traced, sizedAtSlot: exact.slot, receipt: receipt ?? null }, true);
                            if ((receipt as {
                                status?: string;
                            } | null)?.status === "deferred")
                                return;
                            callbackEpisodes.add(episode.opportunityId);
                            completion++;
                        }
                    }
                    settledMarketEpisodes.add(episodeId);
                    state.get(v.id)!.simulatedSettlements++;
                    full++;
                    return;
                }
                if (result.status === "researchFullSimulation") {
                    full++;
                    return;
                }
                if (result.status === "incompleteClosure") {
                    const missing = (result.needed ?? []).filter(k => !binaryKeys.has(k) && !keys.has(k));
                    if (!missing.length)
                        throw Error("Candidate dependencies unresolved");
                    for (const key of missing)
                        requiredKeys.add(key);
                    keys = new Set(candidateAccounts(exact.rows));
                    continue;
                }
                if (result.status === "needsCurrentUsdcMark") {
                    episodes.observe(v.id, Date.now(), true, "");
                    valuation.reads++;
                    const observed = await elapsed("valuation", () => mark(exact.slot, v, mirrorInput?.graph ? mirrorInput.generation : undefined, elapsed, { traceId, episodeId, attempt: i, reason: "worker-needs-current-mark" }));
                    markNow = observed.value;
                    markEntry = observed.entry;
                    continue;
                }
                if (result.status === "naturalFullExecution" && result.output) {
                    if (opts.onCandidate &&
                        Date.now() - result.output.observedAtMs > 1500) {
                        if (++rechecks > 2) {
                            recentCandidateStatus = "staleAfterSizing";
                            return;
                        }
                        maximumFromPriorQualification = result.output.principal;
                        continue;
                    }
                    full++;
                    const episode = episodes.observe(3, Date.now(), true, "");
                    if (opts.onCandidate &&
                        episode &&
                        !callbackEpisodes.has(episode.opportunityId)) {
                        const traced = handoff(result.output);
                        const response = await dispatch(traced);
                        await writer.submit(file + "-execution.json.gz", { candidate: traced, receipt: response ?? null }, true);
                        if ((response as {
                            status?: string;
                        } | null)?.status !== "deferred") {
                            callbackEpisodes.add(episode.opportunityId);
                            settledMarketEpisodes.add(episodeId);
                            completion++;
                        }
                    }
                }
                return;
            }
            finally {
                for (const save of deferredEvidence)
                    await save();
            }
        }
        throw Error("Bounded candidate closure not reached");
    }
    let activeMarket: number | undefined, activePhase: "candidate" | "worker-refill" = "candidate";
    const reportedWaits = new Map<number, string>();
    function queueWait(id: number, value: WaitingCandidate, reason: string) {
        const marker = [value.traceId, reason, activeMarket, activePhase].join("/");
        if (reportedWaits.get(id) !== marker) {
            reportedWaits.set(id, marker);
            remember({ kind: "candidate-queue", stage: "positive-wait", market: id, traceId: value.traceId, reason,
                activeMarket, activePhase, healthSlot: value.band.slot, draftSlot: drafts.get(id)?.slot, at: Date.now(), monoNs: String(process.hrtime.bigint()) });
        }
        return true;
    }
    let dispatchQueued = false;
    function requestCandidateDispatch() {
        if (dispatchQueued || candidateTask || !pendingCandidates.size || stopScreen)
            return;
        dispatchQueued = true;
        queueMicrotask(() => { dispatchQueued = false; scheduleCandidate(); });
    }
    function scheduleCandidate() {
        if (candidateTask || !pendingCandidates.size || stopScreen || b.stopReason || interrupted || opts.stopSignal?.aborted || Date.now() >= deadline)
            return;
        const preferred = (id: number, value: WaitingCandidate) => {
            const draft = drafts.get(id);
            return !!(native && draft?.sizing && !lowPriorityDebt(id, BigInt(draft.sizing.terms.debt)) && value.sourceView && draft.generation === value.sourceView.generation &&
                ((draft.slot >= value.band.slot && draft.slot - value.band.slot <= 32) ||
                    canPrioritizeDraft(draft, value.band.slot, value.sourceView.generation, value.sourceView.bank)));
        };
        const blocked = (id: number, value: WaitingCandidate) => {
            if (state.get(id)!.until > Date.now() && !q.pending.has(id) && covers(id))
                return false;
            if (!preferred(id, value))
                return true;
            if (!value.healthLease || !value.renewalLineage ||
                value.bankDeadlineMs <= Date.now() || state.get(id)!.observedInsideEpisodes !== value.episode)
                return queueWait(id, value, "episode-or-lease-expired");
            const current = mirror!.acquire(marketHealthKeys.get(id)!, Math.max(value.band.slot, drafts.get(id)!.slot), Math.min(freshMs, 1500), { market: id, stage: 1 });
            if (current.status !== "Ready")
                return queueWait(id, value, current.status);
            if (!current.lease.graph || current.lease.generation !== value.sourceView!.generation ||
                current.lease.renewalLineageId !== value.renewalLineage)
                return queueWait(id, value, "source-lineage-changed");
            if (value.healthLease())
                return current.lease.bankId !== value.sourceView!.bank || current.lease.snapshot.slot !== value.band.slot;
            return current.lease.snapshot.slot <= value.band.slot;
        };
        const rankings: {
            market: number;
            slot: number;
            basis: string;
            netMicroUsd: string | null;
        }[] = [];
        const rank = (id: number, value: WaitingCandidate) => {
            const draft = drafts.get(id), cached = priorityPrices.get(id);
            if (!draft || !priorityPolicy)
                return;
            const market = monitoredMarket(id);
            const prices = cached?.generation === draft.generation && draft.slot === value.band.slot &&
                draft.bankId === value.sourceView?.bank ? marketPrice(cached.batch, market, mints, draft.slot, Date.now(), true) : undefined;
            const score = draftNetMicroUsd(draft, prices, market, priorityPolicy);
            rankings.push({ market: id, slot: draft.slot, basis: score === undefined ? "unpriced" : draft.quote ? "quoted" : "estimated",
                netMicroUsd: score?.toString() ?? null });
            return score;
        };
        const contested = !!priorityPolicy && pendingCandidates.size > 1;
        const next = pendingCandidates.take((id, value) => state.get(id)!.until > Date.now() ||
            (native && value.bankDeadlineMs > Date.now() && state.get(id)!.observedInsideEpisodes === value.episode), blocked, preferred, contested ? rank : undefined);
        if (!next)
            return;
        const { id, value } = next, at = performance.now();
        if (contested)
            remember({ kind: "candidate-queue", stage: "burst-selection", market: id, traceId: value.traceId,
                healthSlot: value.band.slot, priority: rankings.length ? "ready-net-usd" : "fifo", rankings, monoNs: String(process.hrtime.bigint()) });
        activeMarket = id;
        activePhase = "candidate";
        reportedWaits.delete(id);
        candidateTask = candidate(markets.find(v => v.id === id)!, value).finally(async () => {
            activePhase = "worker-refill";
            if (!interrupted && !opts.stopSignal?.aborted && Date.now() < deadline)
                await candid.refill(Math.min(deadline, Date.now() + 8000));
        }).catch(e => {
            state.get(id)!.lastMarketCandidate = "candidateUnavailable";
            if (e instanceof MissingCandidateMark)
                recentChecks.delete(id);
            if (e instanceof Error && ["Graph input projection unavailable", "Graph input source unavailable",
                "Graph input source has unapplied updates", "Failed Helius getLatestBlockhash (-32016)",
                "Failed Helius isBlockhashValid (-32016)", "Failed Helius getAccountInfo (-32016)",
                "Failed Helius getMultipleAccounts (-32016)", "Failed Helius getBlock (-32004)"].includes(e.message))
                recentChecks.delete(id);
            remember({ kind: "candidate-error", market: id, at: Date.now(), monoNs: String(process.hrtime.bigint()),
                traceId: value.traceId, sourceView: value.sourceView, reason: clean(e), healthSlot: value.band.slot });
            if (id === 3)
                recentCandidateStatus = "candidateUnavailable";
            validationGaps.push({ at: Date.now(), error: clean(e) });
            if (validationGaps.length > 24)
                validationGaps.shift();
            if (/retention limit|storage budget/.test(String(e))) {
                stop = clean(e);
                interrupted = true;
            }
            if (/deadline|timeout/i.test(String(e)))
                timeout++;
        }).finally(() => {
            provider.releaseWatch();
            recordMarketUpdate = undefined;
            time.candidateTotal.add(performance.now() - at);
            candidateTask = undefined;
            activeMarket = undefined;
            requestCandidateDispatch();
            wake();
        });
    }
    function enrichOne() {
        if (enrichment || candidateTask || pendingCandidates.size || !signals.size || interrupted)
            return;
        const [id, context] = signals.entries().next().value!;
        signals.delete(id);
        if (seenComp.has(id))
            return;
        seenComp.add(id);
        const sig = context.signal;
        enrichment = competitorReceipt(b, sig).then(receipt => {
            const verified = receipt?.verified === true;
            if (receiptsSample.length < 128)
                receiptsSample.push({ context, receipt });
            else
                omittedReceipts++;
            if (verified) {
                state.get(sig.vault)!.competitors++;
                if (competitorEvidence.length < 64)
                    competitorEvidence.push(context);
                else
                    omittedVerified++;
            }
            remember({ ...sig, verified, observed: "competitor receipt", missingCausalPrestate: true });
        }).catch(() => { enrichmentFailures++; }).finally(() => { enrichment = undefined; wake(); });
    }
    try {
        if (!native && (await b.rpc("getGenesisHash", [])) !==
            "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
            throw Error("Wrong cluster");
        [deploy] = await Promise.all([
            native ? { slot: 0, checkedAt: 0, seal: registry!.seal } : checkDeployments(b, 0),
            health.run({ warm: "health", actorWarm: !!actor }, Math.min(deadline, Date.now() + 8000)),
            candid.warm(Math.min(deadline, Date.now() + 20000)),
            priceWorker?.run({ warm: "candidate", actorWarm: true }, Math.min(deadline, Date.now() + 20000))
                .then(() => priceWorker.run({ warm: "health", actorWarm: true }, Math.min(deadline, Date.now() + 20000)))
                .catch(e => remember({ kind: "early-construction-warm-unavailable", reason: clean(e) })),
            draftWorker?.run({ warm: "candidate", actorWarm: true }, Math.min(deadline, Date.now() + 20000))
                .catch(e => remember({ kind: "early-construction-warm-unavailable", reason: clean(e) })),
        ]);
        for (const market of markets) {
            if (market.id === 3 || !opts.onCandidate || opts.marketPrincipals?.[market.id])
                seeds.set(market.id, market.id === 3 ? candidateKeys() : initialMarketKeys(market));
        }
        if (native && mirror && opts.startConfirmedInputs)
            confirmedInputs = await opts.startConfirmedInputs(b, () => mirror.graphGeneration);
        if (!native) {
            subscriptions();
            ws.start();
        }
        if (native && actor && opts.mirrorSocket && markets.length === 28) {
            closeCompetition = nativeCompetition.start(opts.mirrorSocket, start, actor.owner, new Set(state.keys()), fill => {
                state.get(fill.vault)!.competitors++;
                if (nativeEvidence.length < 128)
                    nativeEvidence.push(fill);
                else
                    omittedReceipts++;
                remember({ kind: "competitor-fill", ...fill, commitment: "processed" });
            });
        }
        if (mirror && opts.mirrorSocket) {
            const plan = JSON.parse(readFileSync(new URL(native ? "../config/network-prepared-markets.json" : "../config/network-static-markets.json", import.meta.url), "utf8"));
            const profiles = plan.markets as {
                id: number;
                keys: string[];
            }[];
            for (const profile of profiles)
                draftKeys.set(profile.id, profile.keys);
            expandedNativeKeys = !!native && plan.schema === 3;
            if (native && actor && plan.schema === 3) {
                const original = new Set<number>(plan.trainingBaseline.marketIds);
                for (const profile of profiles)
                    if (!original.has(profile.id) && seeds.has(profile.id))
                        seeds.set(profile.id, profile.keys);
            }
            if (native && seeds.has(3)) {
                const eurc = profiles.find(p => p.id === 3);
                if (!eurc)
                    throw Error("Missing EURC graph subscription");
                seeds.set(3, [...new Set([...seeds.get(3)!, ...eurc.keys])]);
            }
            lead?.start(opts.mirrorSocket + ".lead", new Set(screenKeys), () => {
                const view = lead.take(screenKeys, 0, Math.min(freshMs, 500));
                if (!view || view.generation !== mirror.graphGeneration)
                    return;
                remember({ kind: "oracle-preview", stage: "received", slot: view.snapshot.slot, monoNs: String(process.hrtime.bigint()) });
                startScreen({ capture: view.snapshot, bank: view.bankId, generation: view.generation, lead: true });
            });
            early?.start(opts.mirrorSocket + ".screen", new Set(screenKeys), () => {
                const view = early.take(screenKeys, 0, freshMs);
                if (view)
                    startScreen({ capture: view.snapshot, bank: view.bankId, generation: view.generation });
            });
            mirror.start(opts.mirrorSocket, new Set(profiles.flatMap(p => p.keys)), (changed, age, nodes, source) => {
                releaseCandidates();
                if (nodes) {
                    for (const [market, stages] of nodes) {
                        if (!marketHealthKeys.has(market))
                            continue;
                        const cause = graphPreservesEligibility(stages) ? "pool" : "completed mirror bank";
                        const cached = qualifiedHealth.get(market), status = state.get(market)!;
                        if (cause === "pool" && cached?.healthLease?.() && status.lastCovered &&
                            status.until > Date.now() && !q.pending.has(market)) {
                            const profile = markets.find(v => v.id === market)!;
                            const fresh = mirror!.take(healthPoolKeys([profile], marketHealthKeys.get(market)!), cached.band.slot, freshMs);
                            if (fresh?.graph) {
                                pendingCandidates.offer(market, { ...cached, traceId: randomUUID(), enqueuedMonoNs: String(process.hrtime.bigint()),
                                    sourceView: fresh.sourceView, healthRows: fresh.snapshot.rows,
                                    economicRevision: graphPlanningRevision(fresh.generation, fresh.graph[market]), ingressMonoMs: performance.now() - age,
                                    spansMs: { healthQueue: 0, healthCapture: 0, healthWorker: 0 } });
                                requestCandidateDispatch();
                                reusedHealthDecisions++;
                                wake();
                                continue;
                            }
                        }
                        q.push(market, cause, undefined, Date.now() - age, performance.now() - age, source);
                    }
                    return;
                }
                for (const p of profiles)
                    if (p.keys.some(k => !k.startsWith("Sysvar") && changed.has(k)))
                        q.push(p.id, "completed mirror bank", undefined, Date.now() - age, performance.now() - age, source);
            }, releaseCandidates);
        }
        while (!interrupted && !opts.stopSignal?.aborted) {
            b.check();
            scheduleCandidate();
            enrichOne();
            const now = Date.now();
            if (now >= nextRefresh) {
                for (const v of markets)
                    q.push(v.id, "scheduled reconciliation", undefined, now, performance.now());
                nextRefresh = now + reconcile;
            }
            if (native) {
                const view = mirror!.take([clockKey], 0, freshMs);
                if (!view) {
                    await q.waitForNotification(Math.min(50, Math.max(1, deadline - now)));
                    continue;
                }
                deploy = { slot: view.snapshot.slot, seal: registry!.seal, checkedAt: view.snapshot.capturedAt };
            }
            else if (now - deploy.checkedAt >= 60000)
                deploy = await refreshDeployments(deploy.slot);
            const active = new Set<number>();
            const triggerInfo = new Map<number, import("./changes.ts").Trigger & {
                depthAfterPop: number;
            }>();
            const firstIngress = new Map<number, number>();
            let slot = deploy.slot, oldest = now, upgrade = false;
            for (let t = q.take(); t; t = q.take()) {
                triggerInfo.set(t.vault, { ...t, depthAfterPop: q.pending.size });
                if (t.causes.includes("deployment"))
                    upgrade = true;
                const x = state.get(t.vault)!;
                if (x.last === "belowThreshold" &&
                    t.causes.every((c) => c === "pool") &&
                    (!native || x.lastCovered) &&
                    now < x.until) {
                    remember({ kind: "health-reused", market: t.vault, trigger: t, slot: x.lastDecisionSlot,
                        at: now, reason: "covered-below-threshold-pool-only", until: x.until });
                    continue;
                }
                if (t.causes.some((c) => c !== "scheduled reconciliation"))
                    revoke(t.vault, t.firstAt, triggerGap(t.causes));
                oldest = Math.min(oldest, t.firstAt);
                active.add(t.vault);
                firstIngress.set(t.vault, t.firstMonoMs ?? performance.now());
                slot = Math.max(slot, t.slot ?? 0);
            }
            if (upgrade && !native) {
                for (const v of markets)
                    revoke(v.id, oldest, "deploymentCheck");
                deploy = await refreshDeployments(slot);
            }
            if (!active.size) {
                prepareWhileIdle();
                await q.wait(Math.min(nextRefresh, deadline) - now);
                continue;
            }
            if (pauseUntil > now) {
                await sleep(Math.min(deadline - now, pauseUntil - now));
                for (const id of active)
                    q.push(id, "recover after backoff");
                continue;
            }
            if (lead && !serveBacklog && active.size > 2 && (active.has(1) || active.has(3))) {
                for (const id of active)
                    if (id !== 1 && id !== 3) {
                        const { depthAfterPop, ...trigger } = triggerInfo.get(id)!;
                        q.pending.set(id, trigger);
                        triggerInfo.delete(id);
                        active.delete(id);
                    }
                serveBacklog = true;
                slot = Math.max(deploy.slot, ...[...active].map(id => triggerInfo.get(id)!.slot ?? 0));
                oldest = Math.min(...[...active].map(id => triggerInfo.get(id)!.firstAt));
            }
            else
                serveBacklog = false;
            const started = Date.now();
            const startedMono = performance.now();
            const streamGeneration = ws.writes.generation;
            const initiallyCovered = new Set([...active].filter(id => covers(id)));
            time.queue.add(started - oldest);
            let captured = 0;
            try {
                let picks = markets.filter((v) => active.has(v.id));
                let healthKeys = healthPoolKeys(picks, picks.flatMap(marketKeys));
                let local = mirror?.take(healthKeys, slot, freshMs);
                if (native && mirror && !local) {
                    const source = mirror, availableSlot = deploy.slot;
                    picks = picks.filter(v => {
                        const trigger = triggerInfo.get(v.id)!;
                        const min = Math.max(availableSlot, trigger.slot ?? 0);
                        const gate = source.acquire(marketKeys(v), min, freshMs, { market: v.id, stage: 1 });
                        if (gate.status === "Ready") {
                            sourceWaits.delete(v.id);
                            return true;
                        }
                        active.delete(v.id);
                        initiallyCovered.delete(v.id);
                        triggerInfo.delete(v.id);
                        const { depthAfterPop, ...original } = trigger;
                        q.pending.set(v.id, original);
                        if (!sourceWaits.has(v.id)) {
                            sourceWaits.add(v.id);
                            remember({ kind: "health-source-wait", market: v.id, reason: gate.status, slot: min, at: Date.now(),
                                pendingKeys: "keys" in gate ? gate.keys : undefined });
                        }
                        return false;
                    });
                    if (!picks.length) {
                        await q.waitForNotification(Math.min(50, Math.max(1, deadline - Date.now())));
                        continue;
                    }
                    slot = Math.max(deploy.slot, ...picks.map(v => triggerInfo.get(v.id)!.slot ?? 0));
                    healthKeys = [...new Set(picks.flatMap(marketKeys))];
                    local = source.take(healthKeys, slot, freshMs);
                }
                if (native && !local)
                    throw Error("Native primary state needs complete health accounts");
                const healthLeases = new Map<number, NonNullable<ReturnType<MirrorIngress["take"]>>>();
                if (native && local) {
                    for (const market of picks) {
                        sourceWaits.delete(market.id);
                        const admission = mirror!.acquire(marketKeys(market), slot, freshMs, { market: market.id, stage: 1 });
                        if (admission.status === "Ready")
                            healthLeases.set(market.id, admission.lease);
                    }
                }
                const { snapshot: s, retried } = local ? { snapshot: local.snapshot, retried: false } : await coherentHealthCapture(slot, min => capture(b, healthKeys, min), () => clockMismatches++, () => !b.stopReason && !interrupted && !opts.stopSignal?.aborted && Date.now() < deadline);
                if (native || !local)
                    latestConfirmedHealthSlot = Math.max(latestConfirmedHealthSlot, s.slot);
                if (retried)
                    recoveredClockBatches++;
                captured = Date.now();
                const capturedMono = performance.now();
                if (retainedHealth.length < matchedLimit && !retainedHealth.some(c => c.snapshot.slot === s.slot)) {
                    const size = Object.values(s.rows).reduce((bytes, row) => bytes + 256 + (row?.data[0].length ?? 0), 0);
                    if (retainedHealthBytes + size < Math.min(8 * 1024 * 1024, disk * 0.12)) {
                        retainedHealth.push({ snapshot: s, ids: picks.map(m => m.id), deploymentSeal: deploy.seal,
                            earliestTriggerAt: oldest, capturedMonoMs: capturedMono, queueMs: startedMono - Math.min(...firstIngress.values()),
                            captureMs: capturedMono - startedMono });
                        retainedHealthBytes += size;
                    }
                }
                time.capture.add(captured - started);
                const decisionStartNs = String(process.hrtime.bigint());
                const ready = finishedScreen;
                const reusable = ready && local && ready.generation === local.generation && ready.bank === local.bankId &&
                    ready.capture.slot === s.slot && picks.every(m => marketKeys(m).every(k => Object.hasOwn(s.rows, k) && sameRow(ready.capture.rows[k], s.rows[k]))) &&
                    ready.results.every(r => r.band);
                const reused = new Map<number, Decision>();
                if (lead && local?.graph && !reusable) {
                    for (const v of picks) {
                        const cached = recentBands.get(v.id), lease = healthLeases.get(v.id);
                        if (!cached || !lease || !lease.valid() || cached.lineage !== lease.lineageId ||
                            cached.generation !== lease.generation)
                            continue;
                        const band = renewClockBand(v, cached.band, cached.rows, s);
                        if (!band)
                            continue;
                        reused.set(v.id, { id: v.id, band });
                        if (band.h.classification === "inside-liquidation-band")
                            remember({ kind: "clock-health", stage: "revalidated", market: v.id, from: cached.band.slot,
                                slot: s.slot, monoNs: String(process.hrtime.bigint()) });
                    }
                }
                const needed = picks.map(v => v.id).filter(id => !reused.has(id));
                const results = reusable ? ready.results.filter(r => active.has(r.id)) : [
                    ...reused.values(), ...(needed.length ? await health.run<Decision[]>({ capture: s, ids: needed, nativeActorHealth: !!actor }, Math.min(deadline, Date.now() + 3000)) : [])
                ];
                const decisionEndNs = String(process.hrtime.bigint());
                const done = Date.now();
                const doneMono = performance.now();
                const retained = matchedLimit ? retainedHealth.find(c => c.snapshot === s) : undefined;
                if (retained)
                    retained.decisions = results.map(r => ({ id: r.id, health: r.band ?
                            { h: r.band.h, feeds: r.band.feeds, bankClockUnix: r.band.bankClockUnix } : { error: r.error } }));
                time.local.add(done - captured);
                time.totalIncludingDeadline.add(done - oldest);
                checks++;
                const row = {
                    earlyHealthReused: !!reusable, calculationVersion: referenceRelease, decisionStartNs, decisionEndNs, triggers: Object.fromEntries(triggerInfo),
                    adjudication: {} as Record<number, object>,
                    slot: s.slot,
                    source: local ? { commitment: "processed-complete", generation: local.generation, bank: local.bankId, sequence: local.sequence }
                        : { commitment: "confirmed", source: "rpc" },
                    started,
                    earliestTriggerAt: oldest,
                    queueMs: started - oldest,
                    captureMs: captured - started,
                    localMs: done - captured,
                    triggerToDecisionMs: done - oldest,
                    results,
                };
                remember(row);
                for (const r of results) {
                    const observed = healthLeases.get(r.id);
                    if (lead && observed?.graph) {
                        if (!r.band)
                            recentBands.delete(r.id);
                        else if (!reused.has(r.id))
                            recentBands.set(r.id, { band: r.band, rows: s.rows,
                                lineage: observed.lineageId, generation: observed.generation });
                    }
                    qualifiedHealth.delete(r.id);
                    const x = state.get(r.id)!;
                    const pending = q.pending.get(r.id), invalidates = pending &&
                        !(r.band?.h.classification === "below-or-at-threshold" &&
                            pending.causes.every((c) => c === "pool"));
                    revoke(r.id, invalidates ? Math.min(done, pending.firstAt) : done, invalidates ? triggerGap(pending.causes) : "subscriptionGap");
                    if (!r.band) {
                        row.adjudication[r.id] = { decision: "unknown", reason: r.error ?? "unavailable" };
                        x.coverage.invalidate(done, validationGap(r.error ?? "", false));
                        x.errors++;
                        x.lastCovered = false;
                        x.last = r.error ?? "Unavailable";
                        continue;
                    }
                    x.checks++;
                    x.lastCheckedAt = done;
                    x.lastDecisionSlot = s.slot;
                    x.lastCovered = !invalidates && initiallyCovered.has(r.id) && (native ? !!healthLeases.get(r.id)?.valid() : streamGeneration === ws.writes.generation && ws.covers(r.id));
                    row.adjudication[r.id] = { decision: !x.lastCovered ? "unknown" : r.band.h.classification,
                        reason: invalidates ? "superseded" : !initiallyCovered.has(r.id) ? "coverage-gap" : !x.lastCovered ? "lease-invalid" : "health-calculated",
                        graphRevision: local?.graph ? graphPlanningRevision(local.generation, local.graph[r.id]) : null,
                        pendingCauses: pending?.causes ?? [] };
                    if (lead && observed && !x.lastCovered && !invalidates && initiallyCovered.has(r.id) &&
                        r.band.h.classification === "inside-liquidation-band") {
                        const newest = mirror!.acquire(marketHealthKeys.get(r.id)!, s.slot, freshMs, { market: r.id, stage: 1 });
                        const keys = newest.status === "PendingRelevantWrites" ? newest.keys : [];
                        const clockOnly = keys.length === 1 && keys[0] === clockKey;
                        remember({ kind: "clock-health", stage: "interrupted", market: r.id, slot: s.slot, reason: newest.status,
                            keys, clockOnly, monoNs: String(process.hrtime.bigint()) });
                        if (clockOnly || (newest.status === "Ready" && newest.lease.snapshot.slot > s.slot))
                            q.push(r.id, "refresh interrupted health", s.slot);
                    }
                    if (native && r.band.h.classification === "inside-liquidation-band")
                        remember({ kind: "health-admission", market: r.id, slot: s.slot, bank: local?.bankId, monoNs: decisionEndNs,
                            decisionStartNs, ...row.adjudication[r.id] as object, topTick: r.band.h.topTick, liquidationTick: r.band.h.liquidationTick });
                    recordMarketUpdate?.(r.id, { slot: s.slot, bank: local?.bankId, covered: x.lastCovered,
                        decision: r.band.h.classification, wouldStop: r.band.h.classification !== "inside-liquidation-band",
                        oracleRate: r.band.h.rate, topTick: r.band.h.topTick, liquidationTick: r.band.h.liquidationTick });
                    x.minTicks = Math.min(x.minTicks, r.band.h.distanceToThresholdTicks);
                    x.maxTicks = Math.max(x.maxTicks, r.band.h.distanceToThresholdTicks);
                    x.last =
                        r.band.h.classification === "below-or-at-threshold"
                            ? "belowThreshold"
                            : r.band.h.classification;
                    if (bidStudy && (x.last !== "inside-liquidation-band" || !x.lastCovered)) {
                        const status = x.lastCovered ? x.last : "uncertifiedHealth";
                        bidStudy.submit(bidObservation({ episode: start + "/health/" + r.id + "/" + s.slot,
                            fingerprint: [r.id, s.slot, status].join("/"), deployment: referenceRelease ?? deploy?.seal ?? "unknown",
                            market: markets.find(m => m.id === r.id)!.name, slot: s.slot, observedAtMs: s.capturedAt, nowMs: done, qualified: false }, { status }));
                    }
                    if (!invalidates && x.lastCovered) {
                        x.validSince = done;
                        x.until = Math.max(done, s.capturedAt + freshMs);
                        x.coverage.certify(done, x.until);
                        if (x.until > done) {
                            const inside = x.last === "inside-liquidation-band";
                            if (inside && !x.lastValidInside)
                                x.observedInsideEpisodes++;
                            x.lastValidInside = inside;
                            if (local?.graph && !candidateTask && !pendingCandidates.size)
                                warmDebtRows(r.id, r.band.h.topTick, local.generation, s.slot, s.rows);
                        }
                    }
                    lastBands[r.id] = {
                        ...r.band,
                        deliveryLagMs: s.capturedAt - r.band.bankClockUnix * 1000,
                    };
                    for (const f of r.band.feeds) {
                        if (f.publishedSlot === null || f.publishedUnixSeconds === null)
                            continue;
                        const old = feedCadence.get(f.address);
                        if (!old)
                            feedCadence.set(f.address, {
                                lastSlot: f.publishedSlot,
                                latestUnix: f.publishedUnixSeconds,
                                changes: 0,
                                cadence: new Bucket(),
                            });
                        else if (BigInt(f.publishedSlot) > BigInt(old.lastSlot)) {
                            old.changes++;
                            old.cadence.add(Math.max(0, (f.publishedUnixSeconds - old.latestUnix) * 1000));
                            old.lastSlot = f.publishedSlot;
                            old.latestUnix = f.publishedUnixSeconds;
                        }
                    }
                    if (x.last !== "inside-liquidation-band") {
                        episodes.observe(r.id, done, false, x.last);
                        if (!native || x.lastCovered)
                            pendingCandidates.invalidate(r.id);
                    }
                    if (x.last === "inside-liquidation-band") {
                        x.inside++;
                        if ((r.id === 3 || !opts.onCandidate || opts.marketPrincipals?.[r.id]) && x.until > done) {
                            const lease = healthLeases.get(r.id);
                            const waiting = { traceId: randomUUID(), enqueuedMonoNs: String(process.hrtime.bigint()), sourceView: local?.sourceView,
                                bankDeadlineMs: x.until, healthLease: lease?.valid, lineage: lease?.lineageId, renewalLineage: lease?.renewalLineageId,
                                economicRevision: native && local?.graph ? graphPlanningRevision(local.generation, local.graph[r.id]) : undefined,
                                band: r.band, healthRows: s.rows, episode: x.observedInsideEpisodes, ingressMonoMs: firstIngress.get(r.id)!,
                                spansMs: { healthQueue: startedMono - firstIngress.get(r.id)!, healthCapture: capturedMono - startedMono,
                                    healthWorker: doneMono - capturedMono } };
                            if (waiting.economicRevision && x.lastCovered)
                                qualifiedHealth.set(r.id, waiting);
                            const newer = pendingCandidates.peek(r.id);
                            if (!newer || newer.band.slot < s.slot || (newer.band.slot === s.slot && !newer.healthLease?.()))
                                pendingCandidates.offer(r.id, waiting);
                        }
                    }
                }
                scheduleCandidate();
                if (done - lastAll > 30000) {
                    const accepted = await writer.submit("ordinary-" + (ring++ % 4) + ".json.gz", row, false);
                    if (!accepted)
                        dropped++;
                    lastAll = done;
                }
                failures = 0;
            }
            catch (e) {
                const end = Date.now();
                time.totalIncludingDeadline.add(end - oldest);
                if (/deadline|timeout|timed out/i.test(String(e))) {
                    timeout++;
                    time.workerDeadline.add(end - started);
                }
                for (const id of active) {
                    revoke(id, oldest, validationGap(clean(e), !captured));
                    state.get(id)!.errors++;
                }
                const error = clean(e);
                remember({
                    at: end,
                    kind: "health-abstention", decision: "unknown", triggers: Object.fromEntries(triggerInfo),
                    ids: [...active],
                    error,
                    elapsedMs: end - oldest,
                    captureMs: captured ? captured - started : null,
                });
                validationGaps.push({ at: end, error });
                if (validationGaps.length > 24)
                    validationGaps.shift();
                failures++;
                totalFailures++;
                pauseUntil = end + Math.min(30000, 500 * 2 ** Math.min(failures, 6));
                if (b.stopReason)
                    throw e;
            }
            cpuPeak = Math.max(cpuPeak, process.memoryUsage().rss);
            if (now - lastWrite >= 10000) {
                writeRecentDecisions();
                write("checkpoint.json", snapshot(Date.now()));
                if (!failures && covers(3) && state.get(3)!.until >= Date.now())
                    publishHostHeartbeat(recentCandidateStatus === "naturalFullExecution"
                        ? "observing"
                        : "waiting");
                lastWrite = now;
            }
        }
        stop ||= "operator stop";
    }
    catch (e) {
        stop = b.stopReason ?? clean(e);
    }
    finally {
        publishHostHeartbeat("stopping");
        provider.close();
        ws.close();
        stopScreen = true;
        nextScreen = undefined;
        early?.close();
        lead?.close();
        leads.clear();
        await priceWorker?.close();
        await previews.close();
        await earlyWorker?.close();
        await screening;
        await earlyRead;
        await draftWorker?.close();
        await draftWork;
        mirror?.close();
        await candidateTask;
        await confirmedInputs?.close();
        await enrichment;
        await closeCompetition?.();
        await recoveryPrices.drain();
        await preparedMarks.drain();
        await bidStudy?.drain();
        if (bidStudy)
            write("bid-observation.json", bidStudy.stats());
        await Promise.all([health.close(), candid.close()]);
        if (matchedLimit)
            for (const [i, c] of retainedHealth.entries())
                await writer.submit("matched-health-" + String(i + 1) + ".json.gz", { version: 1, ...c }, true);
        await writer.drain();
        process.off("SIGTERM", interrupt);
        process.off("SIGINT", interrupt);
        opts.stopSignal?.removeEventListener("abort", wake);
    }
    const end = Date.now();
    for (const v of markets)
        revoke(v.id, end, "validationUnavailable");
    writeRecentDecisions();
    const report = snapshot(end);
    write("summary.json", report);
    return { out, report };
}
if (import.meta.main) {
    const args = process.argv.slice(2);
    const val = (k: string) => {
        const i = args.indexOf(k);
        if (i < 0)
            return undefined;
        if (!args[i + 1])
            throw Error("Missing " + k);
        return args[i + 1];
    };
    const n = (k: string) => (val(k) === undefined ? undefined : Number(val(k)));
    const { out, report } = await observePilot({
        out: val("--out"),
        seconds: n("--seconds"),
        absoluteDeadline: n("--deadline-ms"),
        captureWindowMs: n("--capture-window-ms"),
        credits: n("--credits"),
        trafficBytes: n("--traffic-bytes"),
        diskBytes: n("--disk-bytes"),
        maxCandidates: n("--max-candidates"),
        matchedHealthCaptures: n("--matched-health-captures"),
        preparePrices: args.includes("--prepare-prices"),
        mirrorSocket: val("--mirror-socket"),
        primaryNativeState: args.includes("--native-primary"),
        reconcileMs: n("--reconcile-ms"),
        settlementStudy: args.includes("--settlement-study"),
    });
    console.log(encode({
        out,
        status: report.status,
        stop: report.stopReason,
        counts: report.counts,
    }));
    if (!report.counts.assessments)
        process.exitCode = 2;
}
