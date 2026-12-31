import { recordRead, readStart } from "./replay-recorder.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { capacity, type Product } from "./provider-capacity.ts";
const costs: Record<string, number> = {
    getGenesisHash: 1,
    getMultipleAccounts: 10,
    getAccountInfo: 2,
    getLatestBlockhash: 2,
    getSlot: 1,
    getBlockTime: 1,
    getRecentPrioritizationFees: 1,
    simulateTransaction: 20,
    getBalance: 1,
    getMinimumBalanceForRentExemption: 1,
    getProgramAccounts: 100,
    getSignaturesForAddress: 10,
    getTransaction: 20,
};
export function allowRead(method: string) {
    if (!Object.hasOwn(costs, method))
        throw Error("Method outside observation capabilities");
}
export const priceSchedule = {
    product: "Helius standard RPC and unified standard WebSocket; Jupiter main bucket",
    sources: [
        "https://www.helius.dev/docs/billing/credits",
        "https://developers.jup.ag/docs/portal/plans",
    ],
    websocket: "2 per 100000 uncompressed bytes; round aggregate received JSON up to whole blocks. Provider billing boundaries and overhead unknown.",
};
export function providerEstimate(methods: Record<string, {
    attempts: number;
}>, ws: number) {
    return (2 * Math.ceil(ws / 100000) +
        Object.entries(methods).reduce((sum, [m, s]) => {
            allowRead(m);
            return sum + s.attempts * (m === "getProgramAccounts" ? 10 : 1);
        }, 0));
}
export type Limits = {
    maxWork: number;
    maxRequests: number;
    maxBytes: number;
    maxQuotes: number;
    helius: "free" | "developer";
    jupiter: "free" | "developer";
};
export function burstReads() {
    return process.env.HELIUS_VERIFIED_PLAN === "developer" && !process.env.PROVIDER_COORDINATOR_URL &&
        !process.env.JUPITER_PROVIDER_CAPACITY_FILE;
}
export class ProviderClock {
    readonly db: DatabaseSync;
    constructor(path: string) {
        mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec("PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS helius_window(at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS provider_clock(bucket TEXT PRIMARY KEY, next INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS provider_month(bucket TEXT, month TEXT, units INTEGER NOT NULL, PRIMARY KEY(bucket,month))");
    }
    reserve(bucket: string, spacing: number, now: number, deadline = Infinity, onlyDue = false, billing?: {
        units: number;
        limit: number;
    }) {
        const db = this.db;
        db.exec("BEGIN IMMEDIATE");
        try {
            const row = db.prepare("SELECT next FROM provider_clock WHERE bucket=?").get(bucket);
            let at = Math.max(now, Number(row?.next ?? 0));
            const burst = bucket === "helius" && spacing === 0;
            if (burst) {
                db.prepare("DELETE FROM helius_window WHERE at<=?").run(now - 1000);
                const last = db.prepare("SELECT at FROM helius_window ORDER BY at DESC LIMIT 1 OFFSET 49").get();
                if (last)
                    at = Math.max(at, Number(last.at) + 1000);
            }
            if (at > deadline)
                throw Error("Provider queue exceeds decision deadline");
            if (!onlyDue || at === now) {
                if (burst)
                    db.prepare("INSERT INTO helius_window VALUES(?)").run(at);
                if (billing && billing.units) {
                    const month = new Date(at).toISOString().slice(0, 7);
                    const spent = Number(db.prepare("SELECT units FROM provider_month WHERE bucket=? AND month=?").get(bucket, month)?.units ?? 0);
                    if (spent + billing.units > billing.limit)
                        throw Error("Provider monthly allowance exhausted");
                    db.prepare("INSERT INTO provider_month VALUES(?,?,?) ON CONFLICT(bucket,month) DO UPDATE SET units=excluded.units")
                        .run(bucket, month, spent + billing.units);
                }
                db.prepare("INSERT INTO provider_clock VALUES(?,?) ON CONFLICT(bucket) DO UPDATE SET next=excluded.next").run(bucket, at + spacing);
            }
            db.exec("COMMIT");
            return at;
        }
        catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
    defer(bucket: string, ms: number) {
        this.db.prepare("INSERT INTO provider_clock VALUES(?,?) ON CONFLICT(bucket) DO UPDATE SET next=max(next,excluded.next)")
            .run(bucket, Date.now() + ms);
    }
}
export type RequestClass = "delivery" | "recovery" | "decision" | "observation";
const rank: Record<RequestClass, number> = { delivery: 0, recovery: 1, decision: 2, observation: 3 };
export class ProviderQueue {
    readonly clock: ProviderClock;
    private waiting = new Map<string, {
        kind: RequestClass;
        spacing: number;
        deadline: number;
        earliest: number;
        billing?: {
            units: number;
            limit: number;
        };
        resolve: (n: number) => void;
        reject: (e: unknown) => void;
    }[]>();
    private timers = new Map<string, NodeJS.Timeout>();
    constructor(clock: ProviderClock) { this.clock = clock; }
    schedule(bucket: string, spacing: number, earliest: number, deadline: number, kind: RequestClass, billing?: {
        units: number;
        limit: number;
    }) {
        return new Promise<number>((resolve, reject) => {
            const jobs = this.waiting.get(bucket) ?? [];
            if (jobs.length >= 128 || earliest > deadline)
                return reject(Error("Provider capacity unavailable before deadline"));
            jobs.push({ kind, spacing, earliest, deadline, resolve, reject, billing });
            this.waiting.set(bucket, jobs);
            this.pump(bucket);
        });
    }
    private pump(bucket: string) {
        clearTimeout(this.timers.get(bucket));
        this.timers.delete(bucket);
        const jobs = this.waiting.get(bucket)!;
        while (jobs.length) {
            const now = Date.now();
            jobs.sort((a, b) => (a.earliest <= now ? 0 : 1) - (b.earliest <= now ? 0 : 1) || rank[a.kind] - rank[b.kind] || a.deadline - b.deadline);
            const job = jobs[0];
            if (now > job.deadline) {
                jobs.shift();
                job.reject(Error("Provider deadline expired"));
                continue;
            }
            try {
                const at = job.earliest > now ? Math.min(...jobs.map(j => j.earliest)) : this.clock.reserve(bucket, job.spacing, now, job.deadline, true, job.billing);
                if (at > now) {
                    this.timers.set(bucket, setTimeout(() => this.pump(bucket), at - now));
                    return;
                }
                jobs.shift();
                job.resolve(at);
            }
            catch (error) {
                jobs.shift();
                job.reject(error);
            }
        }
        this.waiting.delete(bucket);
    }
}
export function sharedDispatch(path: string, bucket: string, spacing: number, now = Date.now()) {
    const clock = new ProviderClock(path);
    try {
        return clock.reserve(bucket, spacing, now);
    }
    finally {
        clock.db.close();
    }
}
const localQueues = new Map<string, ProviderQueue>();
export async function coordinatedDispatch(path: string, bucket: Product, spacing: number, now = Date.now(), deadline = Infinity, kind: RequestClass = "observation", method = "*", cooldownMs = 0) {
    const endpoint = process.env.PROVIDER_COORDINATOR_URL;
    if (now > deadline)
        throw Error("Provider deadline expired");
    if (!endpoint) {
        let queue = localQueues.get(path);
        if (!queue) {
            queue = new ProviderQueue(new ProviderClock(path));
            localQueues.set(path, queue);
        }
        const cap = capacity(bucket, method, spacing);
        if (cooldownMs) {
            queue.clock.defer(cap.bucket, cooldownMs);
            return now;
        }
        const burst = bucket === "helius" && spacing === 21 && burstReads();
        return queue.schedule(cap.bucket, burst ? 0 : cap.spacing, now, deadline, kind, cap.billing);
    }
    const url = new URL(endpoint);
    if (!(url.protocol === "https:" ||
        (url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash)
        throw Error("Invalid provider coordinator URL");
    const token = process.env.PROVIDER_COORDINATOR_TOKEN;
    if (!token || token.length < 32)
        throw Error("Missing provider coordinator credential");
    const r = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
            "content-type": "application/json",
            authorization: "Bearer " + token,
        },
        body: JSON.stringify({ bucket, spacing, kind, method, earliestDelayMs: Math.max(0, now - Date.now()), ...(cooldownMs && { cooldownMs }),
            ...(Number.isFinite(deadline) && { maxWaitMs: Math.max(0, Math.min(10000, deadline - Date.now())) }) }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(10500, deadline - Date.now()))),
    }).catch(() => {
        throw Error("Provider coordinator unavailable");
    });
    if (!r.ok)
        throw Error("Provider coordinator rejected request " + r.status);
    const j = await r.json();
    if (!Number.isSafeInteger(j.waitMs) || j.waitMs < 0 || j.waitMs > 10000)
        throw Error("Provider queue exceeds bounded deadline");
    const scheduled = Math.max(now, Date.now() + j.waitMs);
    if (scheduled > deadline)
        throw Error("Provider queue exceeds decision deadline");
    return scheduled;
}
export class BudgetStop extends Error {
}
export class PaperBudget {
    readonly rpcMethods: Record<string, {
        attempts: number;
        elapsedMs: number;
        queueWaitMs: number;
        http429: number;
        retries: number;
        transportErrors: number;
    }> = {};
    readonly quoteService: Record<string, {
        attempts: number;
        elapsedMs: number;
        queueWaitMs: number;
        http429: number;
        retries: number;
        transportErrors: number;
    }> = {};
    workUnits = 0;
    attempts = 0;
    quoteAttempts = 0;
    responses: Record<string, number> = {};
    sentBytes = 0;
    readonly limits: Limits;
    get estimatedCredits() {
        return providerEstimate(this.rpcMethods, this.wsBytes);
    }
    noteStop(reason: string): never {
        this.stopReason = reason;
        throw new BudgetStop(reason);
    }
    enforceBytes() {
        if (this.httpBytes + this.wsBytes + this.sentBytes >= this.limits.maxBytes)
            this.noteStop("byte budget");
    }
    wsBytes = 0;
    httpBytes = 0;
    stopReason?: string;
    private rpcInFlight = 0;
    private nextRpc = 0;
    readonly maxCredits: number;
    readonly deadline: number;
    readonly rpcUrl: string;
    constructor(maxCredits: number, deadline: number, rpcUrl: string, limits: Partial<Limits> = {}) {
        this.limits = {
            maxWork: maxCredits * 30,
            maxRequests: maxCredits,
            maxBytes: 128000000,
            maxQuotes: 120,
            helius: (process.env.HELIUS_VERIFIED_PLAN ?? "free") as Limits["helius"],
            jupiter: (process.env.JUPITER_VERIFIED_PLAN ??
                "free") as Limits["jupiter"],
            ...limits,
        };
        for (const n of [
            this.limits.maxWork,
            this.limits.maxRequests,
            this.limits.maxBytes,
            this.limits.maxQuotes,
        ])
            if (!Number.isSafeInteger(n) || n < 1)
                throw Error("Invalid work budget");
        if (!["free", "developer"].includes(this.limits.helius) ||
            !["free", "developer"].includes(this.limits.jupiter))
            throw Error("Unsupported provider tier");
        this.maxCredits = maxCredits;
        this.deadline = deadline;
        this.rpcUrl = rpcUrl;
        if (!Number.isSafeInteger(maxCredits) ||
            maxCredits <= 0 ||
            !Number.isFinite(deadline))
            throw Error("Invalid session limits");
    }
    check() {
        if (this.stopReason || Date.now() >= this.deadline) {
            this.stopReason ??= "duration";
            throw new BudgetStop(this.stopReason);
        }
    }
    charge(cost: number) {
        this.check();
        if (this.workUnits + cost > this.limits.maxWork) {
            this.stopReason = "internal work budget";
            throw new BudgetStop(this.stopReason);
        }
        this.workUnits += cost;
    }
    socketData(bytes: number) {
        const old = Math.ceil(this.wsBytes / 1024);
        this.wsBytes += bytes;
        this.workUnits += Math.ceil(this.wsBytes / 1024) - old;
        if (this.estimatedCredits >= this.maxCredits)
            this.stopReason = "estimated-credit budget";
        this.enforceBytes();
        if (this.workUnits >= this.limits.maxWork)
            this.noteStop("internal work budget");
        this.check();
    }
    snapshot() {
        return {
            maxEstimatedCredits: this.maxCredits,
            estimatedCredits: this.estimatedCredits,
            internalWorkUnits: this.workUnits,
            workWeights: costs,
            limits: this.limits,
            priceSchedule,
            outboundHttpBodyBytes: this.sentBytes,
            attempts: this.attempts,
            responseCodes: this.responses,
            jupiterEstimatedCredits: this.quoteAttempts,
            websocketEstimate: "2 credits per started aggregate 100000 received JSON bytes",
            rpcMethods: this.rpcMethods,
            rpcDispatchSpacingMs: this.limits.helius === "free" ? 105 : burstReads() ? 0 : 21,
            rpcRollingLimit: this.limits.helius === "developer" && burstReads() ? 50 : undefined,
            quoteDispatchSpacingMs: 0,
            maximumHttpAttemptsPerRequest: 2,
            httpResponseBytes: this.httpBytes,
            websocketPayloadBytes: this.wsBytes,
            quoteService: this.quoteService,
            providerWideUsage: null,
            priceListVerified: true,
            accounting: "Includes SDK requests and retries. Remaining account-wide allowance and invoice are unknown.",
        };
    }
    static async requestPriceText(budget: PaperBudget, mints: readonly string[]) {
        const key = process.env.JUPITER_API_KEY;
        if (!key || !mints.length || mints.some(m => !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)))
            throw Error("Invalid Jupiter price request");
        const response = await budget.#request("https://api.jup.ag/price/v3?ids=" + mints.join(","), { headers: { "x-api-key": key }, redirect: "error" });
        if (!response.ok)
            throw Error("Jupiter mark HTTP " + response.status);
        return response.text();
    }
    async request(input: string | URL, init: RequestInit = {}) {
        return this.#request(input, init);
    }
    async #request(input: string | URL, init: RequestInit) {
        const url = new URL(input);
        const isRpc = url.href === new URL(this.rpcUrl).href;
        const isQuote = url.origin === "https://api.jup.ag" &&
            ["/price/v3", "/swap/v2/build", "/swap/v1/quote"].includes(url.pathname);
        if (!isRpc && !isQuote)
            throw Error("Unsupported observation endpoint");
        let method = url.pathname;
        if (isRpc) {
            method = JSON.parse(String(init.body)).method;
            allowRead(method);
        }
        else if (init.method && init.method !== "GET")
            throw Error("Only quote/build GET allowed");
        if (!isRpc)
            return this.#dispatch(url, init, false, method);
        while (this.rpcInFlight >= 4) {
            this.check();
            await sleep(20);
        }
        this.rpcInFlight++;
        try {
            return await this.#dispatch(url, init, isRpc, method);
        }
        finally {
            this.rpcInFlight--;
        }
    }
    async #dispatch(url: URL, init: RequestInit, isRpc: boolean, method: string) {
        const tally = isRpc ? this.rpcMethods : this.quoteService;
        const stats = (tally[method] ??= {
            attempts: 0,
            elapsedMs: 0,
            queueWaitMs: 0,
            http429: 0,
            retries: 0,
            transportErrors: 0,
        });
        for (let attempt = 0; attempt < 2; attempt++) {
            this.check();
            const host = new URL(this.rpcUrl).hostname;
            const helius = isRpc && (host === "helius-rpc.com" || host.endsWith(".helius-rpc.com"));
            if (isRpc) {
                const queuedAt = performance.now();
                try {
                    const spacing = this.limits.helius === "free" ? 105 : 21;
                    let scheduled = Math.max(Date.now(), this.nextRpc);
                    if (helius)
                        scheduled = await coordinatedDispatch("data/provider-clock.sqlite", "helius", spacing, scheduled, this.deadline, "observation", method);
                    this.nextRpc = scheduled + (helius && spacing === 21 && burstReads() ? 0 : spacing);
                    await sleep(Math.max(0, Math.min(this.deadline, scheduled) - Date.now()));
                }
                finally {
                    stats.queueWaitMs += performance.now() - queuedAt;
                }
            }
            this.charge(isRpc ? costs[method] : 0);
            if (this.attempts >= this.limits.maxRequests)
                this.noteStop("request budget");
            if (isRpc &&
                this.estimatedCredits + (method === "getProgramAccounts" ? 10 : 1) >
                    this.maxCredits)
                this.noteStop("provider estimate budget");
            if (!isRpc && this.quoteAttempts >= this.limits.maxQuotes)
                this.noteStop("quote budget");
            const outbound = Buffer.byteLength(String(init.body ?? ""));
            if (this.sentBytes + this.wsBytes + this.httpBytes + outbound >=
                this.limits.maxBytes)
                this.noteStop("byte budget");
            this.attempts++;
            if (!isRpc)
                this.quoteAttempts++;
            this.sentBytes += outbound;
            stats.attempts++;
            if (attempt)
                stats.retries++;
            const start = Date.now();
            try {
                const timeout = AbortSignal.timeout(Math.max(1, Math.min(7000, this.deadline - start)));
                const signal = init.signal
                    ? AbortSignal.any([init.signal, timeout])
                    : timeout;
                const replayStart = readStart();
                const res = await fetch(url, { ...init, signal });
                const statusKey = (isRpc ? "rpc" : "jupiter") + "/" + method + "/" + res.status;
                this.responses[statusKey] = (this.responses[statusKey] ?? 0) + 1;
                const chunks: Buffer[] = [];
                for await (const chunk of (res.body ??
                    []) as AsyncIterable<Uint8Array>) {
                    this.httpBytes += chunk.length;
                    this.enforceBytes();
                    chunks.push(Buffer.from(chunk));
                }
                const body = Buffer.concat(chunks);
                recordRead(replayStart, isRpc ? "observer-rpc" : "observer-jupiter", method, isRpc ? String(init.body) : url.search, res.status, body);
                if (res.status === 429) {
                    stats.http429++;
                    const waitMs = 1000 * Number(res.headers.get("retry-after") ?? 1);
                    if (helius)
                        await coordinatedDispatch("data/provider-clock.sqlite", "helius", 105, Date.now(), Infinity, "observation", method, Number.isFinite(waitMs) ? Math.max(1000, Math.min(60000, waitMs)) : 1000);
                    if (!attempt &&
                        Number.isFinite(waitMs) &&
                        waitMs >= 0 &&
                        waitMs <= 4000 &&
                        Date.now() + waitMs < this.deadline) {
                        await sleep(Math.max(1000, waitMs));
                        continue;
                    }
                }
                return new Response(body, {
                    status: res.status,
                    statusText: res.statusText,
                    headers: res.headers,
                });
            }
            catch (error) {
                if (!(error instanceof BudgetStop))
                    stats.transportErrors++;
                throw error;
            }
            finally {
                stats.elapsedMs += Date.now() - start;
            }
        }
        throw Error("Observation retry exhausted");
    }
    async rpc(method: string, params: unknown[]) {
        const res = await this.request(this.rpcUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        if (!res.ok)
            throw Error("RPC HTTP " + res.status);
        const body = await res.json();
        if (body.error)
            throw Error("RPC error " +
                body.error.code +
                ": " +
                String(body.error.message).slice(0, 200));
        return body.result;
    }
}
