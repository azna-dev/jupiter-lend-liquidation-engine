import { createHash } from "node:crypto";
export class PricePreviewQueue<T extends {
    generation: string;
    capture: {
        slot: number;
    };
}> {
    private active?: T;
    private next?: T;
    private complete?: {
        generation: string;
        slot: number;
    };
    private closed = false;
    private running?: Promise<void>;
    private readonly run: (job: T, current: () => boolean) => Promise<void>;
    private readonly failed: (job: T, error: unknown) => void;
    constructor(run: (job: T, current: () => boolean) => Promise<void>, failed: (job: T, error: unknown) => void) {
        this.run = run;
        this.failed = failed;
    }
    private covered(job: T) {
        return this.complete?.generation === job.generation && this.complete.slot >= job.capture.slot;
    }
    completed(generation: string, slot: number) {
        if (this.complete?.generation !== generation || slot > this.complete.slot)
            this.complete = { generation, slot };
        if (this.next && this.covered(this.next))
            this.next = undefined;
    }
    offer(job: T) {
        const latest = this.next ?? this.active;
        if (this.closed || this.covered(job) ||
            (latest?.generation === job.generation && latest.capture.slot >= job.capture.slot))
            return;
        this.next = job;
        if (!this.running)
            this.running = this.drain().finally(() => {
                this.running = undefined;
                const pending = this.next;
                if (pending) {
                    this.next = undefined;
                    this.offer(pending);
                }
            });
    }
    private async drain() {
        while (this.next && !this.closed) {
            const job = this.active = this.next;
            this.next = undefined;
            try {
                await this.run(job, () => !this.closed && !this.next && !this.covered(job));
            }
            catch (error) {
                this.failed(job, error);
            }
            finally {
                this.active = undefined;
            }
        }
    }
    async close() { this.closed = true; this.next = undefined; await this.running; }
}
export function newerDraftExists(current: {
    generation: string;
    slot: number;
} | undefined, generation: string, slot: number) {
    return current?.generation === generation && current.slot > slot;
}
export type CaptureRow = {
    owner: string;
    data: [
        string,
        string
    ];
    lamports: string;
    executable: boolean;
    rentEpoch: string;
    space?: number;
};
export function sameRow(a: CaptureRow | null | undefined, b: CaptureRow | null | undefined) {
    return a === b || (!!a && !!b && a.owner === b.owner && a.lamports === b.lamports &&
        a.executable === b.executable && a.rentEpoch === b.rentEpoch &&
        a.data[1] === b.data[1] && a.data[0] === b.data[0]);
}
export function canPrioritizeDraft(draft: {
    slot: number;
    generation: string;
    bankId: string;
    sizing?: unknown;
} | undefined, slot: number, generation: string, bank: string) {
    return !!draft?.sizing && draft.generation === generation &&
        ((slot === draft.slot && draft.bankId === bank) || (slot > draft.slot && slot - draft.slot <= 32));
}
export function matchesAdmittedScreen(keys: readonly string[], screen: {
    generation: string;
    bank: string;
    capture: {
        slot: number;
        rows: Record<string, CaptureRow | null>;
    };
}, lease: {
    generation: string;
    bankId: string;
    snapshot: {
        slot: number;
        rows: Record<string, CaptureRow | null>;
    };
    valid: () => boolean;
}) {
    return keys.length > 0 && screen.generation === lease.generation && screen.bank === lease.bankId &&
        screen.capture.slot === lease.snapshot.slot && keys.every(key => Object.hasOwn(lease.snapshot.rows, key) &&
        Object.hasOwn(screen.capture.rows, key) && sameRow(screen.capture.rows[key], lease.snapshot.rows[key])) && lease.valid();
}
export function onlyMarketObservationsChanged(first: {
    slot: number;
    rows: Record<string, CaptureRow | null>;
}, latest: {
    slot: number;
    rows: Record<string, CaptureRow | null>;
}, economic: ReadonlySet<string>) {
    if (latest.slot <= first.slot || Object.keys(first.rows).length !== Object.keys(latest.rows).length)
        return false;
    const clock = "SysvarC1ock11111111111111111111111111111111";
    for (const [key, a] of Object.entries(first.rows)) {
        if (!Object.hasOwn(latest.rows, key))
            return false;
        const b = latest.rows[key];
        if (key !== clock && sameRow(a, b))
            continue;
        if (!economic.has(key) || !a || !b || a.executable || b.executable || a.owner !== b.owner ||
            a.lamports !== b.lamports || a.rentEpoch !== b.rentEpoch || a.space !== b.space ||
            a.data[1] !== "base64" || b.data[1] !== "base64" || a.data[0].length !== b.data[0].length)
            return false;
        if (key === clock) {
            const before = Buffer.from(a.data[0], "base64"), after = Buffer.from(b.data[0], "base64");
            if (before.length !== 40 || after.length !== 40 || before.readBigUInt64LE() !== BigInt(first.slot) ||
                after.readBigUInt64LE() !== BigInt(latest.slot) || !before.subarray(8, 32).equals(after.subarray(8, 32)) ||
                after.readBigInt64LE(32) < before.readBigInt64LE(32))
                return false;
        }
    }
    return !!first.rows[clock];
}
export type FrozenWrites = {
    generation: number;
    versions: Map<string, number>;
    minSlot: number;
};
export async function coherentHealthCapture<T extends {
    slot: number;
    rows: Record<string, CaptureRow | null>;
}>(minSlot: number, read: (minSlot: number) => Promise<T>, onMismatch: () => void, canRetry: () => boolean) {
    const clock = "SysvarC1ock11111111111111111111111111111111";
    let snapshot = await read(minSlot);
    for (let attempt = 0;; attempt++) {
        const row = snapshot.rows[clock], bytes = Buffer.from(row?.data[0] ?? "", "base64");
        if (row?.data[1] !== "base64" || bytes.length !== 40)
            throw Error("Missing or malformed confirmed clock");
        if (bytes.readBigUInt64LE() === BigInt(snapshot.slot))
            return { snapshot, retried: attempt > 0 };
        onMismatch();
        if (attempt || !canRetry())
            throw Error("Confirmed clock differs from capture");
        snapshot = await read(snapshot.slot + 1);
    }
}
export class DependencyWrites {
    generation = 0;
    private counters = new Map<string, {
        n: number;
        slot: number;
    }>();
    invalidate() { this.generation++; this.counters.clear(); }
    changed(address: string, slot: number) {
        const old = this.counters.get(address);
        this.counters.set(address, { n: (old?.n ?? 0) + 1, slot: Math.max(slot, old?.slot ?? 0) });
    }
    forget(address: string) { this.counters.delete(address); }
    freeze(keys: readonly string[]): FrozenWrites {
        let minSlot = 0;
        const versions = new Map<string, number>();
        for (const key of keys) {
            const last = this.counters.get(key);
            versions.set(key, last?.n ?? 0);
            if (last)
                minSlot = Math.max(minSlot, last.slot + 1);
        }
        return { generation: this.generation, versions, minSlot };
    }
    current(frozen: FrozenWrites) {
        if (frozen.generation !== this.generation)
            return false;
        for (const [key, version] of frozen.versions)
            if ((this.counters.get(key)?.n ?? 0) !== version)
                return false;
        return true;
    }
}
export function captureFingerprint(rows: Record<string, CaptureRow | null>, slot: number, seal: string) {
    const hash = createHash("sha256");
    hash.update(JSON.stringify([slot, seal]) + "\n");
    for (const key of Object.keys(rows).sort()) {
        const row = rows[key];
        hash.update(JSON.stringify([key, row && [row.owner, row.executable, row.lamports, row.rentEpoch, ...row.data]]) + "\n");
    }
    return hash.digest("hex");
}
export function sameEligibilityInputs(first: {
    slot: number;
    rows: Record<string, CaptureRow | null>;
}, latest: {
    slot: number;
    rows: Record<string, CaptureRow | null>;
}) {
    const clock = "SysvarC1ock11111111111111111111111111111111";
    return first.slot === latest.slot && !!first.rows[clock] &&
        Object.keys(first.rows).length === Object.keys(latest.rows).length &&
        Object.keys(first.rows).every(key => Object.hasOwn(latest.rows, key) && sameRow(first.rows[key], latest.rows[key]));
}
export function graphPreservesEligibility(stages: readonly number[]) {
    return stages.length > 0 && stages.every(stage => Number.isInteger(stage) && stage >= 2 && stage <= 10);
}
export function graphPlanningRevision(generation: string, revisions: readonly bigint[]) {
    if (typeof revisions[8] !== "bigint" || typeof revisions[9] !== "bigint")
        throw Error("Missing economics/message revisions");
    return generation + "/" + revisions[8] + "/" + revisions[9];
}
export type ObserverTrace = {
    traceId: string;
    episodeId: string;
    marketId: number;
    sourceSlot: number;
    ingressMonoMs: number;
    handoffMonoMs: number;
    spansMs: Record<string, number>;
    valuation?: {
        reads: number;
        admittedHits: number;
        admittedMisses: number;
    };
    dependencyFingerprint: string;
    stream: {
        source: "confirmed-accountSubscribe";
        generation: number;
        watchedAccounts: number;
        parentSlot: null;
        writeOrder: "unavailable";
        revisionFingerprint: string;
    } | {
        source: "native-completed";
        generation: string;
        bankId: string;
        sequence: number;
        registry: string;
        watchedAccounts: number;
    } | null;
};
export function revisionFingerprint(frozen: FrozenWrites) {
    return createHash("sha256").update(JSON.stringify([frozen.generation, frozen.minSlot,
        [...frozen.versions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)])).digest("hex");
}
export function draftNetMicroUsd(draft: import("./actor-market-plan.ts").MarketDraft, prices: ReturnType<typeof import("./prepared-marks.ts").marketPrice>, market: {
    collateralDecimals: number;
    debtDecimals: number;
}, policy: Pick<import("./composite-policy.ts").CompositePolicy, "nativeCostAllowanceLamports" | "sweepAllowanceMicroUsd" | "slippageBps">) {
    if (!draft.sizing || !prices)
        return;
    const { quote, sizing } = draft;
    const cost = (BigInt(policy.nativeCostAllowanceLamports) + BigInt(quote?.rentLamports ?? 0)) * BigInt(prices.solUpper);
    const overhead = (cost + 999999999n) / 1000000000n + BigInt(policy.sweepAllowanceMicroUsd);
    const scale = 10n ** BigInt(market.collateralDecimals);
    if (quote) {
        const remaining = BigInt(quote.minimumSeized) - BigInt(quote.maximumCollateralIn);
        return remaining * BigInt(prices.collateralLower) / scale +
            BigInt(quote.reserveUsdcFloor) * BigInt(prices.lower) / 1000000n - overhead;
    }
    if (sizing.flashFee === undefined)
        return;
    const col = BigInt(sizing.terms.collateral) * (BigInt(prices.collateralUpper) + BigInt(prices.collateralLower)) / (2n * scale);
    const repay = (BigInt(sizing.terms.principal) + BigInt(sizing.flashFee)) *
        (BigInt(prices.debtLower) + BigInt(prices.debtUpper)) / (2n * 10n ** BigInt(market.debtDecimals));
    return col * BigInt(10000 - policy.slippageBps) / 10000n - repay - overhead;
}
export class FairCandidates<T extends {
    episode: number;
    ingressMonoMs: number;
    enqueuedMonoNs?: string;
}> {
    private readonly observe?: (stage: string, id: number, value: T, depth: number) => void;
    constructor(observe?: (stage: string, id: number, value: T, depth: number) => void) { this.observe = observe; }
    private pending = new Map<number, T>();
    superseded = 0;
    stale = 0;
    offered = 0;
    taken = 0;
    get size() { return this.pending.size; }
    peek(id: number) { return this.pending.get(id); }
    offer(id: number, value: T) {
        this.offered++;
        const old = this.pending.get(id);
        if (old) {
            this.observe?.("superseded", id, old, this.pending.size);
            this.superseded++;
            if (old.episode !== value.episode)
                this.pending.delete(id);
            else
                value = { ...value, ingressMonoMs: old.ingressMonoMs,
                    ...(old.enqueuedMonoNs !== undefined && { enqueuedMonoNs: old.enqueuedMonoNs }) };
        }
        this.pending.set(id, value);
        this.observe?.("queue-entry", id, value, this.pending.size);
    }
    invalidate(id: number) {
        const previous = this.pending.get(id);
        if (previous && this.pending.delete(id)) {
            this.stale++;
            this.observe?.("invalidated", id, previous, this.pending.size);
        }
    }
    private priorityTurns = 0;
    take(valid: (id: number, value: T) => boolean, temporarilyBlocked?: (id: number, value: T) => boolean, preferred?: (id: number, value: T) => boolean, rank?: (id: number, value: T) => bigint | undefined) {
        if (preferred && this.priorityTurns < (rank ? 3 : 1)) {
            let best: {
                id: number;
                value: T;
                score?: bigint;
            } | undefined;
            for (const [id, value] of this.pending) {
                if (!preferred(id, value) || !valid(id, value) || temporarilyBlocked?.(id, value))
                    continue;
                const score = rank?.(id, value);
                if (!best || (score ?? 0n) > (best.score ?? 0n))
                    best = { id, value, score };
                if (!rank)
                    break;
            }
            if (best) {
                const { id, value } = best;
                this.pending.delete(id);
                this.taken++;
                this.priorityTurns = this.pending.size ? this.priorityTurns + 1 : 0;
                return { id, value };
            }
        }
        for (const [id, value] of this.pending) {
            if (valid(id, value)) {
                if (temporarilyBlocked?.(id, value))
                    continue;
                this.pending.delete(id);
                this.taken++;
                this.priorityTurns = 0;
                return { id, value };
            }
            this.pending.delete(id);
            this.observe?.("stale-before-dequeue", id, value, this.pending.size);
            this.stale++;
        }
    }
}
