type Price = {
    usdPrice?: string;
    blockId?: number;
};
type Bounds = {
    lower: string;
    upper: string;
    slot: number;
    latestSlot?: number;
};
export type PriceBatch = {
    bounds: Map<string, Bounds>;
    atMs: number;
};
export type PriceMarket = {
    col: string;
    debt: string;
};
export function parsePriceBounds(text: string, tokens: string[], slot: number, reject?: (mint: string, reason: string, providerSlot?: number) => void) {
    const source: Record<string, Price | null> = JSON.parse(text.replace(/"usdPrice":\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g, '"usdPrice":"$1"'));
    const bounds = new Map<string, Bounds>();
    for (const token of tokens) {
        const row = source[token], value = row?.usdPrice, block = row?.blockId;
        if (!row) {
            reject?.(token, "mint-absent");
            continue;
        }
        if (typeof block !== "number" || !Number.isSafeInteger(block) || block <= 0) {
            reject?.(token, "invalid-provider-slot");
            continue;
        }
        if (Math.abs(block - slot) > 48) {
            reject?.(token, block < slot ? "price-behind-bank" : "price-ahead-of-bank", block);
            continue;
        }
        if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) {
            reject?.(token, "invalid-usd-price", block);
            continue;
        }
        const [whole, fraction = ""] = value.split(".");
        const raw = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
        if (raw <= 0n) {
            reject?.(token, "price-below-one-microdollar", block);
            continue;
        }
        bounds.set(token, { slot: block, lower: String(raw * 9950n / 10000n),
            upper: String(((raw + 1n) * 10050n + 9999n) / 10000n) });
    }
    return bounds;
}
export function marketPrice(batch: PriceBatch, market: PriceMarket, mints: readonly string[], slot: number, now: number, prepared: boolean) {
    if (!Number.isSafeInteger(batch.atMs) || batch.atMs > now || now - batch.atMs > 60000)
        return;
    const [sol, cash, debt, col] = [mints[0], mints[1], market.debt, market.col].map(k => batch.bounds.get(k));
    if (!sol || !cash || !debt || !col)
        return;
    const slots = [sol, cash, debt, col].flatMap(v => [v.slot, v.latestSlot ?? v.slot]);
    if (slots.some(s => Math.abs(s - slot) > 48 || (prepared && s > slot)))
        return;
    return { slot: Math.min(...slots), atMs: batch.atMs, lower: cash.lower, usdcUpper: cash.upper, solUpper: sol.upper,
        debtUpper: debt.upper, debtLower: debt.lower, collateralUpper: col.upper, collateralLower: col.lower,
        eurcUpper: market.debt === mints[2] ? debt.upper : undefined };
}
export type AdmittedMarkEntry = Readonly<{
    generation: string;
    market: number;
}>;
export type AdmittedMarkLookup = {
    status: "Ready";
    mark: NonNullable<ReturnType<typeof marketPrice>>;
    entry: AdmittedMarkEntry;
} | {
    status: "AwaitBank";
    minSlot: number;
    expiresAtMs: number;
    entry: AdmittedMarkEntry;
} | {
    status: "Missing";
    reason: "missing" | "generation" | "invalid-query" | "bank-regression" | "invalid-time" | "expired" | "missing-price" | "invalid-price-slot" | "slot-distance" | "incompatible-slots" | "invalid-price";
};
type AdmittedBatch = {
    entry: AdmittedMarkEntry;
    source: PriceBatch;
    batch: PriceBatch;
};
export class AdmittedMarks {
    readonly #markets: Set<number>;
    readonly #entries = new Map<number, AdmittedBatch>();
    readonly #banks = new Map<number, number>();
    #generation?: string;
    constructor(markets: readonly number[]) {
        if (!markets.length || new Set(markets).size !== markets.length ||
            markets.some(id => !Number.isSafeInteger(id) || id <= 0))
            throw Error("Invalid admitted price markets");
        this.#markets = new Set(markets);
    }
    private known(market: number) {
        if (!this.#markets.has(market))
            throw Error("Unknown admitted price market");
    }
    admit(batch: PriceBatch, generation: string, market: number): AdmittedMarkEntry {
        this.known(market);
        if (!generation)
            throw Error("Missing admitted price generation");
        if (this.#generation !== generation) {
            this.#entries.clear();
            this.#banks.clear();
            this.#generation = generation;
        }
        if (this.matches(batch, generation, market))
            return this.#entries.get(market)!.entry;
        const copy: PriceBatch = { atMs: batch.atMs, bounds: new Map([...batch.bounds].map(([mint, bounds]) => [mint, { ...bounds }])) };
        const entry = Object.freeze({ generation, market });
        this.#entries.set(market, { entry, source: batch, batch: copy });
        return entry;
    }
    current(entry: AdmittedMarkEntry | undefined, generation: string, market: number) {
        this.known(market);
        return !!entry && generation === this.#generation && entry.generation === generation &&
            entry.market === market && this.#entries.get(market)?.entry === entry;
    }
    matches(batch: PriceBatch, generation: string, market: number) {
        this.known(market);
        const stored = this.#entries.get(market);
        if (!stored || !this.current(stored.entry, generation, market) || stored.source !== batch ||
            stored.batch.atMs !== batch.atMs || stored.batch.bounds.size !== batch.bounds.size)
            return false;
        for (const [mint, bounds] of stored.batch.bounds) {
            const source = batch.bounds.get(mint);
            if (!source || source.lower !== bounds.lower || source.upper !== bounds.upper || source.slot !== bounds.slot || source.latestSlot !== bounds.latestSlot)
                return false;
        }
        return true;
    }
    inspect(market: PriceMarket & {
        id: number;
    }, mints: readonly string[], slot: number, now: number, generation: string): AdmittedMarkLookup {
        this.known(market.id);
        const stored = this.#entries.get(market.id);
        if (!stored)
            return { status: "Missing", reason: "missing" };
        if (!this.current(stored.entry, generation, market.id))
            return { status: "Missing", reason: "generation" };
        if (!Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(now) || now < 0)
            return { status: "Missing", reason: "invalid-query" };
        if (slot < (this.#banks.get(market.id) ?? 0))
            return { status: "Missing", reason: "bank-regression" };
        this.#banks.set(market.id, slot);
        if (!Number.isSafeInteger(stored.batch.atMs) || stored.batch.atMs > now)
            return { status: "Missing", reason: "invalid-time" };
        if (now - stored.batch.atMs > 60000)
            return { status: "Missing", reason: "expired" };
        const required = [mints[0], mints[1], market.debt, market.col].map(mint => stored.batch.bounds.get(mint));
        if (required.some(value => !value))
            return { status: "Missing", reason: "missing-price" };
        const slots = required.flatMap(value => [value!.slot, value!.latestSlot ?? value!.slot]);
        if (slots.some(value => !Number.isSafeInteger(value) || value <= 0))
            return { status: "Missing", reason: "invalid-price-slot" };
        if (slots.some(value => Math.abs(value - slot) > 48))
            return { status: "Missing", reason: "slot-distance" };
        const minSlot = Math.max(...slots);
        if (minSlot > slot) {
            if (minSlot - Math.min(...slots) > 48)
                return { status: "Missing", reason: "incompatible-slots" };
            return { status: "AwaitBank", minSlot, expiresAtMs: stored.batch.atMs + 60000, entry: stored.entry };
        }
        const mark = marketPrice(stored.batch, market, mints, slot, now, true);
        return mark ? { status: "Ready", mark, entry: stored.entry } : { status: "Missing", reason: "invalid-price" };
    }
    take(market: PriceMarket & {
        id: number;
    }, mints: readonly string[], slot: number, now: number, generation: string) {
        const result = this.inspect(market, mints, slot, now, generation);
        return result.status === "Ready" ? { mark: result.mark, entry: result.entry } : undefined;
    }
}
export class PreparedMarks {
    private latest?: {
        generation: number | string;
        batch: PriceBatch;
    };
    private pending?: Promise<void>;
    get refreshing() { return this.pending !== undefined; }
    private nextAt = 0;
    readonly stats = { refreshes: 0, failures: 0, discarded: 0, hits: 0, misses: 0 };
    refresh(now: number, interval: number, generation: number | string, current: () => boolean, read: () => Promise<PriceBatch>) {
        if (this.pending || now < this.nextAt || !current())
            return;
        this.nextAt = now + interval;
        this.stats.refreshes++;
        this.pending = read().then(batch => {
            if (current())
                this.latest = { generation, batch };
            else
                this.stats.discarded++;
        }).catch(() => { this.stats.failures++; }).finally(() => { this.pending = undefined; });
    }
    take(market: PriceMarket, mints: readonly string[], slot: number, now: number, generation: number | string, admitted?: (batch: PriceBatch) => boolean) {
        const last = this.latest;
        const mark = last && last.generation === generation && (!admitted || admitted(last.batch))
            ? marketPrice(last.batch, market, mints, slot, now, true) : undefined;
        if (mark)
            this.stats.hits++;
        else
            this.stats.misses++;
        return mark;
    }
    async drain() { await this.pending; }
}
export class MissingPriceRecovery<M extends PriceMarket & {
    id: number;
}> {
    private readonly missingGeneration = new Map<number, string>();
    private readonly worker = new PreparedMarks();
    private readonly markets: readonly M[];
    private readonly mints: readonly string[];
    constructor(markets: readonly M[], mints: readonly string[]) { this.markets = markets; this.mints = mints; }
    get refreshing() { return this.worker.refreshing; }
    get stats() { return { reads: this.worker.stats.refreshes, failed: this.worker.stats.failures, discarded: this.worker.stats.discarded, recovered: this.recovered }; }
    private recovered = 0;
    missing(id: number, generation: string) { this.missingGeneration.set(id, generation); }
    needs(id: number, generation: string) { return this.missingGeneration.get(id) === generation; }
    clear(id: number) { this.missingGeneration.delete(id); }
    drain() { return this.worker.drain(); }
    refresh(slot: number, generation: string, interval: number, current: () => boolean, read: (tokens: string[]) => Promise<PriceBatch>, publish: (b: PriceBatch, m: M) => Promise<unknown>, wake: (m: M) => void) {
        if (this.refreshing)
            return;
        const targets = this.markets.filter(m => this.needs(m.id, generation));
        if (!targets.length)
            return;
        this.worker.refresh(Date.now(), interval, generation, current, async () => {
            const tokens = [...new Set([this.mints[0], this.mints[1], ...targets.flatMap(m => [m.debt, m.col])])];
            const batch = await read(tokens);
            for (const market of targets) {
                if (!current())
                    break;
                if (!this.needs(market.id, generation) || !marketPrice(batch, market, this.mints, slot, Date.now(), false))
                    continue;
                await publish(batch, market);
                if (!current())
                    break;
                this.clear(market.id);
                this.recovered++;
                wake(market);
            }
            return batch;
        });
    }
}
