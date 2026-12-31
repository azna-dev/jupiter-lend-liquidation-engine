import { createHash } from "node:crypto";
import { DependencyWrites } from "./shadow-state.ts";
import type { PaperBudget } from "./paper-budget.ts";
export type Trigger = {
    vault: number;
    firstAt: number;
    latestAt: number;
    slot?: number;
    causes: string[];
    notifications: number;
    firstMonoMs?: number;
    sourceViews?: object[];
    omittedSourceViews?: number;
};
export class WorkQueue {
    private traceIngress: boolean;
    constructor(traceIngress = false) { this.traceIngress = traceIngress; }
    pending = new Map<number, Trigger>();
    wake?: () => void;
    push(vault: number, cause: string, slot?: number, at = Date.now(), ingressMonoMs?: number, sourceView?: object) {
        if (this.traceIngress && ingressMonoMs === undefined)
            ingressMonoMs = performance.now();
        const old = this.pending.get(vault);
        if (!old)
            this.pending.set(vault, {
                vault,
                firstAt: at,
                latestAt: at,
                slot,
                causes: [cause],
                notifications: 1,
                ...(sourceView && { sourceViews: [sourceView] }),
                ...(ingressMonoMs !== undefined && { firstMonoMs: ingressMonoMs }),
            });
        else {
            old.latestAt = at;
            old.notifications++;
            if (sourceView) {
                const sources = old.sourceViews ??= [];
                if (sources.length < 32)
                    sources.push(sourceView);
                else
                    old.omittedSourceViews = (old.omittedSourceViews ?? 0) + 1;
            }
            if (!old.causes.includes(cause))
                old.causes.push(cause);
            if (slot !== undefined)
                old.slot = Math.max(slot, old.slot ?? 0);
        }
        this.wake?.();
    }
    take() {
        const next = this.pending.entries().next();
        if (next.done)
            return undefined;
        this.pending.delete(next.value[0]);
        return next.value[1];
    }
    async wait(ms: number) {
        if (this.pending.size)
            return;
        await this.waitForNotification(ms);
    }
    async waitForNotification(ms: number) {
        if (ms <= 0)
            return;
        await new Promise<void>((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.wake = undefined;
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.wake = done;
        });
    }
}
export type Dependency = {
    address: string;
    role: string;
};
export type CompetitorSignal = {
    vault: number;
    signature: string;
    slot: number;
    at: number;
    ingressMonoMs?: number;
    streamGeneration?: number;
    commitment?: "confirmed";
    transactionFailed?: boolean;
};
type Watch = {
    address: string;
    logs: boolean;
};
export class VaultChanges {
    readonly writes = new DependencyWrites();
    duplicateNotifications = 0;
    outOfOrderNotifications = 0;
    ambiguousSameSlotWrites = 0;
    private socket?: WebSocket;
    private retry?: ReturnType<typeof setTimeout>;
    private stopped = false;
    private id = 0;
    private waiting = new Map<number, string>();
    private rejected = new Set<string>();
    private subscribed = new Map<number, string>();
    private activeKeys = new Set<string>();
    private watches = new Map<number, Dependency[]>();
    private logTargets = new Map<number, string>();
    private candidateWatch = new Set<string>();
    private candidateGeneration = 0;
    private candidateVault?: number;
    private candidateReadyListeners = new Set<() => void>();
    received = 0;
    acknowledgments = 0;
    gaps: {
        at: number;
        reason: string;
    }[] = [];
    private url: string;
    private queue: WorkQueue;
    private budget: PaperBudget;
    private competitor: (signal: CompetitorSignal) => void;
    private last = new Map<string, {
        slot: number;
        hash: string;
    }>();
    private onAccount?: (event: {
        address: string;
        slot: number;
        at: number;
        full: boolean;
        hash: string | null;
        payload: unknown;
        duplicate: boolean;
        outOfOrder: boolean;
        writeVersion?: string;
    }) => void;
    constructor(url: string, queue: WorkQueue, budget: PaperBudget, competitor: (signal: CompetitorSignal) => void, onAccount?: VaultChanges["onAccount"]) {
        this.onAccount = onAccount;
        this.url = url;
        this.queue = queue;
        this.budget = budget;
        this.competitor = competitor;
    }
    private invalidate(reason: string) {
        this.writes.invalidate();
        for (const notify of this.candidateReadyListeners)
            notify();
        this.gaps.push({ at: Date.now(), reason });
        this.last.clear();
        for (const vault of this.watches.keys())
            this.queue.push(vault, "data gap: " + reason);
    }
    start() {
        if (this.stopped || this.budget.stopReason)
            return;
        const ws = new WebSocket(this.url);
        this.socket = ws;
        ws.onopen = () => {
            this.sync();
            for (const vault of this.watches.keys())
                this.queue.push(vault, "WSS connected, refresh confirmed state");
        };
        ws.onmessage = (e) => {
            if (this.stopped || this.socket !== ws)
                return;
            const ingressMonoMs = performance.now();
            const ingressAt = Date.now();
            const text = String(e.data);
            try {
                this.budget.socketData(Buffer.byteLength(text));
            }
            catch {
                this.close();
                return;
            }
            try {
                const msg = JSON.parse(text, (key, value, context?: {
                    source: string;
                }) => ["lamports", "rentEpoch", "writeVersion", "write_version"].includes(key) &&
                    context?.source &&
                    typeof value === "number"
                    ? context.source
                    : value);
                if (msg.id !== undefined) {
                    const key = this.waiting.get(msg.id);
                    if (!key)
                        return;
                    this.waiting.delete(msg.id);
                    if (msg.error) {
                        this.rejected.add(key);
                        this.invalidate("subscription error " + msg.error.code + " " + key);
                        return;
                    }
                    const uncovered = [...this.watches.keys()].filter(v => !this.covers(v));
                    this.subscribed.set(msg.result, key);
                    this.activeKeys.add(key);
                    this.acknowledgments++;
                    this.sync();
                    for (const notify of this.candidateReadyListeners)
                        notify();
                    for (const id of uncovered)
                        if (this.covers(id))
                            this.queue.push(id, "subscriptions ready, refresh confirmed state", undefined, ingressAt, ingressMonoMs);
                    return;
                }
                const key = this.subscribed.get(msg.params?.subscription);
                if (!key)
                    return;
                const { result } = msg.params;
                const slot = result.context?.slot;
                if (!Number.isSafeInteger(slot))
                    return;
                this.received++;
                if (msg.method === "accountNotification") {
                    const address = key.slice(8), a = result.value, at = ingressAt;
                    const full = Boolean(a &&
                        a.data?.[1] === "base64" &&
                        Number.isSafeInteger(a.space) &&
                        Buffer.from(a.data[0], "base64").length === a.space);
                    const hash = full
                        ? createHash("sha256").update(JSON.stringify(a)).digest("hex")
                        : null;
                    const old = this.last.get(address), outOfOrder = !!old && slot < old.slot, duplicate = !!old && old.slot === slot && hash !== null && hash === old.hash;
                    this.onAccount?.({
                        address,
                        slot,
                        at,
                        full,
                        hash,
                        payload: a,
                        duplicate,
                        outOfOrder,
                        ...(result.context.writeVersion !== undefined
                            ? { writeVersion: String(result.context.writeVersion) }
                            : {}),
                    });
                    if (duplicate) {
                        this.duplicateNotifications++;
                        return;
                    }
                    if (outOfOrder)
                        this.outOfOrderNotifications++;
                    if (old?.slot === slot)
                        this.ambiguousSameSlotWrites++;
                    this.writes.changed(address, slot);
                    if (!outOfOrder)
                        this.last.set(address, { slot, hash: hash ?? "" });
                    if (this.candidateVault !== undefined && this.candidateWatch.has(address) &&
                        !this.watches.get(this.candidateVault)?.some(dep => dep.address === address))
                        this.queue.push(this.candidateVault, "candidateDependency", slot, at, ingressMonoMs);
                    for (const [vault, deps] of this.watches)
                        for (const dep of deps) {
                            if ("account:" + dep.address === key)
                                this.queue.push(vault, outOfOrder ? "out-of-order refresh" : dep.role, slot, at, ingressMonoMs);
                        }
                }
                if (msg.method === "logsNotification" &&
                    result.value && Object.hasOwn(result.value, "err") &&
                    typeof result.value.signature === "string" &&
                    Array.isArray(result.value.logs) &&
                    result.value.logs.includes("Program log: Instruction: Liquidate")) {
                    for (const [vault, address] of this.logTargets) {
                        if ("logs:" + address === key)
                            this.competitor({
                                vault,
                                signature: result.value.signature,
                                slot,
                                at: ingressAt, ingressMonoMs, streamGeneration: this.writes.generation,
                                commitment: "confirmed", transactionFailed: result.value.err !== null,
                            });
                    }
                }
            }
            catch {
                this.invalidate("invalid notification");
            }
        };
        ws.onerror = () => ws.close();
        ws.onclose = () => {
            if (this.socket !== ws)
                return;
            this.activeKeys.clear();
            this.last.clear();
            this.waiting.clear();
            this.subscribed.clear();
            this.rejected.clear();
            if (!this.stopped) {
                this.invalidate("disconnected; notifications in gap unavailable");
                this.retry = setTimeout(() => this.start(), 1500);
            }
        };
    }
    covers(vault: number) {
        const deps = this.watches.get(vault);
        if (!deps || this.socket?.readyState !== 1)
            return false;
        return (deps.every((d) => this.activeKeys.has("account:" + d.address)) &&
            this.activeKeys.has("logs:" + this.logTargets.get(vault)));
    }
    watchCandidate(keys: readonly string[], vault?: number) {
        this.candidateGeneration++;
        this.candidateVault = vault;
        this.candidateWatch = new Set(keys);
        this.sync();
        for (const notify of this.candidateReadyListeners)
            notify();
        return this.candidateGeneration;
    }
    candidateCovered(generation = this.candidateGeneration) {
        if (generation !== this.candidateGeneration || this.socket?.readyState !== 1 || this.stopped)
            return false;
        for (const key of this.candidateWatch)
            if (!this.activeKeys.has("account:" + key))
                return false;
        return true;
    }
    async candidateReady(generation: number, deadline: number, signal?: AbortSignal) {
        const source = this.writes.generation;
        if (this.candidateCovered(generation))
            return true;
        if (signal?.aborted || Date.now() >= deadline || this.stopped)
            return false;
        return new Promise<boolean>(resolve => {
            const finish = (ok: boolean) => {
                clearTimeout(timer);
                this.candidateReadyListeners.delete(check);
                signal?.removeEventListener("abort", abort);
                resolve(ok);
            };
            const abort = () => finish(false);
            const check = () => {
                if (generation !== this.candidateGeneration || source !== this.writes.generation || this.stopped)
                    abort();
                else if (this.candidateCovered(generation))
                    finish(true);
            };
            const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
            this.candidateReadyListeners.add(check);
            signal?.addEventListener("abort", abort, { once: true });
            check();
        });
    }
    update(vault: number, deps: Dependency[], stateAddress: string) {
        this.watches.set(vault, deps);
        this.logTargets.set(vault, stateAddress);
        this.sync();
    }
    private sync() {
        const ws = this.socket;
        if (ws?.readyState !== 1 || this.stopped)
            return;
        const needed = new Map<string, Watch>();
        for (const address of this.candidateWatch)
            needed.set("account:" + address, { address, logs: false });
        for (const deps of this.watches.values())
            for (const { address } of deps)
                needed.set("account:" + address, { address, logs: false });
        for (const address of this.logTargets.values())
            needed.set("logs:" + address, { address, logs: true });
        const current = new Set(this.waiting.values());
        for (const [subscription, key] of this.subscribed) {
            if (needed.has(key)) {
                current.add(key);
                continue;
            }
            this.subscribed.delete(subscription);
            this.activeKeys.delete(key);
            if (key.startsWith("account:")) {
                this.last.delete(key.slice(8));
                this.writes.forget(key.slice(8));
            }
            ws.send(JSON.stringify({
                jsonrpc: "2.0",
                id: ++this.id,
                method: key.startsWith("logs:")
                    ? "logsUnsubscribe"
                    : "accountUnsubscribe",
                params: [subscription],
            }));
        }
        for (const [key, watch] of needed) {
            if (current.has(key) || this.rejected.has(key))
                continue;
            const id = ++this.id;
            this.waiting.set(id, key);
            const method = watch.logs ? "logsSubscribe" : "accountSubscribe";
            const params = watch.logs
                ? [{ mentions: [watch.address] }, { commitment: "confirmed" }]
                : [
                    watch.address,
                    {
                        encoding: "base64",
                        commitment: this.onAccount ? "confirmed" : "processed",
                        ...(this.onAccount &&
                            [...this.watches.values()].some((ds) => ds.some((d) => d.address === watch.address &&
                                [
                                    "oracleSource",
                                    "vaultState",
                                    "oracleConfig",
                                    "vaultConfig",
                                ].includes(d.role)))
                            ? {}
                            : { dataSlice: { offset: 0, length: 0 } }),
                    },
                ];
            ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        }
    }
    close() {
        this.stopped = true;
        for (const notify of this.candidateReadyListeners)
            notify();
        clearTimeout(this.retry);
        this.socket?.close();
        this.queue.wake?.();
    }
}
