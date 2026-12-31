import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ShadowCapture } from "./shadow-bank.ts";
import type { FinancialPreparation } from "./financial-preparation.ts";
export type ObserverTrace = {
    traceId: string;
    episodeId: string;
    ingressMonoMs: number;
    handoffMonoMs: number;
    dependencyFingerprint: string;
    sourceSlot: number;
    marketId: number;
    spansMs: Record<string, number>;
    stream?: {
        source: "native-completed" | "confirmed-accountSubscribe";
        generation: string | number;
    } | null;
};
type DiscoveryTerms = import("./market-composite.ts").DiscoveryTerms;
export type FinancialGraphInput = (category: 0 | 1 | 2 | 5, value: unknown, sourceSlot: number) => Promise<void>;
type Header = {
    discoveryTerms?: DiscoveryTerms;
    route: string;
    marketId?: number;
    sourceSlot: number;
    principal: string;
    actorPlan?: import("./actor-market-plan.ts").ActorPlan;
    observerTrace?: ObserverTrace;
    validateObservedState?: () => boolean;
    preparedCapture?: ShadowCapture;
    publishFinancialInput?: FinancialGraphInput;
    financialPreparation?: FinancialPreparation;
};
type Span = {
    stage: string;
    startMs: number;
    endMs: number;
};
type Recording = {
    experiment?: {
        ordinal: number;
        signature: string;
        kind: string;
        attempt: number;
    };
    start: number;
    spans: Span[];
    omittedSpans: number;
    dispatch?: number;
    fetchHandoff?: number;
    bodySent?: number;
    fingerprint?: string;
    rpcSpans: number;
    totals: Record<string, {
        count: number;
        sumMs: number;
    }>;
};
const active = new AsyncLocalStorage<{
    actorPlan?: Header["actorPlan"];
    record?: Recording;
    terms?: DiscoveryTerms;
    validate?: () => boolean;
    capture?: ShadowCapture;
    publishFinancialInput?: FinancialGraphInput;
    financialPreparation?: FinancialPreparation;
    financialGeneration?: string;
}>();
const events = channel("jupiter.execution.latency");
export function recordExperimentSubmission(ordinal: number, signature: string, kind: string, attempt: number) {
    const record = active.getStore()?.record;
    if (record)
        record.experiment = { ordinal, signature, kind, attempt };
}
const milestoneIds = new AsyncLocalStorage<string>();
const milestones = channel("jupiter.execution.milestone");
export function executionMilestone(stage: string, fields: Record<string, unknown>) {
    if (milestones.hasSubscribers)
        milestones.publish({ schema: 3, at: new Date().toISOString(), monoNs: String(process.hrtime.bigint()),
            traceId: milestoneIds.getStore() ?? null, stage, ...fields });
}
const noop = () => { };
const requestPurpose = new AsyncLocalStorage<string>();
export function withRequestPurpose<T>(purpose: string, work: () => T): T {
    return requestPurpose.run(purpose, work);
}
export function currentRequestPurpose() { return requestPurpose.getStore() ?? "other"; }
export function startExecutionSpan(stage: string) {
    const rec = active.getStore()?.record;
    if (!rec)
        return noop;
    const startMs = performance.now() - rec.start;
    return () => {
        const endMs = performance.now() - rec.start;
        const total = rec.totals[stage] ??= { count: 0, sumMs: 0 };
        total.count++;
        total.sumMs += endMs - startMs;
        if (stage.startsWith("rpc.") && ++rec.rpcSpans > 80) {
            rec.omittedSpans++;
            return;
        }
        if (rec.spans.length < 192)
            rec.spans.push({ stage, startMs, endMs });
        else
            rec.omittedSpans++;
    };
}
export function recordDispatchBoundary(boundary: "journalClaimed" | "fetchHandoff") {
    const rec = active.getStore()?.record;
    if (rec && boundary === "fetchHandoff")
        rec.fetchHandoff ??= performance.now() - rec.start;
    else if (rec)
        rec.dispatch ??= performance.now() - rec.start;
}
const transport = new AsyncLocalStorage<Recording>();
const deliveries = new WeakMap<object, Recording>();
channel("undici:request:create").subscribe(msg => {
    const rec = transport.getStore();
    if (rec)
        deliveries.set((msg as {
            request: object;
        }).request, rec);
});
channel("undici:request:bodySent").subscribe(msg => {
    const rec = deliveries.get((msg as {
        request: object;
    }).request);
    if (rec)
        rec.bodySent ??= performance.now() - rec.start;
});
export function traceDelivery<T>(send: () => T) {
    const rec = active.getStore()?.record;
    return rec ? transport.run(rec, send) : send();
}
export function recordDependency(fingerprint: string) {
    const rec = active.getStore()?.record;
    if (rec)
        rec.fingerprint = fingerprint;
}
export function requireObservedState() {
    const valid = active.getStore()?.validate;
    if (valid && !valid())
        throw Error("Observer dependency version changed");
}
export function observedActorPlan() { return active.getStore()?.actorPlan; }
export function financialInputPublisher() { return active.getStore()?.publishFinancialInput; }
export function observedFinancialPreparation() { return active.getStore()?.financialPreparation; }
export function observedFinancialGeneration() { return active.getStore()?.financialGeneration; }
export function withoutFinancialInputPublisher<T>(work: () => T): T {
    const context = active.getStore();
    return context && (context.publishFinancialInput || context.financialPreparation) ?
        active.run({ ...context, publishFinancialInput: undefined, financialPreparation: undefined, financialGeneration: undefined }, work) : work();
}
export class FinancialGraphChanged extends Error {
}
export function observedDiscoveryTerms() {
    const ctx = active.getStore();
    return ctx?.validate?.() ? ctx.terms : undefined;
}
export function observedPlannerCapture() {
    const context = active.getStore();
    if (context?.validate && context.validate())
        return context.capture;
}
export async function traceExecution<T extends {
    phase: string;
}>(c: Header, policy: string, run: () => Promise<T>) {
    if (!events.hasSubscribers && !c.actorPlan && !c.validateObservedState && !c.financialPreparation && !c.publishFinancialInput)
        return run();
    const rec = events.hasSubscribers ? { start: performance.now(), spans: [], omittedSpans: 0, rpcSpans: 0, totals: {} } as Recording : undefined;
    const traceId = c.observerTrace?.traceId ?? randomUUID();
    let outcome = "exception";
    try {
        const value = await active.run({ actorPlan: c.actorPlan, record: rec, terms: c.discoveryTerms, validate: c.validateObservedState, capture: c.preparedCapture,
            publishFinancialInput: c.publishFinancialInput, financialPreparation: c.financialPreparation,
            financialGeneration: c.observerTrace?.stream?.source === "native-completed" &&
                typeof c.observerTrace.stream.generation === "string" ? c.observerTrace.stream.generation : undefined }, () => milestoneIds.run(traceId, run));
        outcome = value.phase;
        return value;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/stale|expired|deadline|dependency version changed/i.test(message))
            outcome = "stale";
        else if (/budget|headroom|cap reached|qualif|fenced/i.test(message))
            outcome = "policy-declined";
        else if (/unavailable|HTTP|timeout/i.test(message))
            outcome = "infrastructure-error";
        throw error;
    }
    finally {
        if (rec) {
            const observer = c.observerTrace;
            const ingress = observer && Number.isFinite(observer.ingressMonoMs) &&
                observer.ingressMonoMs <= rec.start && observer.ingressMonoMs <= observer.handoffMonoMs &&
                observer.handoffMonoMs <= rec.start ? observer.ingressMonoMs : undefined;
            events.publish({ schema: 2, at: new Date().toISOString(), traceId, ...(rec.experiment && { experiment: rec.experiment }),
                episodeId: observer?.episodeId ?? null, observer: observer ?? null, route: c.route, marketId: c.marketId ?? 3,
                sourceSlot: c.sourceSlot, principal: c.principal, policySha256: policy, dependencyFingerprint: rec.fingerprint ?? null,
                outcome, spans: rec.spans, stageTotals: rec.totals, omittedSpans: rec.omittedSpans,
                elapsedMs: performance.now() - rec.start, handoffToDispatchMs: rec.dispatch ?? null,
                handoffToFetchMs: rec.fetchHandoff ?? null, handoffToClientBodySentMs: rec.bodySent ?? null,
                ingressToClientBodySentMs: ingress !== undefined && rec.bodySent !== undefined ? rec.start - ingress + rec.bodySent : null,
                ingressToDispatchMs: ingress !== undefined && rec.dispatch !== undefined ? rec.start - ingress + rec.dispatch : null });
        }
    }
}
