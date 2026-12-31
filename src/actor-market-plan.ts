import { reviewedTip } from "./tip-recipients.ts";
import { compileActorRoute, prepareScopedModule } from "./actor-scoped-compiler.ts";
import { type NativeQuote, actorQuote, prepareQuoteModule } from "./actor-quote.ts";
import { actorLiquidation, actorMarketGetter, prepareLiquidationKernels } from "./actor-liquidation.ts";
import { buildActorFlashloan, prepareFlashKernel, type ActorFlashloan } from "./actor-flashloan.ts";
import { actorSemanticStamp, consumeActorRoute, retainActorRoute } from "./actor-semantic-cache.ts";
import { ActorNativeViews } from "./actor-native-views.ts";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { canPlanAhead, type FinancialPreparation } from "./financial-preparation.ts";
import { prepareEurcInstructions, eurcReserveUnits } from "./eurc-composite.ts";
import { compileProtected } from "./composite.ts";
import { channel } from "node:diagnostics_channel";
import { loadCompositePolicy, type CompositePolicy } from "./composite-policy.ts";
import { captureFingerprint } from "./shadow-state.ts";
import { actorFunds, actorEconomics, maxUnspentUsdc, solUsdcInventoryFloor } from "./actor-economics.ts";
import { readPortfolio } from "./live-valuation.ts";
import { type FixtureBank, CLOCK, MissingPlanningAccount, UnsupportedPlanningCapability, UnsupportedPlanningRpc } from "./fixture-bank.ts";
import { buildMarketAtomic } from "./market-composite.ts";
import { buildMarketRepayment, repaymentPath } from "./market-repayment.ts";
import { referenceMarket } from "./market-registry.ts";
import { liveMeteoraEnabled } from "./live-meteora.ts";
import { readMarketState } from "./market-state.ts";
import { planDigest, routeFor, termsFor } from "./prepared-opportunity.ts";
import { assessHealth, withCandidateCapture, type ShadowCapture } from "./shadow-bank.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import { actorAdmission, sourceActorProfile } from "./source-actor.ts";
export function prepareActorWorker() {
    prepareLiquidationKernels();
    prepareFlashKernel();
    prepareQuoteModule();
    prepareScopedModule();
}
export function eurcPlanTerms(t: Awaited<ReturnType<typeof prepareEurcInstructions>>) {
    return { principal: String(t.principal), debtUsed: String(t.bounds.observedDebt), flashFee: String(t.loanFee),
        reserveUsdcFloor: String(t.surplus), minimumSeized: String(t.bounds.collectibleSol),
        collateralPerDebt: String(t.bounds.minColPerDebt), maximumCollateralIn: String(t.bounds.maximumSol),
        maximumUsdc: String(t.bounds.maximumUsdc), guaranteedUnused: String(t.bounds.guaranteedUnused),
        branch: t.branch ? { address: t.branch.address, branchId: t.branch.branchId, rentLamports: String(t.branch.rentLamports) } : null };
}
type Layout = import("./actor-liquidation.ts").LayoutPrediction;
type RouteArgs = {
    payer: PublicKey;
    reserve: PublicKey;
    marketId: number;
    principal: bigint;
    marks: Parameters<typeof eurcReserveUnits>[1];
    policy: CompositePolicy;
    branchProfile?: typeof import("./eurc-branch.ts").branchProfileId;
    tip?: number;
    bh: {
        blockhash: string;
        lastValidBlockHeight: number;
    };
    experimental?: boolean;
    layout?: Layout;
    maxUnusedUsdc?: bigint;
    record?: (p: Layout) => void;
    quote?: NativeQuote;
    proposal?: import("./market-composite.ts").DiscoveryTerms;
};
async function buildUnsignedRoute(bank: FixtureBank, capture: ShadowCapture, args: RouteArgs) {
    const { payer, reserve, marketId, principal, marks, policy, bh, quote } = args, m = referenceMarket(marketId);
    const actorLoan: ActorFlashloan = (mint, amount) => buildActorFlashloan(capture.rows, marketId, payer, mint, amount);
    const viewHash = bank.vm.latestBlockhash();
    const state = await readMarketState(bank.connection, m, payer, capture.slot, viewHash, actorMarketGetter, args.experimental);
    const layout = actorLiquidation(capture.rows, m, payer, principal, state.oracleRate, address => bank.missingDependency(address), args.layout, args.record);
    if (marketId === 3) {
        const trade = await prepareEurcInstructions(bank.connection, { signer: payer, reserve, minSlot: capture.slot,
            principal, marks, policy, branchProfile: args.branchProfile,
            tip: args.tip ? { recipient: new PublicKey(reviewedTip("helius")), lamports: BigInt(args.tip) } : undefined }, bank, actorLoan, layout, quote);
        const actual = compileProtected(trade.ixs, payer, bh, policy);
        return { status: "built" as const, tx: actual.tx, terms: eurcPlanTerms(trade) };
    }
    const build = (proposal?: RouteArgs["proposal"]) => buildMarketAtomic(bank.connection, m, payer, reserve, state.poolBank, state.threshold, principal, rent => eurcReserveUnits(policy, marks, rent), bh, policy, bank, undefined, proposal, actorLoan, layout, quote, undefined, undefined, args.maxUnusedUsdc);
    const expected = args.proposal;
    async function verifyAndBuild() {
        if (!expected || !quote)
            return build(expected);
        const { discover } = await import("./discovery.ts");
        const [verification, construction] = await Promise.allSettled([
            discover(bank.connection, marketId, capture.slot, payer, principal, undefined, () => { }, undefined, viewHash, layout),
            build(expected),
        ]);
        if (verification.status === "rejected")
            throw verification.reason;
        const proof = verification.value;
        if (construction.status === "rejected" || proof.status !== "discoveryOnly" || proof.simulationSlot !== capture.slot ||
            proof.result?.[0] !== expected.collateral || proof.result?.[1] !== expected.debt || expected.bindThreshold)
            return build();
        const attempt = construction.value;
        if (attempt.status !== "built")
            return attempt;
        return { ...attempt, usedProposal: false };
    }
    const trade = await verifyAndBuild();
    if (trade.status !== "built")
        return trade;
    return { status: "built" as const, tx: trade.tx, terms: termsFor(trade, m.id) };
}
export function smallFixedDebt(id: number, debt: bigint) {
    return debt > 0n && ((id === 14 && debt <= 1000n) || ([11, 25, 27, 57].includes(id) && debt <= 100000n));
}
export function lowPriorityDebt(id: number, debt: bigint) {
    return smallFixedDebt(id, debt) || (id === 1 && debt > 0n && debt <= 1000n);
}
export function impossibleRepayment(capture: ShadowCapture, marketId: number, payer: PublicKey, principal: bigint, collateral: bigint, debt: bigint) {
    if (!smallFixedDebt(marketId, debt) || liveMeteoraEnabled(marketId, capture.slot) ||
        collateral <= 0n || debt <= 0n || debt > principal)
        return;
    const market = referenceMarket(marketId);
    try {
        const best = buildMarketRepayment({ slot: capture.slot, accounts: capture.rows }, payer, repaymentPath(market.col, market.debt), principal, 1n, (1n << 64n) - 1n, 3);
        if (best.maximumCollateralIn > collateral)
            return { amount: String(principal), collateral: String(collateral), debt: String(debt), required: String(best.maximumCollateralIn) };
    }
    catch {
        return;
    }
}
export type SizeProbe = {
    status: "zero" | "nonzero" | "unknown" | "repayment-impossible";
    bounds?: NonNullable<ReturnType<typeof impossibleRepayment>>[];
    slot: number;
    principals: string[];
    reason?: string;
};
export async function probeLiquidatableSize(capture: ShadowCapture, marketId: number, owner: string, sizes: readonly string[], view: ResidentViewIdentity): Promise<SizeProbe> {
    const principals: string[] = [];
    const bounds: NonNullable<ReturnType<typeof impossibleRepayment>>[] = [];
    const result = (status: SizeProbe["status"], reason?: string): SizeProbe => ({ status, slot: capture.slot, principals, ...(reason && { reason }) });
    if (view.source !== "native-completed" || !view.bankId || !sizes.length)
        return result("unknown", "invalid-scope");
    return withCandidateCapture(capture, async (bank) => {
        const installed = bank.installedView;
        if (!installed || installed.bankId !== view.bankId || installed.slot !== capture.slot)
            return result("unknown", "uninstalled-bank");
        const missing = new Promise<SizeProbe>(resolve => { bank.onMissingRead = keys => resolve(result("unknown", "missing-account:" + keys[0])); });
        const inspect = async () => {
            const payer = new PublicKey(owner), market = referenceMarket(marketId), bh = bank.vm.latestBlockhash();
            const { h } = await assessHealth(bank, capture, market, true);
            const { discover } = await import("./discovery.ts");
            for (const amount of sizes) {
                const principal = BigInt(amount);
                const layout = actorLiquidation(capture.rows, market, payer, principal, h.rate, address => bank.missingDependency(address));
                const proof = await discover(bank.connection, marketId, capture.slot, payer, principal, undefined, () => { }, undefined, bh, layout);
                if (proof.simulationSlot !== capture.slot || bank.missing.size)
                    return result("unknown", "incomplete-simulation");
                if (proof.status === "discoveryOnly") {
                    if (!proof.result)
                        return result("unknown", "missing-size");
                    const bound = impossibleRepayment(capture, marketId, payer, principal, BigInt(proof.result[0]), BigInt(proof.result[1]));
                    if (!bound)
                        return result("nonzero");
                    bounds.push(bound);
                    principals.push(amount);
                    continue;
                }
                if (proof.status !== "noOpportunity" || proof.result?.[0] !== "0" || proof.result?.[1] !== "0")
                    return result("unknown", proof.status + ":" + JSON.stringify(proof.simulationError));
                principals.push(amount);
            }
            return bounds.length ? { ...result("repayment-impossible"), bounds } : result("zero");
        };
        try {
            return await Promise.race([inspect(), missing]);
        }
        finally {
            bank.onMissingRead = undefined;
        }
    }, view);
}
export type DraftRequest = {
    marketId: number;
    owner: string;
    reserve: string;
    principal: string;
    rate: string;
    marks?: {
        slot: number;
        lower: string;
        solUpper: string;
        debtUpper: string;
    };
    generation: string;
    bankId: string;
    branchProfile?: RouteArgs["branchProfile"];
};
export type MarketDraft = {
    marketId: number;
    generation: string;
    bankId: string;
    slot: number;
    layout?: Layout;
    status: string;
    reason?: string;
    needed?: string[];
    zero?: {
        owner: string;
        reserve: string;
        rate: string;
        principal: string;
        image: string;
    };
    sizing?: {
        terms: import("./market-composite.ts").DiscoveryTerms;
        owner: string;
        image: string;
        flashFee?: string;
    };
    quote?: {
        minimumSeized: string;
        maximumCollateralIn: string;
        reserveUsdcFloor: string;
        rentLamports: string;
    };
};
export function sameZeroPreview(previous: MarketDraft | undefined, r: DraftRequest, capture: ShadowCapture) {
    const z = previous?.zero;
    return !!(previous && z && previous.status === "noOpportunity" && !previous.needed?.length &&
        previous.marketId === r.marketId && previous.generation === r.generation &&
        previous.slot === capture.slot && previous.bankId === r.bankId &&
        z.owner === r.owner && z.reserve === r.reserve && z.rate === r.rate && z.principal === r.principal &&
        z.image === captureFingerprint(capture.rows, capture.slot, r.generation));
}
export async function buildMarketDraft(capture: ShadowCapture, input: DraftRequest): Promise<MarketDraft> {
    const { marketId, generation, bankId } = input;
    const result: MarketDraft = { marketId, generation, bankId, slot: capture.slot, status: "layout-unavailable" };
    const payer = new PublicKey(input.owner), reserve = new PublicKey(input.reserve), principal = BigInt(input.principal);
    const m = referenceMarket(marketId);
    const needed = new Set<string>();
    try {
        const layout = actorLiquidation(capture.rows, m, payer, principal, input.rate, address => needed.add(address), undefined, p => { result.layout = p; });
        layout();
        result.status = "unsigned-liquidation";
        const mark = input.marks;
        return await withCandidateCapture(capture, async (bank) => {
            const missing = new Promise<MarketDraft>(resolve => {
                bank.onMissingRead = addresses => {
                    for (const address of addresses)
                        needed.add(address);
                    resolve({ ...result, status: "draft-needs-accounts", needed: [...needed] });
                };
            });
            const construct = async () => {
                {
                    const { discover } = await import("./discovery.ts");
                    const loan = buildActorFlashloan(capture.rows, marketId, payer, new PublicKey(m.debt), principal);
                    const sim = await discover(bank.connection, marketId, capture.slot, payer, principal, undefined, () => { }, undefined, bank.vm.latestBlockhash(), layout);
                    if (sim.status === "noOpportunity" && sim.result?.[0] === "0" && sim.result[1] === "0" &&
                        sim.simulationSlot === capture.slot && !bank.missing.size && !needed.size) {
                        result.status = "noOpportunity";
                        result.zero = { owner: input.owner, reserve: input.reserve, rate: input.rate, principal: input.principal,
                            image: captureFingerprint(capture.rows, capture.slot, generation) };
                        return result;
                    }
                    if (sim.status === "discoveryOnly" && sim.result && loan.borrowIx && sim.simulationSlot === capture.slot) {
                        result.status = "unsigned-sized";
                        result.sizing = { owner: input.owner, image: captureFingerprint(capture.rows, capture.slot, generation), flashFee: String(loan.feeAmount),
                            terms: { schema: 1, marketId, slot: capture.slot, principal: String(principal),
                                collateral: String(sim.result[0]), debt: String(sim.result[1]), bindThreshold: false } };
                        if (marketId === 1 && lowPriorityDebt(marketId, BigInt(sim.result[1])))
                            return result;
                    }
                    else if (!mark)
                        return { ...result, status: sim.status };
                    if (!mark)
                        return result;
                }
                const marks = { slot: mark.slot, usdcLowerMicroUsd: BigInt(mark.lower), solUpperMicroUsd: BigInt(mark.solUpper), eurcUpperMicroUsd: BigInt(mark.debtUpper) };
                const args: RouteArgs = { payer, reserve, marketId, principal, marks, policy: loadCompositePolicy(), experimental: true,
                    branchProfile: input.branchProfile, bh: { blockhash: bank.vm.latestBlockhash(), lastValidBlockHeight: capture.slot + 150 }, layout: result.layout, proposal: result.sizing?.terms };
                const built = await buildUnsignedRoute(bank, capture, args);
                if (built.status === "built") {
                    const t = built.terms;
                    return { ...result, status: "unsigned-route", quote: { minimumSeized: t.minimumSeized,
                            maximumCollateralIn: t.maximumCollateralIn, reserveUsdcFloor: t.reserveUsdcFloor, rentLamports: t.branch?.rentLamports ?? "0" } };
                }
                return { ...result, status: built.status };
            };
            return Promise.race([construct(), missing]);
        }, { source: "screen-only", generation, bankId });
    }
    catch (error) {
        return { ...result, ...(needed.size && { status: "layout-needs-accounts", needed: [...needed] }),
            reason: error instanceof Error ? error.message.slice(0, 160) : "draft failed" };
    }
}
export type ActorJob = {
    draft?: MarketDraft;
    experimentalMarketDecisions?: boolean;
    lineage?: string;
    actor: Parameters<typeof sourceActorProfile>[0];
    financial: FinancialPreparation;
    dependencies: ReturnType<NonNullable<ReturnType<import("./mirror-ingress.ts").MirrorViews["lease"]>>["dependencyWitness"]>;
    revisions: readonly (string | null)[];
};
export async function prepareActorMarket(capture: ShadowCapture, marketId: number, sizes: readonly string[], view: ResidentViewIdentity, job: ActorJob) {
    const actor = sourceActorProfile(job.actor), token = job.financial, inputs = token.planning;
    const admission = actorAdmission(actor, capture.rows);
    if (admission === "NeedsAccounts")
        return { status: admission, needed: actor.addresses.filter(key => !Object.hasOwn(capture.rows, key)) } as const;
    if (admission !== "Ready")
        return { status: admission } as const;
    if (!inputs?.risk || !inputs.funds || !inputs.qualified?.length || view.source !== "native-completed" || token.generation !== view.generation ||
        (token.marketId ?? 3) !== marketId || token.sourceSlot > capture.slot || (token.firstSlot < capture.slot &&
        !(job.experimentalMarketDecisions && canPlanAhead(token, capture.slot))) ||
        token.owner !== actor.owner || token.reserve !== actor.reserve || Date.now() > token.expiresAtMs)
        return { status: "actorContextUnavailable" } as const;
    const m = referenceMarket(marketId), policy = inputs.policy;
    const marks = { slot: inputs.marks.slot, solUpperMicroUsd: BigInt(inputs.marks.upperPrices.SOL),
        eurcUpperMicroUsd: BigInt(inputs.marks.upperPrices[m.debt]), usdcLowerMicroUsd: BigInt(inputs.marks.prices[actor.mints[1]]) };
    const ceiling = BigInt(policy.principalCapMicroUsd) * 1000000n / marks.eurcUpperMicroUsd;
    const allowed = (marketId === 3 ? inputs.qualified : sizes).map(BigInt)
        .filter(p => p > 0n && p <= ceiling && inputs.qualified!.includes(String(p)));
    const largest = allowed.reduce((best, p) => p > best ? p : best, 0n);
    if (!largest)
        return { status: "noQualifiedSizeBelowMarketCap" } as const;
    const smaller = marketId === 1 ? allowed.reduce((best, p) => p < largest && p > best ? p : best, 0n) : 0n;
    return withCandidateCapture(capture, async (bank) => {
        const installed = bank.installedView, clock = capture.rows[CLOCK];
        if (!installed || !clock || installed.slot !== capture.slot || installed.bankId !== view.bankId ||
            installed.clockSha256 !== createHash("sha256").update(Buffer.from(clock.data[0], "base64")).digest("hex"))
            return { status: "actorRuntimeUnavailable" } as const;
        const missing = new Promise<{
            status: "incompleteClosure";
            needed: string[];
        }>(resolve => {
            bank.onMissingRead = needed => resolve({ status: "incompleteClosure", needed });
        });
        async function construct(principal: bigint, rebuild = false) {
            const payer = new PublicKey(actor.owner), reserve = new PublicKey(actor.reserve);
            const bh = { blockhash: token.blockhash, lastValidBlockHeight: inputs!.lastHeight };
            const draft = rebuild ? undefined : job.draft, sameMarket = !!draft && draft.generation === view.generation && draft.marketId === marketId;
            const sizing = sameMarket && draft.bankId === view.bankId && draft.slot === capture.slot ? draft.sizing : undefined;
            const proposal = sizing && sizing.owner === actor.owner && sizing.terms.principal === String(principal) &&
                sizing.image === captureFingerprint(capture.rows, capture.slot, String(view.generation)) ? sizing.terms : undefined;
            if (draft) {
                const notice = channel("jupiter.actor.early-draft");
                if (notice.hasSubscribers)
                    notice.publish({ marketId, slot: capture.slot, sizingOffered: !!proposal && marketId !== 3 });
            }
            const args: RouteArgs = { payer, reserve, marketId, principal, marks, policy, bh, branchProfile: inputs!.branchProfile,
                maxUnusedUsdc: marketId === 1 ? maxUnspentUsdc(BigInt(inputs!.risk!.downsideMicroUsd), marks.eurcUpperMicroUsd) : undefined,
                tip: inputs!.tip, experimental: job.experimentalMarketDecisions, layout: sameMarket ? draft.layout : undefined, proposal };
            const route = () => buildUnsignedRoute(bank, capture, { ...args, quote: actorQuote(bank, capture, job) });
            const stamp = rebuild || liveMeteoraEnabled(marketId, capture.slot) ? undefined : actorSemanticStamp(job, view, capture, marketId, String(principal));
            const hit = consumeActorRoute(bank, marketId, stamp, job.dependencies.ancestry.projectionParent, capture, job);
            const reads = new ActorNativeViews();
            const select = async () => {
                if (hit)
                    return { status: "built" as const, ...hit.route };
                if (stamp)
                    bank.economicReads = reads;
                try {
                    const built = await route();
                    if (built.status !== "built")
                        return built;
                    return { status: "built" as const, terms: built.terms, message: routeFor(Uint8Array.from(built.tx.messageBytes)) };
                }
                finally {
                    bank.economicReads = undefined;
                }
            };
            const trade = await select();
            if (trade.status !== "built")
                return trade.status === "unspentUsdcExceedsRisk" ?
                    { status: trade.status, unused: trade.unused, limit: trade.limit } as const : { status: trade.status } as const;
            const message = compileActorRoute(bank, capture, job, marketId, trade);
            const accountRows = actor.addresses.map(key => capture.rows[key]).map(a => a && { ...a, lamports: Number(a.lamports) });
            const funds = actorFunds(readPortfolio(accountRows, actor.owner, actor.reserve, false, actor.mints), actor.mints, actor.minimumFreeLamports);
            const economics = actorEconomics(marketId, trade.terms, inputs!.qualified!, funds, inputs!.funds!, policy, inputs!.marks, inputs!.risk!, (inputs!.tip ?? 0) + (inputs!.senderTipReserveLamports ?? 0));
            if (marketId === 1 && smaller > 0n) {
                const floor = solUsdcInventoryFloor(trade.terms, BigInt(economics.unusedPrincipal), marks.solUpperMicroUsd, marks.eurcUpperMicroUsd);
                if (floor > BigInt(economics.residualValueCapMicroUsd))
                    return { status: "minimumInventoryExceedsRisk" as const, minimumMicroUsd: String(floor), limit: economics.residualValueCapMicroUsd };
            }
            if (!hit && !proposal)
                retainActorRoute(bank, marketId, stamp, { terms: trade.terms, message }, reads);
            const lease = installed!;
            const content = { schema: 1 as const, kind: "state-issued-current-bank" as const, marketId,
                authority: { owner: actor.owner, reserve: actor.reserve, activation: token.activation, policySha256: token.policySha256,
                    contextId: token.id, expiresAtMs: token.expiresAtMs }, addresses: actor.addresses, blockhash: bh,
                witness: { installed: lease, lineageId: job.lineage ?? null, dependencies: job.dependencies, revisions: job.revisions, clockBase64: clock!.data[0],
                    absent: Object.keys(capture.rows).filter(k => capture.rows[k] === null).sort(), reusable: false, implicitReads: hit ? "native-views-reexecuted" : "current-bank",
                    preparation: hit ? { kind: "targeted-refresh", views: hit.views, parentBank: hit.parent, parentContent: hit.parentContent } : { kind: "full", views: reads.size, capability: reads.reason ?? (stamp ? "state-issued" : "unissued") } },
                economics, liabilityLimits: inputs!.risk!, time: { captureMs: capture.capturedAt, markMs: inputs!.marks.atMs,
                    markSlot: inputs!.marks.slot, firstFinancialSlot: token.firstSlot, expiresAtMs: token.expiresAtMs },
                terms: trade.terms, route: message };
            return { status: "actorPlanPrepared", output: { ...(marketId === 3 ? { route: "sol-eurc" as const } : { route: "reference-markets" as const, marketId }), sourceSlot: capture.slot,
                    observedAtMs: capture.capturedAt, principal: String(principal), actorPlan: { content, digest: planDigest(content) } } } as const;
        }
        try {
            const first = await Promise.race([construct(largest), missing]);
            if (!smaller || (first.status !== "minimumInventoryExceedsRisk" && first.status !== "unspentUsdcExceedsRisk" &&
                first.status !== "noFundedRepayment"))
                return first;
            if (bank.missing.size || bank.installedView !== installed || Date.now() > token.expiresAtMs)
                return { status: "actorContextUnavailable" } as const;
            const next = await Promise.race([construct(smaller, true), missing]);
            return { ...next, amountRetry: { from: String(largest), to: String(smaller), reason: first.status } };
        }
        catch (error) {
            if (error instanceof MissingPlanningAccount)
                return { status: "incompleteClosure", needed: [error.address] } as const;
            if (error instanceof UnsupportedPlanningCapability)
                return { status: "unsupportedPlanningCapability", reason: error.message } as const;
            if (error instanceof UnsupportedPlanningRpc)
                return { status: "unsupportedPlanningRpc", method: error.method } as const;
            throw error;
        }
    }, view);
}
export type ActorPlan = Extract<Awaited<ReturnType<typeof prepareActorMarket>>, {
    status: "actorPlanPrepared";
}>["output"]["actorPlan"];
const handoffs = channel("jupiter.actor.handoff");
export function actorPlanEvent(stage: "issued" | "consumed" | "unsigned" | "signed", plan: ActorPlan) {
    if (handoffs.hasSubscribers)
        handoffs.publish({ stage, digest: plan.digest, marketId: plan.content.marketId,
            bankId: plan.content.witness.installed.bankId, sourceSlot: plan.content.witness.installed.slot,
            messageSha256: plan.content.route.messageSha256 });
}
const issued = new WeakMap<FinancialPreparation, {
    identity: string;
    valid: () => boolean;
}>();
export function bindIssuedActorPlan(token: FinancialPreparation, plan: ActorPlan, valid: () => boolean) {
    if (!valid() || planDigest(plan.content) !== plan.digest)
        throw Error("Stale or corrupted actor handoff");
    issued.set(token, { identity: plan.digest, valid });
    actorPlanEvent("issued", plan);
}
export function verifyActorHandoff(token: FinancialPreparation | undefined, plan: ActorPlan | undefined) {
    const receipt = token && issued.get(token);
    if (!receipt && !plan)
        return;
    if (!receipt || !plan || plan.digest !== receipt.identity || !receipt.valid() || planDigest(plan.content) !== receipt.identity)
        throw Error("Unissued, stale or substituted actor plan");
    actorPlanEvent("consumed", plan);
}
