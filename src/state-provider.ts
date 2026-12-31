import type { VaultChanges } from "./changes.ts";
import type { MirrorIngress } from "./mirror-ingress.ts";
import type { ShadowCapture } from "./shadow-bank.ts";
import type { FrozenWrites } from "./shadow-state.ts";
type NativeLease = NonNullable<ReturnType<MirrorIngress["take"]>>;
type Watch = Pick<VaultChanges, "watchCandidate" | "candidateReady" | "candidateCovered" | "covers" | "writes">;
type Capture = (keys: string[], minSlot: number) => Promise<ShadowCapture>;
type Timer = <T>(name: string, work: () => Promise<T>) => Promise<T>;
type Request = {
    market: number;
    keys: string[];
    minSlot: number;
    maxAgeMs: number;
    deadline: number;
    health?: () => boolean;
    signal?: AbortSignal;
    elapsed: Timer;
};
export type ViewLease = {
    snapshot: ShadowCapture;
    generation: string | number;
    valid: () => boolean;
    native?: NativeLease;
    legacy?: FrozenWrites;
    recheck: () => Promise<ShadowCapture | undefined>;
};
type Miss = {
    status: "SourceUnavailable" | "Stale" | "NeedsAccounts" | "PendingRelevantWrites";
    keys?: string[];
};
type Admission = {
    status: "Ready";
    lease: ViewLease;
} | Miss;
type Source = {
    kind: "native-primary";
    mirror: Pick<MirrorIngress, "acquire">;
} | {
    kind: "legacy-confirmed";
    watch: Watch;
    read: Capture;
    programs: ReadonlySet<string>;
    requireCoverage: boolean;
    advisory?: Pick<MirrorIngress, "take">;
};
export class StateProvider {
    private closed = false;
    private readonly source: Source;
    constructor(source: Source) { this.source = source; }
    releaseWatch() {
        if (this.source.kind === "legacy-confirmed" && this.source.requireCoverage)
            this.source.watch.watchCandidate([]);
    }
    close() { this.closed = true; this.releaseWatch(); }
    async acquire(q: Request): Promise<Admission> {
        const source = this.source;
        const available = () => !this.closed && !q.signal?.aborted && Date.now() < q.deadline;
        if (!available())
            return { status: "SourceUnavailable" };
        if (source.kind === "native-primary") {
            const admission = source.mirror.acquire(q.keys, q.minSlot, q.maxAgeMs, { market: q.market, stage: 8 });
            if (admission.status !== "Ready")
                return admission;
            if (!q.health?.())
                return { status: "Stale" };
            const native = admission.lease;
            const valid = () => available() && native.valid() && q.health!();
            return { status: "Ready", lease: { snapshot: native.snapshot, generation: native.generation, native, valid,
                    recheck: async () => valid() ? native.snapshot : undefined } };
        }
        const { watch } = source;
        let epoch: number | undefined, frozen: FrozenWrites | undefined, min = q.minSlot;
        if (source.requireCoverage) {
            const keys = [...new Set([...q.keys, ...source.programs])].filter(k => !k.startsWith("Sysvar"));
            epoch = watch.watchCandidate(keys, q.market);
            const acknowledged = await q.elapsed("subscriptionReady", () => watch.candidateReady(epoch!, Math.min(q.deadline, Date.now() + 3000), q.signal));
            if (!available() || !acknowledged || !watch.covers(q.market))
                return { status: "SourceUnavailable" };
            frozen = watch.writes.freeze(keys);
            min = Math.max(min, frozen.minSlot);
        }
        const hint = q.market === 3 ? undefined : source.advisory?.take(q.keys, min, q.maxAgeMs);
        const valid = () => available() && (!hint || hint.valid()) &&
            (!frozen || (watch.covers(q.market) && watch.candidateCovered(epoch) && watch.writes.current(frozen)));
        const snapshot = hint?.snapshot ?? await q.elapsed("candidateCapture", () => source.read(q.keys, min));
        if (!valid())
            return { status: "Stale" };
        return { status: "Ready", lease: { snapshot, legacy: frozen, native: hint, generation: watch.writes.generation, valid,
                recheck: async () => {
                    if (!valid())
                        return;
                    const fresh = await q.elapsed("revalidationCapture", () => source.read(q.keys, snapshot.slot));
                    return valid() ? fresh : undefined;
                } } };
    }
}
