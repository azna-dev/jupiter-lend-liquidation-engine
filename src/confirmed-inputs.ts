import { ConfirmedProgress } from "./financial-preparation.ts";
import { heliusEndpoint } from "./live-delivery.ts";
import type { PaperBudget } from "./paper-budget.ts";
export type WarmInputs = {
    generation: string;
    at: number;
    hash: any;
    wallet: {
        context: {
            slot: number;
        };
        value: any[];
    };
    nonce?: {
        context: {
            slot: number;
        };
        value: any;
    };
};
const clock = "SysvarC1ock11111111111111111111111111111111";
const slot = (n: any) => Number.isSafeInteger(n) && n > 0;
export class ConfirmedInputs {
    readonly progress = new ConfirmedProgress();
    readonly stats = { confirmed: 0, connections: 0, disconnected: 0, batches: 0, errors: 0, discarded: 0,
        subscriptions: 0, accountUpdates: 0, demand: 0, budgetSkips: 0, reads: 0, combined: 0, feeHits: 0, feeReads: 0, hits: 0, misses: 0, behind: 0, expired: 0, lastRefresh: 0, lastBank: 0, retries: this.progress.stats };
    #fees = new Map<number, {
        generation: string;
        at: number;
        keys: string;
        rows: any[];
    }>();
    #loading = new Map<number, Promise<void>>();
    #lastFee = new Map<number, number>();
    #budget: PaperBudget;
    #accounts: string[];
    #nonce: boolean;
    #generation: () => string | undefined;
    #enabled: () => boolean;
    #socket?: WebSocket;
    #connect: (address: string) => WebSocket;
    #heartbeat?: NodeJS.Timeout;
    #lastPush = 0;
    #nextConnect = 0;
    #closed = false;
    #epoch = 0;
    #warm?: WarmInputs;
    #work?: Promise<void>;
    #lastStart = 0;
    #targetUntil = 0;
    #targetGeneration?: string;
    #seeded = false;
    #target = 0;
    #abort = new AbortController();
    constructor(b: PaperBudget, addresses: string[], nonce: string | undefined, generation: () => string | undefined, enabled: () => boolean, connect = (address: string) => new WebSocket(address)) {
        this.#budget = b;
        this.#nonce = !!nonce;
        this.#generation = generation;
        this.#enabled = enabled;
        this.#accounts = nonce ? [...addresses, nonce] : [...addresses];
        this.#connect = connect;
    }
    retry(minSlot: number) { return { progress: this.progress, minSlot }; }
    invalidate() { this.#fees.clear(); this.#epoch++; this.#warm = undefined; this.#target = 0; }
    take(generation: string, minSlot: number) {
        if (this.#targetGeneration === generation && this.#target <= minSlot)
            this.#target = 0;
        const w = this.#warm, age = Date.now() - (w?.at ?? 0);
        if (!this.#closed && this.#enabled() && w && generation === this.#generation() && w.generation === generation) {
            if (age < 0 || age > 1000)
                this.stats.expired++;
            else if (w.hash.context.slot < minSlot || w.hash.context.slot - minSlot > 32)
                this.stats.behind++;
            else {
                this.stats.hits++;
                return w;
            }
        }
        this.stats.misses++;
    }
    #streamAvailable() {
        const b = this.#budget;
        return !this.#closed && !b.stopReason && Date.now() + 1500 < b.deadline &&
            b.estimatedCredits + 8 < b.maxCredits &&
            b.workUnits + 64 < b.limits.maxWork && b.wsBytes + b.httpBytes + b.sentBytes + 128000 < b.limits.maxBytes;
    }
    #available() {
        const b = this.#budget;
        return this.#streamAvailable() && b.estimatedCredits + 16 < b.maxCredits &&
            b.attempts + 12 < b.limits.maxRequests && (this.stats.reads + 2) * 8 <= b.limits.maxRequests;
    }
    #open() {
        const b = this.#budget;
        const url = new URL(heliusEndpoint(b.rpcUrl));
        url.protocol = "wss:";
        this.#nextConnect = Date.now() + 5000;
        const socket = this.#connect(url.href);
        this.#socket = socket;
        this.#lastPush = Date.now();
        const subscriptions = new Map<number, number>();
        const keys = [clock, ...this.#accounts];
        const pending = new Set(keys.map((_, i) => i + 1));
        const drop = () => {
            if (this.#socket !== socket)
                return;
            this.#socket = undefined;
            this.#nextConnect = Date.now() + 5000;
            this.stats.disconnected++;
            this.stats.subscriptions = 0;
            this.invalidate();
            socket.close();
        };
        socket.onclose = socket.onerror = drop;
        socket.onopen = () => {
            if (this.#socket !== socket)
                return;
            try {
                for (const [index, key] of keys.entries()) {
                    const frame = JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: "accountSubscribe",
                        params: [key, { commitment: "confirmed", encoding: "base64" }] });
                    b.sentBytes += Buffer.byteLength(frame);
                    b.enforceBytes();
                    socket.send(frame);
                }
            }
            catch {
                drop();
            }
        };
        socket.onmessage = event => {
            if (this.#socket !== socket)
                return;
            try {
                if (typeof event.data !== "string")
                    return drop();
                b.socketData(Buffer.byteLength(event.data));
                if (!this.#streamAvailable())
                    return drop();
                const m = JSON.parse(event.data);
                if (m.jsonrpc !== "2.0")
                    return drop();
                if (pending.delete(m.id)) {
                    if (m.error || !Number.isSafeInteger(m.result) || m.result < 0 || subscriptions.has(m.result)) {
                        if (m.id === 1)
                            return drop();
                        this.stats.errors++;
                        return;
                    }
                    subscriptions.set(m.result, m.id);
                    this.stats.subscriptions = subscriptions.size;
                    if (m.id === 1)
                        this.stats.connections++;
                    return;
                }
                const id = subscriptions.get(m.params?.subscription);
                if (m.method !== "accountNotification" || !id)
                    return;
                const n = m.params.result?.context?.slot;
                if (!slot(n))
                    return;
                if (id !== 1) {
                    this.stats.accountUpdates++;
                    this.invalidate();
                    this.progress.advance(n);
                    this.hint(n);
                    return;
                }
                this.#lastPush = Date.now();
                this.progress.advance(n);
                this.stats.confirmed = Math.max(n, this.stats.confirmed);
                if (this.#target && n >= this.#target)
                    this.tick();
            }
            catch {
                drop();
            }
        };
    }
    async #read(method: string, params: unknown[], signal: AbortSignal) {
        const b = this.#budget;
        this.stats.reads++;
        const response = await b.request(b.rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
            redirect: "error", signal, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        if (!response.ok)
            throw Error("Background read failed");
        const data = await response.json();
        if (data.jsonrpc !== "2.0" || data.id !== 1 || data.error || !slot(data.result?.context?.slot))
            throw Error("Invalid background read");
        this.progress.advance(data.result.context.slot);
        return data.result;
    }
    async #refresh(generation: string, at: number, epoch: number, minSlot: number) {
        const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(950)]);
        const hash = await this.#read("getLatestBlockhash", [{ commitment: "confirmed", ...(minSlot && { minContextSlot: minSlot }) }], signal);
        if (!this.#available() || epoch !== this.#epoch || !this.#enabled() || generation !== this.#generation() ||
            hash.context.slot < minSlot || !slot(hash.value?.lastValidBlockHeight) || typeof hash.value.blockhash !== "string")
            return void this.stats.discarded++;
        const { context, value } = await this.#read("getMultipleAccounts", [this.#accounts,
            { encoding: "base64", commitment: "confirmed", minContextSlot: hash.context.slot }], signal);
        if (signal.aborted || !this.#available() || !this.#enabled() || generation !== this.#generation() ||
            epoch !== this.#epoch || context.slot < hash.context.slot || context.slot - hash.context.slot > 32 ||
            !Array.isArray(value) || value.length !== this.#accounts.length || (this.#nonce && !value.at(-1)) ||
            Date.now() - at > 1000)
            return void this.stats.discarded++;
        const nonce = this.#nonce ? { context, value: value.at(-1) } : undefined;
        this.#warm = { generation, at, hash, wallet: { context, value: this.#nonce ? value.slice(0, -1) : value }, nonce };
        this.stats.batches++;
        this.stats.lastRefresh = at;
        this.stats.lastBank = hash.context.slot;
    }
    prefetchFees(id: number, keys: string[]) {
        const generation = this.#generation(), at = Date.now(), epoch = this.#epoch;
        if (!generation || !this.#enabled() || !this.#available() || this.#loading.has(id) ||
            at - (this.#lastFee.get(id) ?? 0) < 1000 || this.#loading.size >= 2)
            return;
        this.#lastFee.set(id, at);
        this.stats.reads++;
        this.stats.feeReads++;
        const b = this.#budget;
        const work = (async () => {
            const res = await b.request(b.rpcUrl, { method: "POST", redirect: "error",
                headers: { "content-type": "application/json" },
                signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(800)]),
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getRecentPrioritizationFees", params: [keys] }) });
            if (!res.ok)
                return;
            const data = await res.json();
            if (data.jsonrpc === "2.0" && data.id === 1 && !data.error && Array.isArray(data.result) &&
                data.result.length && epoch === this.#epoch && generation === this.#generation() &&
                !this.#closed && this.#enabled() && Date.now() - at <= 1000)
                this.#fees.set(id, { generation, at, keys: JSON.stringify(keys), rows: data.result });
        })().catch(() => { this.stats.errors++; }).finally(() => { this.#loading.delete(id); });
        this.#loading.set(id, work);
    }
    takeFees(id: number, keys: string[], generation: string, bank: number) {
        const f = this.#fees.get(id);
        if (!f || this.#closed || !this.#enabled() || f.generation !== generation ||
            generation !== this.#generation() || Date.now() < f.at || Date.now() - f.at > 1000 ||
            f.keys !== JSON.stringify(keys) || !f.rows.some(r => slot(r?.slot) && Math.abs(bank - r.slot) <= 64 &&
            Number.isSafeInteger(r.prioritizationFee) && r.prioritizationFee >= 0))
            return;
        this.stats.feeHits++;
        return f.rows;
    }
    hint(slot: number) {
        if (this.#closed || !Number.isSafeInteger(slot) || slot <= 0)
            return;
        const generation = this.#generation();
        if (!generation)
            return;
        if (this.#target && this.#targetGeneration === generation && Date.now() < this.#targetUntil)
            return;
        if (this.#warm && this.#warm.generation === generation && this.#warm.hash.context.slot >= slot &&
            Date.now() - this.#warm.at < 800)
            return;
        this.stats.demand++;
        this.#targetGeneration = generation;
        this.#target = slot;
        this.#targetUntil = Date.now() + 1000;
        this.tick();
    }
    tick() {
        try {
            const now = Date.now();
            if (!this.#streamAvailable() || !this.#enabled()) {
                this.invalidate();
                this.#socket?.close();
                this.#socket = undefined;
                return;
            }
            if (this.#socket && now - this.#lastPush > 15000)
                this.#socket.close();
            if (!this.#socket && now >= this.#nextConnect)
                this.#open();
            const generation = this.#generation();
            if (!generation || this.#work)
                return this.#work;
            if (this.#targetGeneration !== generation || now >= this.#targetUntil)
                this.#target = 0;
            if (this.#seeded && !this.#target)
                return;
            if (now - this.#lastStart < 300 || this.progress.slot < this.#target)
                return;
            const minSlot = this.#target;
            this.#target = 0;
            this.#seeded = true;
            if (!this.#available()) {
                this.stats.budgetSkips++;
                return;
            }
            this.#lastStart = now;
            this.#work = this.#refresh(generation, now, this.#epoch, minSlot)
                .catch(() => { this.stats.errors++; }).finally(() => { this.#work = undefined; });
            return this.#work;
        }
        catch {
            this.stats.errors++;
        }
    }
    start() {
        this.tick();
        this.#heartbeat = setInterval(() => this.tick(), 500).unref();
    }
    async close() {
        this.#closed = true;
        this.invalidate();
        clearInterval(this.#heartbeat);
        this.#abort.abort();
        this.#socket?.close();
        this.#socket = undefined;
        await Promise.all([this.#work, ...this.#loading.values()]);
    }
}
