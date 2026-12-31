import { reviewedTip } from "./tip-recipients.ts";
import { qualifiedRpcBid } from "./bid-policy.ts";
import { SubmissionExperiment, submissionLimit } from "./submission-experiment.ts";
import { recordExperimentSubmission } from "./execution-latency.ts";
import { FinancialPreparationCache, FinancialPreparationUnavailable, FinancialReadWindow, prepareAtConfirmedSlot, type FinancialScope, type FinancialPreparation, type FinancialPreparationRequest } from "./financial-preparation.ts";
import { isPublishedFixtureIdentity } from "./live-valuation.ts";
import { actorFunds, verifyActorResiduals } from "./actor-economics.ts";
import { inspectActorAuthorization, verifyActorEffects } from "./actor-authorization.ts";
import { dlmmPin, manifestPin, alternativeProgram, liveMeteoraEnabled } from "./live-meteora.ts";
import { swapVenues } from "./swap-venue-log.ts";
import { ORCA } from "./repayment-venues.ts";
import { actorPlanEvent, verifyActorHandoff } from "./actor-market-plan.ts";
import { planDigest } from "./prepared-opportunity.ts";
import { executionMilestone, observedActorPlan, observedDiscoveryTerms, observedFinancialPreparation, observedFinancialGeneration, withRequestPurpose, observedPlannerCapture, recordDependency, recordDispatchBoundary, requireObservedState, startExecutionSpan, traceExecution, financialInputPublisher, withoutFinancialInputPublisher, FinancialGraphChanged, type FinancialGraphInput, type ObserverTrace } from "./execution-latency.ts";
import { cleanupMinimum } from "./cleanup-floor.ts";
import { verifyEurcSimulationTrace } from "./live-flows.ts";
import * as kit from "@solana/kit";
import { Connection, PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync } from "node:fs";
import { LifecycleCore, sha256, type LifecycleTransport, type Candidate, type SenderRaceSigner, type Review, } from "./lifecycle.ts";
import { Ledger, pilot } from "./ledger.ts";
import { SenderRaceJournal, selectedRoutes, type RaceWire } from "./sender-race.ts";
import type { SenderRoute } from "./sender-race.ts";
import { senderTipExposure, senderVariantTip } from "./sender-race-wire.ts";
import { loadIrisEndpoint, raceTransport } from "./sender-race-transport.ts";
import { senderNonceAddress, senderNonceValue } from "./sender-race-nonce.ts";
import { raceEffectDigest } from "./sender-race-effects.ts";
import { absoluteFee, LiveRpc, lookupLive, versionOneReceipt, loadJetEndpoint, providerTurn, mainnetGenesis, } from "./live-delivery.ts";
import { liveMints, OpeningPriceSample, getMarks, liquidationExposure, cleanupInventoryRisk, withinNativeDebit, verifySimulatedBranch, ownedAddresses, readPortfolio, equitySnapshot, uint, type LiveMark, } from "./live-valuation.ts";
import { deliveryMinimum, signSenderRaceReviewed, inspectLiveWire, signReviewed, verifyDeployments, type DeliveryPath, } from "./live-signer.ts";
import { buildEurcComposite, eurcBidCeiling } from "./eurc-composite.ts";
import { buildEurcCleanup, cleanupSwap } from "./eurc-cleanup.ts";
import { compileProtected } from "./composite.ts";
import { loadCompositePolicy, validatePolicy, type CompositePolicy, } from "./composite-policy.ts";
import type { SettlementEvent } from "./settlement.ts";
import type { BranchInitialization, Receipt } from "./receipt.ts";
import { branchProfileId, branchPrincipal } from "./eurc-branch.ts";
import { referenceMarket, referenceDecimals, scopeMints } from "./market-registry.ts";
import { readOwnerReviewBank, readMarketState, marketBuildConnection, eurcBuildConnection, PlannerReads } from "./market-state.ts";
import { buildMarketAtomic, marketTokens } from "./market-composite.ts";
import { prepareOwnerOpportunity, inspectPreparedOpportunity, type OwnerPreparedOpportunity } from "./prepared-opportunity.ts";
import { marketCleanup } from "./market-cleanup.ts";
import { repaymentPath } from "./market-repayment.ts";
import { eurcReserveUnits } from "./eurc-composite.ts";
import { verifyMarketTrace } from "./live-flows.ts";
import { borrowPda } from "@jup-ag/lend";
const [, usdc, eurc] = liveMints;
function availableActorRisk(stats: ReturnType<Ledger["summary"]>) {
    const min = (values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
    const spend = min([pilot.spend - stats.sessionSpend, pilot.spend - stats.daySpend]);
    const downside = min([pilot.loss + stats.pnl + stats.inventory, pilot.drawdown - stats.drawdown, pilot.burst - stats.adverse]);
    return { spendMicroUsd: String(spend > 0n ? spend : 0n), downsideMicroUsd: String(downside > 0n ? downside : 0n) };
}
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const pub = (s: string) => new PublicKey(s);
const amount = (s: string) => {
    if (!/^\d{1,18}$/.test(s))
        throw Error("Invalid unsigned quantity");
    return BigInt(s);
};
const digest = (j: unknown) => sha256(Buffer.from(JSON.stringify(j)));
const hashMessage = (tx: kit.Transaction) => sha256(Uint8Array.from(tx.messageBytes));
export type LiveCandidate = {
    financialPreparation?: FinancialPreparation;
    publishFinancialInput?: FinancialGraphInput;
    discoveryTerms?: import("./market-composite.ts").DiscoveryTerms;
    preparedCapture?: import("./shadow-bank.ts").ShadowCapture;
    actorPlan?: import("./actor-market-plan.ts").ActorPlan;
    observerTrace?: ObserverTrace;
    validateObservedState?: () => boolean;
    route: "sol-eurc" | "reference-markets";
    marketId?: number;
    sourceSlot: number;
    observedAtMs: number;
    principal: string;
};
export class PilotSizeDeclined extends Error {
}
export function assertActivationCapacity(db: Ledger["db"], activation: string, maximum: number) {
    const row = db.prepare("SELECT count(*) n FROM lifecycle l JOIN live_intents i ON i.hash=l.message_hash WHERE i.kind='liquidation' AND i.activation=?").get(activation);
    if (Number(row?.n) >= maximum)
        throw Error("Activation opportunity cap reached");
}
export type LiveOptions = {
    standingAuthorization?: boolean;
    standardSubmission?: boolean;
    verifyPlannerReads?: boolean;
    useObserverDiscovery?: boolean;
    marketPrincipals?: Readonly<Record<number, readonly string[]>>;
    branchProfile?: typeof branchProfileId;
    qualifiedPrincipals?: readonly string[];
    policySha256: string;
    activationId: string;
    signerCredentialPath: string;
    assertAuthority: () => void;
    assertRouteQualified: () => void;
    minimumFreeLamports: string;
    minimumEquityMicroUsd: string;
    maxPriorityFeeLamports: number;
    maxCandidateAgeMs: number;
    maxOpportunities?: number;
    delivery?: DeliveryPath;
    senderRoutes?: string;
    programDeployments?: Record<string, number>;
};
type Intent = {
    branchProfile?: typeof branchProfileId;
    branchInitialization?: BranchInitialization;
    swapVenues?: string[];
    reporting?: {
        settlementPolicy: "A";
        programFingerprint: string;
    };
    kind: "liquidation" | "cleanup";
    natural: LiveCandidate;
    cycle: string;
    activation: string;
    opportunity: string;
    blockhash: string;
    firstSlot: number;
    lastHeight: number;
    marks: LiveMark;
    policy: CompositePolicy;
    delivery: DeliveryPath;
    tip: number;
    race?: {
        account: string;
        nonce: string;
        routes: SenderRoute[];
    };
};
function feeKeys(marketId?: number) {
    return marketId !== undefined ? repaymentPath(referenceMarket(marketId).col, referenceMarket(marketId).debt).map(l => l.pool) : [
        "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
        "ArisQNcbjXPJD7RgPRvysatX3xcfHPTbcTkfD8kDoZ9i",
    ];
}
type FinancialInputs = Pick<Intent, "blockhash" | "firstSlot" | "lastHeight" | "marks" | "policy" | "delivery" | "tip" | "race"> & {
    base: CompositePolicy;
};
type MarketTrade = Extract<Awaited<ReturnType<typeof buildMarketAtomic>>, {
    status: "built";
}>;
type PreparedMarket = {
    scope: string;
    reads: PlannerReads;
    trade: MarketTrade;
    bank: import("./eurc-pool-wire.ts").Capture;
};
type ReviewData = {
    raceEffects?: string;
    preparedMarket?: PreparedMarket;
    ownerOpportunity?: OwnerPreparedOpportunity;
    inspected: ReturnType<typeof inspectLiveWire>;
    review: Review;
    wire: Uint8Array;
    branchInitialization?: BranchInitialization;
    feeAndTipMicroUsd: bigint;
    nativeCost: bigint;
    downside: bigint;
    minReserve: bigint;
    received: bigint;
};
const qualifiedDeployments = JSON.parse(readFileSync(new URL("../config/eurc-route-identities.json", import.meta.url), "utf8")).programs as {
    address: string;
    deploymentSlot: string;
}[];
const defaultPins = Object.fromEntries(qualifiedDeployments.map((p) => [p.address, Number(p.deploymentSlot)]));
const tokenPrograms = new Set([
    "11111111111111111111111111111111",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
]);
function validAtOpeningBank(valid: {
    value?: unknown;
    context?: {
        slot?: unknown;
    };
} | null | undefined, firstSlot: number) {
    return valid?.value === true && uint(valid.context?.slot) &&
        valid.context.slot >= firstSlot && valid.context.slot - firstSlot <= 32;
}
import { ConfirmedInputs, type WarmInputs } from "./confirmed-inputs.ts";
class Production {
    background?: ConfirmedInputs;
    readonly raceRoutes?: SenderRoute[];
    readonly raceSend?: ReturnType<typeof raceTransport>;
    readonly nonceAddress?: Promise<PublicKey>;
    readonly rpc: LiveRpc;
    readonly sdk: Connection;
    readonly ledger: Ledger;
    readonly options: LiveOptions;
    readonly experiment?: SubmissionExperiment;
    readonly addresses: string[];
    readonly tokens: readonly string[];
    readonly payer: PublicKey;
    readonly reserve: PublicKey;
    readonly openingPrice = new OpeningPriceSample();
    readonly originChecks = new WeakMap<FinancialInputs, Promise<boolean>>();
    readonly preparations = new FinancialPreparationCache<FinancialInputs>();
    constructor(ledger: Ledger, options: LiveOptions) {
        this.ledger = ledger;
        const owner = ledger.context.owner, reserve = ledger.context.reserve;
        if (ledger.context.mode !== "live" ||
            isPublishedFixtureIdentity(owner) ||
            isPublishedFixtureIdentity(reserve ?? "") ||
            !reserve ||
            !PublicKey.isOnCurve(pub(owner).toBuffer()) ||
            !PublicKey.isOnCurve(pub(reserve).toBuffer()) ||
            owner === reserve)
            throw Error("Invalid production identity");
        if (!/^[a-f0-9]{64}$/.test(options.policySha256) ||
            (options.branchProfile !== undefined && options.branchProfile !== branchProfileId) ||
            !options.activationId ||
            !uint(options.maxCandidateAgeMs) ||
            options.maxCandidateAgeMs < 1 ||
            options.maxCandidateAgeMs > 60000 ||
            !uint(options.maxPriorityFeeLamports) ||
            options.maxPriorityFeeLamports > 1000000 ||
            !amount(options.minimumFreeLamports) ||
            !amount(options.minimumEquityMicroUsd) ||
            !uint(options.maxOpportunities ?? 3) ||
            (options.maxOpportunities ?? 3) < 1 ||
            (options.maxOpportunities ?? 3) > 3 ||
            !Object.hasOwn(deliveryMinimum, options.delivery ?? "rpc"))
            throw Error("Invalid pilot execution bounds");
        const marketPrincipals = options.marketPrincipals && Object.freeze(Object.fromEntries(Object.entries(options.marketPrincipals).map(([id, sizes]) => {
            if (referenceMarket(Number(id)).id === 3 || sizes.length < 1 || sizes.length > 16 ||
                sizes.some(n => !/^\d{1,20}$/.test(n) || BigInt(n) <= 0n))
                throw Error("Invalid market principal policy");
            return [id, Object.freeze([...sizes])];
        })));
        this.options = Object.freeze({
            ...options,
            marketPrincipals,
            qualifiedPrincipals: Object.freeze([
                ...(options.qualifiedPrincipals ?? []),
            ]),
            programDeployments: Object.freeze({
                ...defaultPins,
                ...(liveMeteoraEnabled(1) ? { [dlmmPin.id]: Number(dlmmPin.deployedAtSlot), [manifestPin.id]: Number(manifestPin.deployedAtSlot) } : {}),
                ...options.programDeployments,
            }),
        });
        this.payer = pub(owner);
        this.reserve = pub(reserve);
        this.tokens = scopeMints(marketPrincipals ? "reference-markets" : undefined);
        this.addresses = ownedAddresses(owner, reserve, this.tokens);
        const url = process.env.HELIUS_RPC_URL ?? "";
        if (options.senderRoutes) {
            const routes = selectedRoutes(options.senderRoutes);
            if (options.standardSubmission || !options.standingAuthorization || options.delivery !== "triton-jet")
                throw Error("Sender cohort requires standing Jet authority and approved trial routes");
            this.raceRoutes = routes;
            this.nonceAddress = senderNonceAddress(this.payer);
            const helius = new URL("https://sender.helius-rpc.com/fast");
            const apiKey = new URL(url).searchParams.get("api-key");
            if (routes.includes("helius") && !apiKey)
                throw Error("Helius Sender credential unavailable");
            if (apiKey)
                helius.searchParams.set("api-key", apiKey);
            this.raceSend = raceTransport({
                ...(routes.includes("astralane") && { astralane: loadIrisEndpoint() }),
                ...(routes.includes("jet") && { jet: loadJetEndpoint() }),
                ...(routes.includes("helius") && { helius: helius.href }),
                ...(routes.includes("jito") && { jito: "https://mainnet.block-engine.jito.wtf/api/v1/transactions" }),
            });
        }
        this.rpc = new LiveRpc(url);
        this.sdk = new Connection(url, {
            commitment: "confirmed",
            fetch: this.rpc.sdkFetch,
            disableRetryOnRateLimit: true,
        });
        ledger.db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS live_intents(hash TEXT PRIMARY KEY,activation TEXT NOT NULL,kind TEXT NOT NULL,cycle TEXT NOT NULL,body TEXT NOT NULL,cost TEXT NOT NULL,downside TEXT NOT NULL); CREATE TABLE IF NOT EXISTS live_cycles(id TEXT PRIMARY KEY,state TEXT NOT NULL,liquidation TEXT NOT NULL,cleanup TEXT,residuals TEXT,attempts INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS live_marks(hash TEXT,at_ms INTEGER,record TEXT NOT NULL,PRIMARY KEY(hash,at_ms));");
        if (options.standingAuthorization && !options.standardSubmission)
            this.experiment = new SubmissionExperiment(ledger.db);
    }
    authority() {
        this.options.assertAuthority();
        this.options.assertRouteQualified();
    }
    intent(hash: string): Intent {
        const row = this.ledger.db
            .prepare("SELECT body FROM live_intents WHERE hash=?")
            .get(hash);
        if (!row)
            throw Error("Missing durable candidate inputs");
        return JSON.parse(String(row.body));
    }
    fresh(c: FinancialScope) {
        const now = Date.now();
        if (!(c.route === "sol-eurc" && c.marketId === undefined ||
            c.route === "reference-markets" && c.marketId !== undefined && this.options.marketPrincipals?.[c.marketId]) ||
            !uint(c.sourceSlot) ||
            !uint(c.observedAtMs) ||
            c.observedAtMs > now ||
            now - c.observedAtMs > this.options.maxCandidateAgeMs)
            throw Error("Stale or unknown natural candidate");
    }
    principals(c: Pick<FinancialScope, "route" | "marketId">) {
        return c.marketId === undefined ? this.options.qualifiedPrincipals : this.options.marketPrincipals?.[c.marketId];
    }
    priceMints(c: Pick<FinancialScope, "route" | "marketId">): readonly string[] {
        if (c.marketId === undefined)
            return liveMints;
        const market = referenceMarket(c.marketId);
        return [...new Set([liveMints[0], usdc, market.col, market.debt])];
    }
    gate(i: Intent) {
        this.experiment?.assertAvailable(i.kind);
        if (i.activation !== this.options.activationId)
            throw Error("Intent belongs to previous activation");
        const c = this.ledger.db
            .prepare("SELECT * FROM live_cycles WHERE state!='closed'")
            .get();
        if (i.kind === "liquidation") {
            if (i.branchProfile !== (i.natural.marketId === undefined ? this.options.branchProfile : undefined) ||
                (i.branchProfile && i.natural.principal !== String(branchPrincipal)))
                throw Error("Intent outside authorized vault branch profile");
            if (!this.principals(i.natural)?.includes(i.natural.principal))
                throw Error("Principal lacks exact-size qualification");
            if (c)
                throw Error("Liquidation requires complete prior cleanup");
            if (!this.options.standingAuthorization)
                assertActivationCapacity(this.ledger.db, i.activation, this.options.maxOpportunities ?? 3);
        }
        else {
            if (!c ||
                c.id !== i.cycle ||
                !["needs-cleanup", "cleanup-failed"].includes(String(c.state)) ||
                Number(c.attempts) >= 2)
                throw Error("Cleanup not admissible");
            if (c.state === "cleanup-failed" &&
                this.ledger.db
                    .prepare("SELECT 1 FROM lifecycle l JOIN live_intents a ON a.hash=l.message_hash WHERE a.activation=? AND a.kind='cleanup' AND l.opportunity LIKE '%/cleanup/1' LIMIT 1")
                    .get(i.activation))
                throw Error("Activation cleanup recovery already consumed");
        }
    }
    async readFinancialInputs(natural: FinancialScope, kind: Intent["kind"], preparation?: {
        overlap?: boolean;
        ready: () => void;
        generation: string;
        window: FinancialReadWindow;
        warm?: WarmInputs;
        wallet?: WarmInputs['wallet'];
    }): Promise<FinancialInputs> {
        this.fresh(natural);
        const window = preparation?.window;
        await this.rpc.genesis(window);
        const readBlockhash = () => this.rpc.read("getLatestBlockhash", [
            { commitment: "confirmed", minContextSlot: natural.sourceSlot },
        ], window);
        const b = preparation ? preparation.warm?.hash ?? await prepareAtConfirmedSlot(readBlockhash, preparation.ready, preparation.window, "getLatestBlockhash", this.background?.retry(natural.sourceSlot)) :
            await readBlockhash();
        const firstSlot = b.context?.slot, lastHeight = b.value?.lastValidBlockHeight, blockhash = b.value?.blockhash;
        if (!uint(firstSlot) ||
            firstSlot < natural.sourceSlot ||
            firstSlot - natural.sourceSlot > 32 ||
            !uint(lastHeight) ||
            typeof blockhash !== "string")
            throw Error("Stale blockhash");
        const overlap = !!(preparation?.overlap && this.experiment && this.raceRoutes && this.background && kind === "liquidation");
        const proofWindow = overlap ? new FinancialReadWindow(preparation!.window.deadlineMs) : window;
        const readOrigin = () => this.rpc.read("getBlock", [firstSlot, {
                commitment: "confirmed", transactionDetails: "none", rewards: false, maxSupportedTransactionVersion: 1,
            }], proofWindow);
        const validateOrigin = (origin: any) => origin?.blockhash === blockhash && uint(origin.blockHeight) && origin.blockHeight < lastHeight;
        const proof = overlap ? prepareAtConfirmedSlot(readOrigin, () => proofWindow!.check(), proofWindow!, "getBlock", this.background!.retry(firstSlot)).then(validateOrigin).catch(() => false).finally(() => proofWindow!.close()) : undefined;
        const loadNonce = async () => {
            if (kind !== "liquidation" || !this.raceRoutes)
                return;
            if (preparation && this.background && !preparation.warm) {
                const account = String(await this.nonceAddress!);
                const accounts = [...this.addresses, account];
                const batch = await prepareAtConfirmedSlot(() => this.rpc.read("getMultipleAccounts", [accounts,
                    { encoding: "base64", commitment: "confirmed", minContextSlot: firstSlot }], window), preparation.ready, preparation.window, "getMultipleAccounts", this.background.retry(firstSlot));
                if (!Array.isArray(batch?.value) || batch.value.length !== accounts.length)
                    throw Error("Incomplete confirmed owner batch");
                const nonce = { context: batch.context, value: batch.value.at(-1) };
                const result = this.decodeNonce(account, firstSlot, nonce);
                preparation.wallet = { context: batch.context, value: batch.value.slice(0, -1) };
                this.background.stats.combined++;
                return result;
            }
            return this.readSenderNonce(firstSlot, window, preparation?.ready, preparation?.warm);
        };
        const keys = feeKeys(natural.marketId);
        const fees = overlap ? this.background?.takeFees(natural.marketId ?? 3, keys, preparation!.generation, firstSlot) : undefined;
        const [origin, marks, raw, race] = await Promise.all([
            proof ? undefined : preparation ? prepareAtConfirmedSlot(readOrigin, preparation.ready, preparation.window, "getBlock", this.background?.retry(firstSlot)) : readOrigin(),
            preparation ? this.openingPrice.initial(this.rpc, firstSlot, this.priceMints(natural), preparation.generation, window) :
                getMarks(this.rpc, firstSlot, this.priceMints(natural)),
            fees ?? this.rpc.read("getRecentPrioritizationFees", [keys], window),
            loadNonce(),
        ]);
        if (!proof && !validateOrigin(origin))
            throw Error("Cannot bind blockhash to a confirmed bank");
        const q = raw
            .filter((r: any) => uint(r.slot) &&
            Math.abs(firstSlot - r.slot) <= 64 &&
            uint(r.prioritizationFee))
            .map((r: any) => r.prioritizationFee)
            .sort((a: number, b: number) => a - b);
        if (!q.length)
            throw Error("No recent localized fee sample");
        const base = loadCompositePolicy(), configuredRoute = this.options.delivery ?? "rpc", delivery = kind === "cleanup" && deliveryMinimum[configuredRoute] > 0 ? "rpc" : configuredRoute, tip = deliveryMinimum[delivery];
        let fee = absoluteFee(BigInt(q[Math.floor(q.length / 2)]), base.computeUnitLimit);
        if (tip === 0)
            fee = BigInt(qualifiedRpcBid(fee, this.options.maxPriorityFeeLamports).priority);
        if (tip && fee === 0n)
            fee = 1n;
        if (fee > BigInt(this.options.maxPriorityFeeLamports))
            throw Error("Market bid exceeds authorized absolute priority cap");
        const policy = validatePolicy({
            ...base,
            slippageBps: 3,
            priorityFeeLamports: Number(fee),
            nativeCostAllowanceLamports: 5000 + Number(fee) + tip + (race ? senderTipExposure(race.routes) : 0),
        });
        const input = { blockhash, lastHeight, firstSlot, marks, policy, delivery, tip, base, ...(race && { race }) };
        if (proof)
            this.originChecks.set(input, proof);
        return input;
    }
    async readSenderNonce(slot: number, window?: FinancialReadWindow, ready?: () => void, warm?: WarmInputs) {
        const account = String(await this.nonceAddress!);
        const read = () => this.rpc.read("getAccountInfo", [account, { encoding: "base64", commitment: "confirmed", minContextSlot: slot }], window);
        const row = warm?.nonce ?? (ready && window ? await prepareAtConfirmedSlot(read, ready, window, "getAccountInfo", this.background?.retry(slot)) : await read());
        return this.decodeNonce(account, slot, row);
    }
    private decodeNonce(account: string, slot: number, row: any) {
        if (!uint(row?.context?.slot) || row.context.slot < slot || row.context.slot - slot > 32 ||
            row.value?.data?.[1] !== "base64")
            throw Error("No current sender nonce account");
        const nonce = senderNonceValue(this.payer, { owner: row.value.owner, executable: row.value.executable, data: Buffer.from(row.value.data[0], "base64") });
        return { account, nonce, routes: [...this.raceRoutes!] };
    }
    financialAuthority() {
        return { owner: String(this.payer), reserve: String(this.reserve), activation: this.options.activationId,
            policySha256: this.options.policySha256 };
    }
    async publishFinancialInputs(natural: FinancialScope, input: FinancialInputs, publish: FinancialGraphInput) {
        const { base, policy, delivery, tip, blockhash, lastHeight, firstSlot } = input;
        await publish(1, { activation: this.options.activationId, policy: this.options.policySha256, base,
            slippageBps: policy.slippageBps, free: this.options.minimumFreeLamports, equity: this.options.minimumEquityMicroUsd,
            bidCap: this.options.maxPriorityFeeLamports, sizes: this.principals(natural) }, firstSlot);
        await publish(2, { delivery, tip, priority: policy.priorityFeeLamports, allowance: policy.nativeCostAllowanceLamports }, firstSlot);
        await publish(5, { blockhash, lastHeight, firstSlot }, firstSlot);
    }
    actorInput(portfolio: ReturnType<typeof readPortfolio>) {
        return { owner: String(this.payer), reserve: String(this.reserve), addresses: this.addresses, portfolio };
    }
    async newIntent(natural: LiveCandidate, kind: Intent["kind"], cycle: string) {
        this.fresh(natural);
        const token = kind === "liquidation" ? observedFinancialPreparation() : undefined;
        let input: FinancialInputs;
        if (token) {
            const generation = observedFinancialGeneration();
            if (!generation)
                throw new FinancialGraphChanged("Financial preparation has no native source generation");
            try {
                const request = { ...natural, generation };
                input = this.experiment && observedActorPlan() && natural.sourceSlot > token.firstSlot
                    ? this.preparations.resolveSuccessor(token, request, this.financialAuthority())
                    : this.preparations.resolve(token, request, this.financialAuthority());
            }
            catch (error) {
                if (error instanceof FinancialPreparationUnavailable)
                    throw new FinancialGraphChanged(error.message);
                throw error;
            }
            const pending = this.originChecks.get(input);
            if (pending) {
                const end = startExecutionSpan("preparedOriginJoin");
                try {
                    if (!await pending || Date.now() >= token.expiresAtMs)
                        throw new FinancialGraphChanged("Unconfirmed or expired prepared origin");
                    this.fresh(natural);
                    this.authority();
                }
                finally {
                    end();
                }
            }
            startExecutionSpan("preparedFinancialContext")();
        }
        else
            input = await this.readFinancialInputs(natural, kind);
        const { blockhash, lastHeight, firstSlot, marks, policy, delivery, tip } = input;
        const publish = financialInputPublisher();
        if (publish)
            await this.publishFinancialInputs(natural, input, publish);
        const opportunity = kind === "liquidation"
            ? cycle
            : cycle +
                "/cleanup/" +
                this.ledger.db
                    .prepare("SELECT attempts FROM live_cycles WHERE id=?")
                    .get(cycle)?.attempts;
        return {
            ...(kind === "liquidation" && natural.marketId === undefined && this.options.branchProfile && { branchProfile: this.options.branchProfile }),
            reporting: {
                settlementPolicy: "A" as const,
                programFingerprint: digest({ programs: qualifiedDeployments, deploymentSlots: this.options.programDeployments }),
            },
            natural,
            cycle,
            kind,
            activation: this.options.activationId,
            opportunity,
            blockhash,
            firstSlot,
            lastHeight,
            marks,
            policy,
            delivery,
            tip,
            ...(input.race && { race: input.race }),
        };
    }
    async collect(i: Intent, wire?: Uint8Array, prior?: PreparedMarket): Promise<ReviewData> {
        this.fresh(i.natural);
        const prefix = wire ? "signed" : "unsigned";
        const stateRead = startExecutionSpan(prefix + ".portfolioAndValidity");
        const bh = { blockhash: i.blockhash, lastValidBlockHeight: i.lastHeight }, owner = String(this.payer), reserve = String(this.reserve);
        const actorPlan = observedActorPlan();
        const market = i.natural.marketId === undefined ? undefined : referenceMarket(i.natural.marketId);
        const reviewSlot = Math.max(i.firstSlot, i.natural.sourceSlot), ahead = reviewSlot > i.firstSlot;
        if (ahead && (!this.experiment || !actorPlan || i.kind !== "liquidation" || reviewSlot - i.firstSlot > 4))
            throw Error("Unqualified successor review");
        const readAccounts = async () => {
            if (actorPlan && i.kind === "liquidation") {
                const combined = await readOwnerReviewBank(this.rpc, this.sdk.rpcEndpoint, market, reviewSlot, this.payer, this.reserve, this.addresses);
                if (combined)
                    return combined;
            }
            const raw = await this.rpc.read("getMultipleAccounts", [
                this.addresses,
                {
                    encoding: "base64",
                    commitment: "confirmed",
                    minContextSlot: reviewSlot,
                },
            ]);
            return { raw, sdk: undefined };
        };
        const [{ raw, sdk: reviewSdk }, current, valid, height, nonce] = await Promise.all([
            readAccounts(),
            i.natural.marketId !== undefined && !wire && Date.now() - i.natural.observedAtMs <= this.options.maxCandidateAgeMs &&
                Math.abs(i.marks.slot - reviewSlot) <= 48 && Date.now() - i.marks.atMs <= 60000 ? i.marks :
                getMarks(this.rpc, reviewSlot, this.priceMints(i.natural)),
            this.rpc.read("isBlockhashValid", [
                i.blockhash,
                { commitment: "confirmed", minContextSlot: reviewSlot },
            ]),
            this.rpc.read("getBlockHeight", [{ commitment: "confirmed" }]),
            ahead && i.race ? this.readSenderNonce(reviewSlot) : undefined,
        ]);
        if (ahead && i.race && (!nonce || nonce.account !== i.race.account || nonce.nonce !== i.race.nonce))
            throw Error("Sender nonce changed during successor review");
        if (!uint(raw?.context?.slot) ||
            raw.context.slot < reviewSlot || raw.context.slot - i.firstSlot > 32 ||
            !uint(height) ||
            height > i.lastHeight ||
            !validAtOpeningBank(valid, i.firstSlot) || valid.context.slot < reviewSlot)
            throw Error("Stale account bank or invalid blockhash");
        stateRead();
        const start = readPortfolio(raw.value, owner, reserve, false, this.tokens);
        const publish = financialInputPublisher();
        if (publish) {
            await publish(0, this.actorInput(start), raw.context.slot);
            if (!wire) {
                try {
                    requireObservedState();
                }
                catch {
                    throw new FinancialGraphChanged("Financial graph changed before route construction");
                }
            }
            else
                requireObservedState();
        }
        const builtSpan = startExecutionSpan(prefix + ".routeBuild");
        const params = {
            signer: this.payer,
            reserve: this.reserve,
            minSlot: i.natural.sourceSlot,
        };
        let built: {
            tx: kit.Transaction;
            wire: string;
        };
        let minReserve: bigint;
        let trade: Awaited<ReturnType<typeof buildEurcComposite>> | undefined;
        let repaymentBank: import("./eurc-pool-wire.ts").Capture | undefined;
        let marketTrade: MarketTrade | undefined, preparedMarket: PreparedMarket | undefined;
        if (i.kind === "liquidation" && Object.values(start.inventory).some(n => n !== 0n))
            throw Error("Trading account inventory must start at zero");
        let authorized: Awaited<ReturnType<typeof inspectActorAuthorization>> | undefined;
        if (actorPlan) {
            requireObservedState();
            const context = observedFinancialPreparation(), id = market?.id ?? 3;
            if (i.kind !== "liquidation" || !context?.planning || planDigest(context.planning.policy) !== planDigest(i.policy) ||
                (context.planning.senderTipReserveLamports ?? 0) !== (i.race ? senderTipExposure(i.race.routes) : 0) || context.planning.tip !== i.tip || context.planning.branchProfile !== i.branchProfile ||
                planDigest(context.planning.qualified) !== planDigest(this.principals(i.natural)) ||
                BigInt(i.natural.principal) * BigInt(current.upperPrices[referenceMarket(id).debt]) > BigInt(i.policy.principalCapMicroUsd) * 10n ** BigInt(referenceDecimals(referenceMarket(id).debt)))
                throw Error("Actor financial policy or principal changed");
            const snapshot = startExecutionSpan(prefix + ".sdkSnapshot");
            const sdk = reviewSdk ?? (market ? await marketBuildConnection(this.rpc, this.sdk.rpcEndpoint, market, raw.context.slot) :
                await withRequestPurpose("eurcSdkSnapshot", () => eurcBuildConnection(this.rpc, this.sdk.rpcEndpoint, raw.context.slot, this.payer, this.reserve)));
            snapshot();
            const inspection = startExecutionSpan(prefix + ".actorAuthorization");
            authorized = await inspectActorAuthorization(sdk, actorPlan, { owner, reserve, market: id, principal: i.natural.principal,
                experimentalMarketDecisions: !!this.experiment,
                slot: raw.context.slot, sourceSlot: i.natural.sourceSlot, blockhash: i.blockhash, lastHeight: i.lastHeight,
                activation: i.activation, policySha256: this.options.policySha256, funds: actorFunds(start, this.tokens, this.options.minimumFreeLamports),
                planning: context.planning, context, now: Date.now() });
            inspection();
            requireObservedState();
            if (Date.now() > context.expiresAtMs)
                throw Error("Expired actor authorization");
            actorPlanEvent(prefix, actorPlan);
            minReserve = authorized.minReserve;
            built = authorized;
            if (authorized.ixs.some(ix => alternativeProgram(ix.program)))
                repaymentBank = authorized.bank;
        }
        else if (market) {
            if (i.tip !== 0)
                throw Error("Unqualified multi-market delivery tip");
            if (i.kind === "liquidation") {
                const p = amount(i.natural.principal);
                if (p * BigInt(current.upperPrices[market.debt]) > BigInt(i.policy.principalCapMicroUsd) * 10n ** BigInt(referenceDecimals(market.debt)))
                    throw Error("Principal policy");
                const marks = { slot: current.slot, solUpperMicroUsd: BigInt(current.upperPrices.SOL),
                    usdcLowerMicroUsd: BigInt(current.prices[usdc]), eurcUpperMicroUsd: BigInt(current.upperPrices[market.debt]) };
                const scope = digest([market.id, owner, reserve, i.activation, i.opportunity, i.cycle, i.natural.principal,
                    i.policy, this.options.programDeployments, bh, raw.context.slot, current.slot, current.upperPrices.SOL,
                    current.prices[usdc], current.upperPrices[market.debt]]);
                const check = startExecutionSpan(prefix + ".plannerReadVerification");
                const hit = prior && scope === prior.scope && await prior.reads.current();
                check();
                if (hit) {
                    marketTrade = prior.trade;
                    repaymentBank = prior.bank;
                    startExecutionSpan(prefix + ".retainedPlan")();
                }
                else {
                    const proposal = !wire && this.options.useObserverDiscovery ? observedDiscoveryTerms() : undefined;
                    const reads = !wire && this.options.verifyPlannerReads ? new PlannerReads(this.rpc) : undefined;
                    const observed = wire || reads ? undefined : observedPlannerCapture();
                    const snapshot = startExecutionSpan(prefix + ".sdkSnapshot");
                    const sdk = await marketBuildConnection(reads ?? this.rpc, this.sdk.rpcEndpoint, market, raw.context.slot, observed);
                    snapshot();
                    const eligibility = startExecutionSpan(prefix + ".stateAndEligibility");
                    const state = await readMarketState(sdk, market, this.payer, raw.context.slot, bh.blockhash);
                    eligibility();
                    let reviewPrograms: string[] | undefined;
                    if (wire && liveMeteoraEnabled(market.id, state.poolBank.slot)) {
                        const message = kit.getCompiledTransactionMessageDecoder().decode(kit.getTransactionDecoder().decode(wire).messageBytes);
                        if (message.version !== 1)
                            throw Error("Unsupported repayment wire version");
                        reviewPrograms = message.instructionHeaders.map(h => String(message.staticAccounts[h.programAccountIndex]))
                            .filter(id => id === ORCA || alternativeProgram(id));
                    }
                    const t = await buildMarketAtomic(sdk, market, this.payer, this.reserve, state.poolBank, state.threshold, p, rent => eurcReserveUnits(i.policy, marks, rent), bh, i.policy, undefined, undefined, proposal, undefined, undefined, undefined, undefined, reviewPrograms);
                    if (t.status !== "built")
                        throw Error("Market liquidation unavailable: " + t.status);
                    marketTrade = t;
                    repaymentBank = state.poolBank;
                    if (reads)
                        preparedMarket = { scope, reads, trade: t, bank: state.poolBank };
                }
                minReserve = marketTrade.surplus;
                if (start.payer < amount(this.options.minimumFreeLamports) + BigInt(i.policy.nativeCostAllowanceLamports) + (marketTrade.branch?.rentLamports ?? 0n))
                    throw Error("Insufficient market fee float");
                built = marketTrade;
            }
            else {
                const record = this.ledger.db.prepare("SELECT residuals FROM live_cycles WHERE id=?").get(i.cycle);
                const original = JSON.parse(String(record?.residuals));
                const tokens = marketTokens(market).map(String);
                if (this.tokens.some(k => String(start.inventory[k]) !== original.inventory?.[k] || (!tokens.includes(k) && start.inventory[k] !== 0n)))
                    throw Error("Market inventory changed since liquidation");
                const inventory = new Map(tokens.map(k => [k, start.inventory[k]]));
                const floors = new Map(tokens.filter(k => k !== usdc).map(k => [k, cleanupMinimum(start.inventory[k], referenceDecimals(k), BigInt(current.prices[k === liveMints[0] ? "SOL" : k]), BigInt(current.upperPrices[usdc]))]));
                const clean = await marketCleanup(this.sdk, this.payer, this.reserve, market, inventory, raw.context.slot, floors);
                minReserve = clean.sweep;
                built = compileProtected(clean.ixs, this.payer, bh, i.policy);
            }
        }
        else if (i.kind === "liquidation") {
            if (start.wsol || start.usdc || start.eurc)
                throw Error("Trading account inventory must start at zero");
            const m = i.marks, principal = amount(i.natural.principal);
            if (!principal ||
                principal * BigInt(current.upperPrices[eurc]) >
                    BigInt(i.policy.principalCapMicroUsd) * 1000000n)
                throw Error("Principal policy");
            const snapshot = startExecutionSpan(prefix + ".sdkSnapshot");
            const sdk = await withRequestPurpose("eurcSdkSnapshot", () => eurcBuildConnection(this.rpc, this.sdk.rpcEndpoint, raw.context.slot, this.payer, this.reserve));
            snapshot();
            const builtRoute = await buildEurcComposite(sdk, {
                ...params,
                principal,
                branchProfile: i.branchProfile,
                marks: {
                    slot: m.slot,
                    solUpperMicroUsd: BigInt(m.upperPrices.SOL),
                    usdcLowerMicroUsd: BigInt(m.prices[usdc]),
                    eurcUpperMicroUsd: BigInt(m.upperPrices[eurc]),
                },
                policy: i.policy,
                blockhash: bh,
                tip: i.tip
                    ? { recipient: pub(reviewedTip("helius")), lamports: BigInt(i.tip) }
                    : undefined,
            });
            trade = builtRoute;
            built = builtRoute;
            minReserve = builtRoute.surplus;
        }
        else {
            const c = this.ledger.db
                .prepare("SELECT residuals FROM live_cycles WHERE id=?")
                .get(i.cycle);
            if (!c)
                throw Error("No liquidation receipt to clean up");
            const original = JSON.parse(String(c.residuals));
            if (["wsol", "usdc", "eurc"].some((k) => original[k] !== String(start[k as "wsol" | "usdc" | "eurc"])))
                throw Error("Receipt inventory no longer matches");
            const floor = {
                wsol: cleanupMinimum(start.wsol, 9, BigInt(current.prices.SOL), BigInt(current.upperPrices[usdc])),
                eurc: cleanupMinimum(start.eurc, 6, BigInt(current.prices[eurc]), BigInt(current.upperPrices[usdc])),
            };
            const outputs = { wsol: 0n, eurc: 0n };
            for (const leg of ["wsol", "eurc"] as const) {
                if (!start[leg])
                    continue;
                const ix = await cleanupSwap(this.sdk, this.payer, leg, start[leg], floor[leg], raw.context.slot);
                const probe = compileProtected([ix], this.payer, bh, i.policy);
                const simulated = await this.sim(probe.wire, raw.context.slot, false);
                outputs[leg] =
                    readPortfolio(simulated.value.accounts, owner, reserve, false, this.tokens).usdc -
                        start.usdc;
                if (outputs[leg] < floor[leg])
                    throw Error("Cleanup below bounded independent valuation");
            }
            const cbuild = await buildEurcCleanup(this.sdk, {
                ...params,
                expectedStarting: start,
                expectedSaleUsdc: outputs,
                minSaleUsdc: floor,
            });
            built = compileProtected(cbuild.ixs, this.payer, bh, i.policy);
            minReserve = cbuild.sweep;
        }
        builtSpan();
        const wireReview = startExecutionSpan(prefix + ".wireInspection");
        const bytes = wire ?? Buffer.from(built.wire, "base64");
        if (!wire)
            executionMilestone("unsigned-construction-complete", { market: i.natural.marketId ?? 3,
                slot: i.natural.sourceSlot, route: i.natural.route, principal: i.natural.principal, opportunity: i.opportunity });
        const branch = authorized?.branch ?? marketTrade?.branch ?? trade?.branch ?? null;
        if (!market && i.kind === "liquidation") {
            const stats = this.ledger.summary(this.ledger.context.session);
            const zero = (n: bigint) => (n < 0n ? 0n : n);
            const room = [
                pilot.loss + stats.pnl + stats.inventory,
                pilot.drawdown - stats.drawdown,
                pilot.burst - stats.adverse,
            ].reduce((a, b) => (a < b ? a : b));
            const bid = eurcBidCeiling(minReserve, {
                slot: current.slot,
                solUpperMicroUsd: BigInt(current.upperPrices.SOL),
                usdcLowerMicroUsd: BigInt(current.prices[usdc]),
                eurcUpperMicroUsd: BigInt(current.upperPrices[eurc]),
            }, i.policy, {
                availableFloatLamports: zero(start.payer - amount(this.options.minimumFreeLamports)),
                remainingSessionMicroUsd: zero(pilot.spend - stats.sessionSpend),
                remainingDayMicroUsd: zero(pilot.spend - stats.daySpend),
                remainingLossMicroUsd: zero(room),
            });
            const feeAndTip = BigInt(i.policy.nativeCostAllowanceLamports), totalNative = feeAndTip + (branch?.rentLamports ?? 0n);
            if (feeAndTip > bid.components.policy || [
                bid.components.fromFloat, bid.components.fromBankedUsdc, bid.components.fromSession,
                bid.components.fromDay, bid.components.fromLoss,
            ].some(limit => totalNative > limit))
                throw Error("Insufficient atomic surplus, risk room or float for bid");
        }
        const branchInitialization = branch ? {
            ...(branch.marketId !== undefined && { marketId: branch.marketId }),
            address: branch.address, branchId: branch.branchId, program: "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi",
            lamports: String(branch.rentLamports),
        } : undefined;
        if (wire && JSON.stringify(branchInitialization) !== JSON.stringify(i.branchInitialization))
            throw Error("Branch changed after initial intent reservation");
        let ownerOpportunity: OwnerPreparedOpportunity | undefined;
        if (marketTrade && market) {
            const context = { owner, reserve, marketId: market.id, activation: i.activation, policySha256: this.options.policySha256,
                opportunity: i.opportunity, cycle: i.cycle, requestedPrincipal: i.natural.principal,
                sourceSlot: i.natural.sourceSlot, observedAtMs: i.natural.observedAtMs,
                maxCandidateAgeMs: this.options.maxCandidateAgeMs, firstSlot: i.firstSlot, lastValidBlockHeight: i.lastHeight,
                blockhash: i.blockhash, portfolioSlot: raw.context.slot, addresses: this.addresses, accountRows: raw.value,
                marks: current, policy: i.policy, allowedPrincipals: this.principals(i.natural) ?? [],
                programDeployments: this.options.programDeployments! };
            const prepare = startExecutionSpan(prefix + ".preparedOpportunityConstruction");
            ownerOpportunity = prepareOwnerOpportunity(marketTrade, context);
            prepare();
            const inspect = startExecutionSpan(prefix + ".preparedOpportunityInspection");
            inspectPreparedOpportunity(ownerOpportunity, bytes, marketTrade, context);
            inspect();
        }
        const checked = inspectLiveWire(bytes, built.tx, {
            owner,
            reserve,
            kind: i.kind,
            tip: i.tip,
            minUsdc: minReserve,
            policy: i.policy,
            allowedPrincipals: this.principals(i.natural),
            marketId: market?.id, repaymentBank,
            requestedPrincipal: i.natural.principal,
            branch, branchProfile: i.branchProfile,
        });
        wireReview();
        if (!wire)
            executionMilestone("swap-venue-selected", { market: i.natural.marketId ?? 3,
                opportunity: i.opportunity, slot: i.natural.sourceSlot, kind: i.kind, swapVenues: swapVenues(checked.programs) });
        const verify = !!checked.tx.signatures[kit.address(owner)];
        const simulation = startExecutionSpan(prefix + ".simulationAndFee");
        const [sim, fee] = await Promise.all([
            withRequestPurpose(verify ? "signedWire" : "unsignedWire", () => this.sim(Buffer.from(bytes).toString("base64"), Math.max(raw.context.slot, branch?.slot ?? 0), verify, branch?.address)),
            this.rpc.read("getFeeForMessage", [
                Buffer.from(checked.tx.messageBytes).toString("base64"),
                { commitment: "confirmed", minContextSlot: raw.context.slot },
            ]),
        ]);
        simulation();
        const v = sim.value, m = checked.message;
        if (!uint(fee.value) ||
            fee.value < 5000 ||
            fee.value + i.tip + (i.race ? senderTipExposure(i.race.routes) : 0) !== i.policy.nativeCostAllowanceLamports ||
            !uint(v.unitsConsumed) ||
            !v.unitsConsumed ||
            v.unitsConsumed > i.policy.computeUnitLimit ||
            !uint(v.loadedAccountsDataSize) ||
            v.loadedAccountsDataSize > i.policy.loadedAccountsDataSizeLimit ||
            !Array.isArray(v.innerInstructions))
            throw Error("Incomplete or out-of-policy simulated resources/fee");
        const nested = v.innerInstructions.flatMap((g: any) => g.instructions);
        if (nested.length + m.numInstructions > i.policy.maxTrace)
            throw Error("Trace exceeds policy");
        const programs = [
            ...checked.programs,
            ...nested.map((x: any) => String(x.programId ?? m.staticAccounts[x.programIdIndex])),
        ];
        if (programs.some((p) => !tokenPrograms.has(p) &&
            !Object.hasOwn(this.options.programDeployments!, p)))
            throw Error("Unqualified invoked program");
        const programCheck = startExecutionSpan(prefix + ".programVerification");
        await verifyDeployments(this.rpc, programs, this.options.programDeployments!, sim.context.slot);
        programCheck();
        if (branch) {
            if (v.accounts?.length !== this.addresses.length + 1)
                throw Error("Missing simulated branch post-account");
            verifySimulatedBranch(v.accounts[this.addresses.length], branch);
        }
        const end = readPortfolio(branch ? v.accounts.slice(0, -1) : v.accounts, owner, reserve, false, this.tokens), received = end.reserveUsdc - start.reserveUsdc;
        const feeAllowance = BigInt(i.policy.nativeCostAllowanceLamports);
        const totalNative = feeAllowance + (branch?.rentLamports ?? 0n);
        if (received < minReserve ||
            end.reserveNative !== start.reserveNative ||
            (branch ? start.payer - end.payer !== totalNative - BigInt(i.race ? senderTipExposure(i.race.routes) : 0) :
                !withinNativeDebit(start.payer, end.payer, feeAllowance - BigInt(i.race ? senderTipExposure(i.race.routes) : 0))))
            throw Error("Unexpected native debit or reserve shortfall");
        if (authorized)
            verifyActorEffects(authorized, v.innerInstructions, m.staticAccounts, end.inventory[referenceMarket(authorized.marketId).debt]);
        if (marketTrade) {
            verifyMarketTrace(v.innerInstructions, m.staticAccounts, marketTrade);
            if (marketTrade.usedProposal)
                startExecutionSpan(prefix + ".observerDiscoveryVerifiedByEffects")();
        }
        if (trade)
            verifyEurcSimulationTrace(v.innerInstructions, m.staticAccounts, trade, end.eurc);
        const cost = ceil(totalNative *
            BigInt(current.upperPrices.SOL), 1000000000n);
        const atomicMicro = (received * BigInt(current.prices[usdc])) / 1000000n;
        if (i.kind === "liquidation" &&
            atomicMicro <
                cost + BigInt(i.policy.minNetMicroUsd + i.policy.sweepAllowanceMicroUsd))
            throw Error("Atomic cash cannot finance bid, cleanup and net floor");
        if (i.kind === "cleanup" &&
            (Object.values(end.inventory).some(n => n !== 0n) || received !== minReserve))
            throw Error("Cleanup leaves residual inventory");
        const stressMarks = {
            solUpperMicroUsd: BigInt(current.upperPrices.SOL),
            usdcUpperMicroUsd: BigInt(current.upperPrices[usdc]),
            eurcUpperMicroUsd: BigInt(current.upperPrices[market?.debt ?? eurc]),
        };
        const markedInventory = (inventory: Record<string, bigint>) => Object.entries(inventory).filter(([, units]) => units !== 0n).reduce((total, [mint, units]) => total + ceil(units * BigInt(current.upperPrices[mint === liveMints[0] ? "SOL" : mint]), 10n ** BigInt(referenceDecimals(mint))), 0n);
        const inventoryRisk = market ? (i.kind === "liquidation" ? ceil(markedInventory(end.inventory) * 5n, 100n) :
            (markedInventory(start.inventory) > atomicMicro ? markedInventory(start.inventory) - atomicMicro : 0n)) :
            i.kind === "liquidation"
                ? liquidationExposure(end, stressMarks, totalNative).downsideMicroUsd - cost
                : cleanupInventoryRisk(start, stressMarks, atomicMicro);
        const actor = observedActorPlan();
        if (actor)
            verifyActorResiduals(actor.content.economics, end, current);
        const caps = actor?.content.liabilityLimits;
        if (caps && (ceil(cost * 101n, 100n) > BigInt(caps.spendMicroUsd) ||
            ceil((cost + inventoryRisk) * 101n, 100n) > BigInt(caps.downsideMicroUsd)))
            throw new PilotSizeDeclined("Actual actor effects exceed the issued spend or downside limit");
        const hash = hashMessage(checked.tx);
        this.ledger.db
            .prepare("INSERT OR IGNORE INTO live_marks(hash,at_ms,record) VALUES(?,?,?)")
            .run(hash, current.atMs, JSON.stringify(current));
        this.fresh(i.natural);
        return {
            inspected: checked,
            ...(i.race && { raceEffects: raceEffectDigest(v, m.staticAccounts, m.numInstructions, false) }),
            preparedMarket,
            ownerOpportunity,
            wire: Uint8Array.from(bytes),
            nativeCost: cost,
            feeAndTipMicroUsd: ceil(feeAllowance * BigInt(current.upperPrices.SOL), 1000000000n),
            branchInitialization,
            downside: cost + inventoryRisk,
            minReserve,
            received,
            review: {
                accepted: true,
                messageSha256: hash,
                policySha256: this.options.policySha256,
                dependencySha256: digest({
                    hash,
                    pins: this.options.programDeployments,
                    policy: i.policy,
                    ...(branchInitialization && { branch: branchInitialization }),
                }),
                blockhash: i.blockhash,
                blockhashStartSlot: i.firstSlot,
                lastValidBlockHeight: i.lastHeight,
                blockHeight: height,
                slot: sim.context.slot,
                equity: equitySnapshot(start, current, this.options.minimumFreeLamports, this.options.minimumEquityMicroUsd),
            },
        };
    }
    async sim(wire: string, slot: number, signed: boolean, branchAddress?: string) {
        const r = await this.rpc.read("simulateTransaction", [
            wire,
            {
                encoding: "base64",
                commitment: "confirmed",
                minContextSlot: slot,
                sigVerify: signed,
                replaceRecentBlockhash: false,
                innerInstructions: true,
                accounts: { encoding: "base64", addresses: branchAddress ? [...this.addresses, branchAddress] : this.addresses },
            },
        ]);
        if (!uint(r?.context?.slot) ||
            r.context.slot < slot ||
            r.context.slot - slot > 32 ||
            r?.value?.err !== null)
            throw Error("Final v1 simulation failed: " +
                JSON.stringify(r?.value?.err ?? "unknown"));
        return r;
    }
}
const receiptKey = (r: Receipt, address: string) => r.transaction.message.accountKeys.findIndex((k) => k.pubkey === address);
export function receiptTip(r: Receipt, tip: number, recipient?: string) {
    if (!tip)
        return 0;
    const n = receiptKey(r, recipient ?? reviewedTip("helius")), pre = r.meta.preBalances[n], post = r.meta.postBalances[n];
    if (n < 0 ||
        !uint(pre) ||
        !uint(post) ||
        post - pre !== (r.meta.err === null ? tip : 0))
        throw Error("Receipt does not prove tip outcome");
    return post - pre;
}
class MainnetTransport implements LifecycleTransport {
    readonly senderJournal: SenderRaceJournal;
    readonly kind = "mainnet-rpc" as const;
    readonly bankId = mainnetGenesis;
    readonly p: Production;
    initialReview?: ReviewData;
    signedPlan?: {
        hash: string;
        plan: PreparedMarket;
    };
    constructor(p: Production) {
        this.p = p;
        this.senderJournal = new SenderRaceJournal(p.ledger.db);
    }
    journal(signature: string) {
        const row = this.p.ledger.db
            .prepare("SELECT * FROM lifecycle WHERE signature=?")
            .get(signature);
        if (!row)
            throw Error("Unknown signed intent");
        return row;
    }
    async review(wire: Uint8Array) {
        const tx = kit.getTransactionDecoder().decode(wire);
        const hash = hashMessage(tx);
        const i = this.p.intent(hash);
        this.p.fresh(i.natural);
        const initial = this.initialReview;
        this.initialReview = undefined;
        const unsigned = tx.signatures[kit.address(String(this.p.payer))] === null;
        const cached = this.signedPlan;
        if (!unsigned)
            this.signedPlan = undefined;
        const measured = initial && unsigned && Buffer.from(wire).equals(initial.wire)
            ? initial : await this.p.collect(i, wire, !unsigned && cached?.hash === hash ? cached.plan : undefined);
        const stored = this.p.ledger.db
            .prepare("SELECT cost,downside FROM live_intents WHERE hash=?")
            .get(hash)!;
        if (measured.nativeCost > BigInt(String(stored.cost)) ||
            measured.downside > BigInt(String(stored.downside)))
            throw Error("Current exposure exceeds signed-intent reservation");
        return measured.review;
    }
    async lookup(signature: string, blockhash: string) {
        const row = this.journal(signature), hash = String(row.message_hash);
        const i = this.p.intent(hash);
        await this.p.rpc.genesis();
        const latest = this.p.ledger.db
            .prepare("SELECT max(at_ms) t FROM live_marks WHERE hash=?")
            .get(hash);
        if (Date.now() - Number(latest?.t ?? 0) > 20000 &&
            Date.now() - i.natural.observedAtMs < 150000) {
            try {
                const slot = await this.p.rpc.read("getSlot", [
                    { commitment: "confirmed" },
                ]);
                const current = await getMarks(this.p.rpc, slot, this.p.priceMints(i.natural));
                this.p.ledger.db
                    .prepare("INSERT OR IGNORE INTO live_marks VALUES(?,?,?)")
                    .run(hash, current.atMs, JSON.stringify(current));
            }
            catch {
            }
        }
        const race = this.senderJournal.contains(signature);
        const event = (receipt: Receipt, winningRoute?: SenderRoute) => {
            if (!uint(receipt.blockTime))
                throw Error("No finalized transaction block time");
            const at = receipt.blockTime * 1000;
            const mark = this.p.ledger.db
                .prepare("SELECT record FROM live_marks WHERE hash=? AND at_ms<=? AND at_ms>=? ORDER BY at_ms DESC LIMIT 1")
                .get(hash, at, at - 60000);
            if (!mark)
                throw Error("No pre-event price marks for receipt");
            const ctx = this.p.ledger.context;
            return {
                mode: ctx.mode,
                experiment: ctx.experiment,
                owner: ctx.owner,
                session: String(row.session),
                eventMs: at,
                marks: JSON.parse(String(mark.record)),
                receipt,
                tipLamports: String(winningRoute === "astralane" ? receiptTip(receipt, 1000000, reviewedTip("astralane")) :
                    race ? receiptTip(receipt, 5000) + receiptTip(receipt, 1000, reviewedTip("jito")) : receiptTip(receipt, i.tip)),
                ...(i.branchInitialization && { branchInitialization: i.branchInitialization }),
            };
        };
        if (race) {
            await this.senderJournal.observe(signature, (method, params) => this.p.rpc.read(method, params));
            const winner = this.senderJournal.finalizedVariant(signature);
            if (!winner)
                return { state: "unknown" as const, signature };
            const receipt = await this.p.rpc.read("getTransaction", [winner.signature, versionOneReceipt]);
            if (!receipt || receipt.slot !== winner.slot || !receipt.meta || !Object.hasOwn(receipt.meta, "err") ||
                (receipt.meta.err === null) !== (winner.outcome === "success"))
                throw Error("Finalized sender receipt unavailable or inconsistent");
            return { state: "finalized" as const, signature: winner.signature, event: event(receipt, winner.route) };
        }
        return lookupLive(this.p.rpc, signature, blockhash, Number(row.first_slot), Number(row.last_height), event);
    }
    async submitSameBytes(wire: Uint8Array) {
        const tx = kit.getTransactionDecoder().decode(wire);
        const signature = kit.getSignatureFromTransaction(tx), row = this.journal(signature), i = this.p.intent(String(row.message_hash));
        if (i.activation !== this.p.options.activationId ||
            row.phase !== "dispatching" ||
            sha256(wire) !== row.wire_hash)
            throw Error("Missing persisted dispatch");
        const send = async () => {
            recordDispatchBoundary("journalClaimed");
            return this.p.rpc.deliver(wire, Number(row.first_slot), () => {
                this.p.authority();
                if (Number(row.attempts) === 1)
                    requireObservedState();
                const held = this.p.ledger.db
                    .prepare("SELECT id FROM pending WHERE id=?")
                    .get(signature);
                if (!held ||
                    this.p.ledger.active() ||
                    Date.now() > Number(row.quote_deadline) ||
                    this.journal(signature).terminal)
                    throw Error("Dispatch authority expired");
                const ordinal = this.p.experiment?.claim(signature, i.kind, Number(row.attempts));
                const venues = i.swapVenues ?? (() => {
                    const m = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
                    return m.version === 1 ? swapVenues(m.instructionHeaders.map(h => m.staticAccounts[h.programAccountIndex])) : [];
                })();
                executionMilestone("swap-venue-attempt", { signature, attempt: Number(row.attempts), kind: i.kind,
                    market: i.natural.marketId ?? 3, opportunity: i.opportunity, swapVenues: venues, sender: i.delivery });
                if (ordinal !== undefined) {
                    recordExperimentSubmission(ordinal, signature, i.kind, Number(row.attempts));
                    executionMilestone("experiment-transport-attempt", { ordinal, signature, kind: i.kind, attempt: Number(row.attempts) });
                }
            }, i.delivery, Number(row.quote_deadline));
        };
        if (Number(row.attempts) > 1 && this.p.experiment) {
            const trace = await traceExecution(i.natural, this.p.options.policySha256, async () => ({ phase: "retransmitted", signature: await send() }));
            return trace.signature;
        }
        return send();
    }
}
class LiveExecutor extends LifecycleCore {
    readonly #p: Production;
    readonly #mainnet: MainnetTransport;
    #busy = false;
    #executing = false;
    constructor(p: Production) {
        const transport = new MainnetTransport(p);
        super(p.ledger, transport);
        this.#mainnet = transport;
        this.#p = p;
    }
    protected override beforeRisk() {
        this.#p.authority();
    }
    qualifyEndpoint() {
        return this.#p.rpc.qualifyDelivery(this.#p.options.delivery ?? "rpc");
    }
    observeOpeningPrices(budget: import("./paper-budget.ts").PaperBudget, mints: readonly string[], generation: string) {
        if (!mints.length || mints.length > this.#p.tokens.length || !mints.every(m => this.#p.tokens.includes(m)))
            throw Error("Price request contains an unqualified mint");
        return this.#p.openingPrice.observe(budget, mints, generation);
    }
    async startConfirmedInputs(b: import("./paper-budget.ts").PaperBudget, generation: () => string | undefined, enabled: () => boolean) {
        const p = this.#p;
        if (p.background || b.rpcUrl !== process.env.HELIUS_RPC_URL)
            throw Error("Invalid confirmed observation lease");
        const monitor = new ConfirmedInputs(b, p.addresses, p.nonceAddress ? String(await p.nonceAddress) : undefined, generation, () => !this.#executing && enabled());
        p.background = monitor;
        monitor.start();
        return { stats: monitor.stats, hint: (slot: number, id?: number) => { monitor.hint(slot); if (id && p.raceRoutes && p.experiment)
                monitor.prefetchFees(id, feeKeys(id === 3 ? undefined : id)); }, close: async () => {
                try {
                    await monitor.close();
                }
                finally {
                    p.background = undefined;
                }
            } };
    }
    async prepareFinancialInputs(request: FinancialPreparationRequest, publish: FinancialGraphInput): Promise<FinancialPreparation> {
        if (this.#busy || this.#executing)
            throw new FinancialPreparationUnavailable("Financial owner is busy");
        this.#busy = true;
        const p = this.#p;
        let window: FinancialReadWindow | undefined;
        const ready = () => {
            window?.check();
            p.authority();
            try {
                p.fresh(request);
            }
            catch {
                throw new FinancialPreparationUnavailable("Financial preparation source is stale or outside the qualified scope");
            }
            if (p.ledger.active() || p.ledger.db.prepare("SELECT id FROM pending").get() ||
                p.ledger.db.prepare("SELECT id FROM live_cycles WHERE state!='closed'").get())
                throw new FinancialPreparationUnavailable("Financial owner requires reconciliation");
            if (!p.options.standingAuthorization)
                assertActivationCapacity(p.ledger.db, p.options.activationId, p.options.maxOpportunities ?? 3);
        };
        try {
            ready();
            const cached = p.preparations.lookup(request, p.financialAuthority());
            if (cached)
                return cached;
            const warm = p.background?.take(request.generation, request.sourceSlot);
            const age = Math.min(1500, p.options.maxCandidateAgeMs);
            const observedAtMs = Math.min(request.observedAtMs, warm?.at ?? request.observedAtMs);
            window = new FinancialReadWindow(observedAtMs + age);
            const preparation = { ready, overlap: request.overlap, generation: request.generation, window, warm, wallet: warm?.wallet };
            const input = await p.readFinancialInputs(request, "liquidation", preparation);
            const readValidity = () => p.rpc.read("isBlockhashValid", [input.blockhash, { commitment: "confirmed", minContextSlot: input.firstSlot }], window);
            const planningOnly = p.originChecks.has(input);
            const [raw, valid, height] = await Promise.all([
                preparation.wallet ?? prepareAtConfirmedSlot(() => p.rpc.read("getMultipleAccounts", [p.addresses,
                    { encoding: "base64", commitment: "confirmed", minContextSlot: input.firstSlot }], window), ready, window, "getMultipleAccounts", p.background?.retry(input.firstSlot)),
                planningOnly ? undefined : prepareAtConfirmedSlot(readValidity, ready, window, "isBlockhashValid", p.background?.retry(input.firstSlot)),
                planningOnly ? undefined : p.rpc.read("getBlockHeight", [{ commitment: "confirmed" }], window),
            ]);
            if (!uint(raw?.context?.slot) || raw.context.slot < input.firstSlot || raw.context.slot - input.firstSlot > 32 ||
                (!planningOnly && (!uint(height) || height > input.lastHeight || !validAtOpeningBank(valid, input.firstSlot))))
                throw new FinancialPreparationUnavailable("Stale financial preparation bank or blockhash");
            const portfolio = readPortfolio(raw.value, String(p.payer), String(p.reserve), false, p.tokens);
            if (Object.values(portfolio.inventory).some(n => n !== 0n))
                throw new FinancialPreparationUnavailable("Trading inventory requires reconciliation");
            if (portfolio.payer < amount(p.options.minimumFreeLamports) + BigInt(input.policy.nativeCostAllowanceLamports))
                throw new FinancialPreparationUnavailable("Insufficient initial fee float");
            ready();
            await p.publishFinancialInputs(request, input, publish);
            await publish(0, p.actorInput(portfolio), raw.context.slot);
            ready();
            return p.preparations.issue({ ...request, observedAtMs }, p.financialAuthority(), input, input, warm ? age : p.options.maxCandidateAgeMs, Date.now(), { funds: actorFunds(portfolio, p.tokens, p.options.minimumFreeLamports), risk: availableActorRisk(p.ledger.summary(p.ledger.context.session)), lastHeight: input.lastHeight, policy: input.policy, marks: input.marks, qualified: p.principals(request), branchProfile: p.options.branchProfile, tip: input.tip, ...(input.race && { senderTipReserveLamports: senderTipExposure(input.race.routes) }) });
        }
        catch (error) {
            p.preparations.clear();
            if (error instanceof DOMException && error.name === "AbortError")
                window?.check();
            throw error;
        }
        finally {
            window?.close();
            this.#busy = false;
        }
    }
    protected override unresolved(hash: string, session: string, detail: string) {
        const branch = this.#p.ledger.db.prepare("SELECT 1 FROM live_intents WHERE hash=? AND json_type(body,'$.branchInitialization')='object'").get(hash);
        if (branch)
            this.#p.ledger.halt("Unresolved vault branch transaction: " + detail, session);
    }
    protected override terminal(id: string, phase: string, event?: SettlementEvent) {
        const p = this.#p, db = p.ledger.db, row = db
            .prepare("SELECT message_hash FROM lifecycle WHERE signature=?")
            .get(id)!;
        const i = p.intent(String(row.message_hash)), success = phase === "finalized-success";
        if (phase === "finalized-error" && event) {
            const { meta } = event.receipt;
            if (BigInt(meta.fee) > BigInt(i.policy.nativeCostAllowanceLamports - i.tip - (i.race ? senderTipExposure(i.race.routes) : 0)) ||
                BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]) !== BigInt(meta.fee))
                p.ledger.halt("Failed transaction exceeded its signed fee or payer debit");
        }
        if (i.kind === "liquidation" && !success)
            return;
        if (i.kind === "cleanup" && !success) {
            db.prepare("UPDATE live_cycles SET cleanup=?,state='cleanup-failed',attempts=attempts+1 WHERE id=?").run(id, i.cycle);
            if (Number(db.prepare("SELECT attempts FROM live_cycles WHERE id=?").get(i.cycle)
                ?.attempts) >= 2)
                p.ledger.halt("Cleanup recovery exhausted");
            return;
        }
        if (!event)
            throw Error("Receipt required");
        const receipt = event.receipt;
        const balance = (side: "preTokenBalances" | "postTokenBalances", idx: number) => {
            const k = receiptKey(receipt, p.addresses[idx]);
            const b = receipt.meta[side].find((t) => t.accountIndex === k);
            if (k < 0 ||
                !b ||
                b.mint !== [...p.tokens, usdc][idx - 2] ||
                b.owner !==
                    (idx === p.tokens.length + 2 ? p.ledger.context.reserve : p.ledger.context.owner) ||
                b.uiTokenAmount.decimals !== referenceDecimals(b.mint) || !/^\d+$/.test(b.uiTokenAmount.amount))
                throw Error("Incomplete owned token receipt");
            return BigInt(b.uiTokenAmount.amount);
        };
        const activeTokens = i.natural.marketId === undefined ? [...liveMints] : marketTokens(referenceMarket(i.natural.marketId)).map(String);
        const inventory = Object.fromEntries(p.tokens.map((mint, idx) => {
            if (!activeTokens.includes(mint))
                return [mint, "0"];
            if (i.kind === "cleanup" && receiptKey(receipt, p.addresses[idx + 2]) < 0) {
                const original = db.prepare("SELECT residuals FROM live_cycles WHERE id=?").get(i.cycle);
                const persisted = JSON.parse(String(original?.residuals));
                if (persisted.inventory?.[mint] !== "0")
                    throw Error("Missing nonzero cleanup account in finalized receipt");
                return [mint, "0"];
            }
            return [mint, String(balance("postTokenBalances", idx + 2))];
        }));
        const post = { wsol: inventory[liveMints[0]], usdc: inventory[usdc], eurc: inventory[eurc], inventory };
        const residual = Object.values(inventory).some((s) => s !== "0");
        const reserveGain = balance("postTokenBalances", p.tokens.length + 2) - balance("preTokenBalances", p.tokens.length + 2);
        const delta = BigInt(receipt.meta.preBalances[0]) -
            BigInt(receipt.meta.postBalances[0]);
        const atomicMicro = (reserveGain * BigInt(event.marks.prices[usdc])) / 1000000n;
        const nativeLimit = BigInt(i.policy.nativeCostAllowanceLamports) +
            BigInt(i.branchInitialization?.lamports ?? 0);
        if (reserveGain <= 0n ||
            delta < 0n || delta > nativeLimit ||
            BigInt(receipt.meta.fee) > BigInt(i.policy.nativeCostAllowanceLamports - i.tip - (i.race ? senderTipExposure(i.race.routes) : 0)) ||
            (i.kind === "liquidation" &&
                atomicMicro <
                    ceil(nativeLimit *
                        BigInt(event.marks.upperPrices!.SOL), 1000000000n) +
                        BigInt(i.policy.minNetMicroUsd + i.policy.sweepAllowanceMicroUsd)))
            p.ledger.halt("Finalized reserve cash or native debit violated settlement limits");
        if (i.kind === "liquidation")
            db.prepare("INSERT INTO live_cycles(id,state,liquidation,residuals) VALUES(?,?,?,?)").run(i.cycle, residual ? "needs-cleanup" : "closed", id, JSON.stringify(post));
        else {
            db.prepare("UPDATE live_cycles SET cleanup=?,state=?,residuals=?,attempts=attempts+1 WHERE id=?").run(id, residual ? "paused-inventory" : "closed", JSON.stringify(post), i.cycle);
            if (residual)
                p.ledger.halt("Finalized cleanup left residual trading inventory");
        }
    }
    async #prepare(c: LiveCandidate, kind: Intent["kind"], cycle: string) {
        const intent = startExecutionSpan("blockhashMarksAndBid");
        const p = this.#p;
        const i: Intent = await p.newIntent(c, kind, cycle);
        intent();
        p.gate(i);
        const measured = await p.collect(i);
        i.swapVenues = swapVenues(measured.inspected.programs);
        recordDependency(measured.review.dependencySha256);
        const stats = p.ledger.summary(p.ledger.context.session);
        const cost = ceil(measured.nativeCost * 101n, 100n), downside = ceil(measured.downside * 101n, 100n);
        if (stats.sessionSpend + cost > pilot.spend ||
            stats.daySpend + cost > pilot.spend ||
            downside - stats.pnl - stats.inventory > pilot.loss ||
            stats.drawdown + downside > pilot.drawdown ||
            stats.adverse + downside > pilot.burst)
            throw new PilotSizeDeclined("Simulated exposure exceeds available risk headroom");
        return { i: { ...i, ...(measured.branchInitialization && { branchInitialization: measured.branchInitialization }) }, measured };
    }
    async #cycle(c: LiveCandidate) {
        const p = this.#p;
        p.fresh(c);
        const vault = String(borrowPda.getVaultState(c.marketId ?? 3, "main"));
        const a = await p.rpc.read("getAccountInfo", [
            vault,
            {
                encoding: "base64",
                commitment: "confirmed",
                minContextSlot: c.sourceSlot,
            },
        ]);
        if (a?.value?.owner !== "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi" ||
            a.value.executable ||
            !a.value.data?.[0])
            throw Error("Invalid liquidation state identity");
        return (c.marketId === undefined ? "sol-eurc" : "vault-" + c.marketId) + "/" + sha256(Buffer.from(a.value.data[0], "base64"));
    }
    async assess(c: LiveCandidate) {
        const { i, measured: m } = await this.#prepare(c, "liquidation", await this.#cycle(c));
        return {
            route: c.route,
            slot: m.review.slot,
            opportunity: i.opportunity,
            policySha256: m.review.policySha256,
            messageSha256: m.review.messageSha256,
            principal: c.principal,
            protectedReserveUsdcUnits: String(m.minReserve),
            simulatedReserveUsdcUnits: String(m.received),
            feeAndTipMicroUsd: String(m.feeAndTipMicroUsd),
            programOwnedBranchLamports: m.branchInitialization?.lamports ?? "0",
            totalNativeCostMicroUsd: String(m.nativeCost),
            maxDownsideMicroUsd: String(m.downside),
            delivery: i.delivery,
        };
    }
    async execute(c: LiveCandidate) {
        if (this.#busy || this.#executing)
            throw new FinancialPreparationUnavailable("Financial owner is busy");
        const { actorPlan, observerTrace, validateObservedState, preparedCapture, discoveryTerms, publishFinancialInput, financialPreparation, ...financial } = c;
        verifyActorHandoff(financialPreparation, actorPlan);
        this.#executing = true;
        this.#p.background?.invalidate();
        try {
            return await traceExecution(c, this.#p.options.policySha256, () => this.#execute(financial));
        }
        finally {
            this.#p.preparations.clear();
            this.#executing = false;
        }
    }
    async #execute(c: LiveCandidate) {
        this.#p.authority();
        requireObservedState();
        const offers = this.#p.principals(c);
        if (!offers?.includes(c.principal) ||
            offers.length > 16 ||
            offers.some((p) => amount(p) === 0n))
            throw Error("Principal lacks exact-size qualification");
        const sizes = [...new Set(offers.map((v) => amount(v)))]
            .filter((v) => v <= amount(c.principal))
            .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        const cycleRead = startExecutionSpan("cycleIdentity");
        const cycle = await this.#cycle(c);
        cycleRead();
        for (const p of sizes) {
            try {
                const result = await this.#admit({ ...c, principal: String(p) }, "liquidation", cycle);
                return { ...result, principal: String(p) };
            }
            catch (e) {
                if (!(e instanceof PilotSizeDeclined))
                    throw e;
            }
        }
        throw new PilotSizeDeclined("No qualifying size fits current risk headroom");
    }
    async cleanup() {
        const p = this.#p, c = p.ledger.db
            .prepare("SELECT c.id,i.body FROM live_cycles c JOIN lifecycle l ON l.signature=c.liquidation JOIN live_intents i ON i.hash=l.message_hash WHERE c.state IN ('needs-cleanup','cleanup-failed')")
            .get();
        if (!c)
            return null;
        const origin: Intent = JSON.parse(String(c.body));
        const slot = await p.rpc.read("getSlot", [{ commitment: "confirmed" }]);
        const candidate = {
            route: origin.natural.route, marketId: origin.natural.marketId,
            principal: "0",
            sourceSlot: slot,
            observedAtMs: Date.now(),
        };
        return traceExecution(candidate, p.options.policySha256, () => this.#admit(candidate, "cleanup", String(c.id)));
    }
    #raceSigner(i: Intent, m: ReviewData, candidate: Candidate): SenderRaceSigner {
        const p = this.#p, race = i.race!, owner = kit.address(String(p.payer));
        const authorize = () => {
            p.authority();
            p.fresh(i.natural);
            requireObservedState();
            if (existsSync("/etc/jupiter-challenger-role") || p.ledger.active() || Date.now() > candidate.quoteExpiresAtMs)
                throw Error("Sender dispatch authority expired");
        };
        if (!p.raceSend || !m.raceEffects || i.kind !== "liquidation" || i.tip !== 0 ||
            JSON.stringify(race.routes) !== JSON.stringify(p.raceRoutes))
            throw Error("Missing sender cohort review");
        const permits = new Map<string, {
            done: boolean;
            failed: boolean;
            promise: Promise<void>;
        }>();
        return { address: owner, account: race.account, nonce: race.nonce, authorize,
            signVariants: async (tx) => {
                if (!Buffer.from(tx.messageBytes).equals(Buffer.from(m.inspected.tx.messageBytes)))
                    throw Error("Changed sender candidate");
                p.gate(i);
                return signSenderRaceReviewed(m.inspected, owner, race.nonce as kit.Nonce, race.routes, p.options.signerCredentialPath, authorize);
            },
            reviewVariants: async (wires) => {
                for (const route of race.routes) {
                    if (route === "jito" || route === "astralane")
                        continue;
                    const permit = { done: false, failed: false, promise: Promise.resolve() };
                    permit.promise = providerTurn(route === "jet" ? "triton" : "sender", candidate.quoteExpiresAtMs, "delivery", "sendTransaction")
                        .then(() => { permit.done = true; }, () => { permit.done = true; permit.failed = true; });
                    permits.set(route, permit);
                }
                const check = async ({ wire, route }: RaceWire) => {
                    const tx = kit.getTransactionDecoder().decode(wire);
                    const msg = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
                    if (msg.version !== 1)
                        throw Error("Unexpected sender message");
                    const sim = await p.sim(Buffer.from(wire).toString("base64"), m.review.slot, true, i.branchInitialization?.address);
                    const v = sim.value;
                    if (!uint(v.unitsConsumed) || !v.unitsConsumed || v.unitsConsumed > i.policy.computeUnitLimit ||
                        !uint(v.loadedAccountsDataSize) || !v.loadedAccountsDataSize || v.loadedAccountsDataSize > i.policy.loadedAccountsDataSizeLimit ||
                        !Array.isArray(v.innerInstructions) || msg.numInstructions + v.innerInstructions.reduce((n: number, g: any) => n + g.instructions.length, 0) > i.policy.maxTrace)
                        throw Error("Signed sender exceeds simulated resources");
                    return raceEffectDigest(v, msg.staticAccounts, m.inspected.message.numInstructions, true, senderVariantTip(route));
                };
                const first = kit.getTransactionDecoder().decode(wires[0].wire);
                const [fresh, effects, fee] = await Promise.all([p.collect(i, m.wire, m.preparedMarket), Promise.all(wires.map(check)),
                    p.rpc.read("getFeeForMessage", [Buffer.from(first.messageBytes).toString("base64"), { commitment: "confirmed", minContextSlot: m.review.slot }])]);
                if (!uint(fee.value) || fee.value + senderTipExposure(race.routes) !== i.policy.nativeCostAllowanceLamports ||
                    fresh.nativeCost > candidate.maxSpendMicroUsd || fresh.downside > candidate.maxDownsideMicroUsd ||
                    !fresh.raceEffects || effects.some(x => x !== fresh.raceEffects))
                    throw Error("Signed sender effects or exposure changed");
                authorize();
                return fresh.review;
            },
            claim: signature => {
                p.gate(i);
                const ordinal = p.experiment!.claim(signature, i.kind, 1);
                recordExperimentSubmission(ordinal, signature, i.kind, 1);
                executionMilestone("swap-venue-attempt", { signature, attempt: 1, kind: i.kind, market: i.natural.marketId ?? 3,
                    opportunity: i.opportunity, swapVenues: i.swapVenues, sender: race.routes.join("|"), ordinal });
            },
            send: async (route, wire, signature) => {
                const permit = permits.get(route);
                if (permit && !permit.done) {
                    await permit.promise;
                    authorize();
                }
                if (permit?.failed)
                    throw Error("Sender provider permit unavailable");
                recordDispatchBoundary("fetchHandoff");
                return p.raceSend!(route, wire, signature, i.firstSlot);
            },
        };
    }
    async #admit(c: LiveCandidate, kind: Intent["kind"], cycle: string) {
        const p = this.#p;
        if (this.#busy)
            throw Error("Executor is busy");
        this.#busy = true;
        try {
            p.authority();
            await withoutFinancialInputPublisher(() => this.recoverAll());
            if (p.ledger.active() ||
                p.ledger.db.prepare("SELECT id FROM pending").get())
                throw Error("Halt or reconciliation required");
            const { i, measured: m } = await this.#prepare(c, kind, cycle);
            const cost = ceil(m.nativeCost * 101n, 100n), downside = ceil(m.downside * 101n, 100n);
            const candidate: Candidate = {
                opportunity: i.opportunity,
                unsignedWire: m.wire,
                blockhash: i.blockhash,
                lastValidBlockHeight: i.lastHeight,
                blockhashStartSlot: i.firstSlot,
                quoteExpiresAtMs: c.observedAtMs + p.options.maxCandidateAgeMs,
                policySha256: p.options.policySha256,
                dependencySha256: m.review.dependencySha256,
                maxSpendMicroUsd: cost,
                maxDownsideMicroUsd: downside,
            };
            const durableIntent = startExecutionSpan("persistIntent");
            p.ledger.atomic(() => {
                p.gate(i);
                const prior = p.ledger.db
                    .prepare("SELECT body FROM live_intents WHERE hash=?")
                    .get(m.review.messageSha256);
                if (prior && prior.body !== JSON.stringify(i))
                    throw Error("Conflicting durable intent");
                p.ledger.db
                    .prepare("INSERT OR IGNORE INTO live_intents VALUES (?,?,?,?,?,?,?)")
                    .run(m.review.messageSha256, i.activation, i.kind, i.cycle, JSON.stringify(i), String(cost), String(downside));
            });
            durableIntent();
            this.#mainnet.initialReview = m;
            if (m.preparedMarket)
                this.#mainnet.signedPlan = { hash: m.review.messageSha256, plan: m.preparedMarket };
            const signed = await this.reserveSigned(candidate, i.race ? this.#raceSigner(i, m, candidate) : {
                address: kit.address(p.ledger.context.owner),
                sign: (tx) => signReviewed(tx, p.ledger.context.owner, m.inspected, p.options.signerCredentialPath, () => {
                    p.authority();
                    p.gate(i);
                    p.fresh(c);
                    requireObservedState();
                }),
            });
            return { signature: signed.signature, phase: await signed.dispatchFreshSigned() };
        }
        finally {
            this.#mainnet.initialReview = undefined;
            this.#mainnet.signedPlan = undefined;
            this.#busy = false;
        }
    }
    status() {
        const p = this.#p;
        return {
            ...(p.experiment && { submissionExperiment: { used: p.experiment.used, limit: submissionLimit } }),
            halt: p.ledger.active() ?? null,
            pending: p.ledger.db
                .prepare("SELECT id,session,cost,downside FROM pending")
                .all(),
            intents: p.ledger.db
                .prepare("SELECT l.signature,l.opportunity,l.phase,l.attempts,l.terminal,i.activation,i.kind FROM lifecycle l JOIN live_intents i ON i.hash=l.message_hash ORDER BY l.rowid DESC LIMIT 100")
                .all(),
            cycles: p.ledger.db
                .prepare("SELECT * FROM live_cycles ORDER BY rowid DESC LIMIT 100")
                .all(),
            risk: p.ledger.summary(p.ledger.context.session),
        };
    }
}
export function createLiveExecutor(ledger: Ledger, options: LiveOptions) {
    return new LiveExecutor(new Production(ledger, options));
}
