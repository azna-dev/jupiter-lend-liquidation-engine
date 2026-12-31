import { withRequestPurpose, currentRequestPurpose, startExecutionSpan } from "./execution-latency.ts";
import { PublicKey, Connection, type AccountInfo, type Commitment, type GetAccountInfoConfig } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { LiveRpc } from "./live-delivery.ts";
import { flashloanPda } from "@jup-ag/lend";
import type { actorMarketGetter } from "./actor-liquidation.ts";
import { readOracleSources } from "./vault-account-decoder.ts";
import { repaymentPath } from "./market-repayment.ts";
import { liveMeteoraEnabled, livePools, livePoolKeys, liveMeteoraWatchKeys } from "./live-meteora.ts";
import { fixedPoolKeys, mints, type Account } from "./eurc-pool-wire.ts";
import { associatedTokenAddress } from "./derived-address.ts";
import { readLiquidationBand } from "./paper-health.ts";
import { sourceAge } from "./oracle-semantics.ts";
import { referenceMarket, monitoredMarket, type ReferenceMarket } from "./market-registry.ts";
import type { ShadowCapture } from "./shadow-bank.ts";
import { classifyMarketSnapshotView, sameSnapshotViewResponse } from "./sdk-snapshot-views.ts";
const clock = "SysvarC1ock11111111111111111111111111111111";
const seeds: Record<number, string[]> = JSON.parse(readFileSync(new URL("../config/market-capture-keys.json", import.meta.url), "utf8"));
class MarketSnapshotConnection extends Connection {
    readonly slot: number;
    readonly #rows: ReadonlyMap<string, AccountInfo<Buffer> | null>;
    readonly #remote: {
        calls: number;
        pending: number;
    };
    readonly #fetch: LiveRpc["sdkFetch"];
    constructor(endpoint: string, fetch: LiveRpc["sdkFetch"], slot: number, rows: ReadonlyMap<string, AccountInfo<Buffer> | null>, qualifyMarketId?: number) {
        const remote = { calls: 0, pending: 0 };
        const qualifiedMarket = qualifyMarketId === undefined ? undefined : referenceMarket(qualifyMarketId);
        super(endpoint, { commitment: "confirmed", disableRetryOnRateLimit: true,
            fetch: async (url, init) => {
                const view = qualifiedMarket ? classifyMarketSnapshotView(init?.body, slot, currentRequestPurpose(), rows.get(qualifiedMarket.oracle), qualifiedMarket.id) : undefined;
                if (!view)
                    remote.calls++;
                remote.pending++;
                try {
                    const response = await fetch(url, init);
                    if (view) {
                        if (!await sameSnapshotViewResponse(view, response, slot))
                            remote.calls++;
                        else
                            startExecutionSpan((qualifiedMarket!.id === 3 ? "eurc" : "market") +
                                (view.method === "simulateTransaction" ? ".qualifiedOracleView" : ".qualifiedHashView"))();
                    }
                    return response;
                }
                catch (error) {
                    if (view)
                        remote.calls++;
                    throw error;
                }
                finally {
                    remote.pending--;
                }
            } });
        this.slot = slot;
        this.#rows = rows;
        this.#remote = remote;
        this.#fetch = fetch;
    }
    readEpoch() { return this.#remote.calls; }
    readsPending() { return this.#remote.pending !== 0; }
    fork(qualifyMarketId?: number) { return new MarketSnapshotConnection(this.rpcEndpoint, this.#fetch, this.slot, this.#rows, qualifyMarketId); }
    #supports(config?: Commitment | GetAccountInfoConfig) {
        if (typeof config === "string")
            return config === "confirmed";
        return (!config?.commitment || config.commitment === "confirmed") && !config?.dataSlice &&
            (config?.minContextSlot ?? 0) <= this.slot && Object.keys(config ?? {}).every(k => ["commitment", "dataSlice", "minContextSlot"].includes(k));
    }
    #copy(key: string) {
        const row = this.#rows.get(key);
        return row ? { ...row, owner: new PublicKey(row.owner.toBytes()), data: Buffer.from(row.data) } : null;
    }
    override async getAccountInfoAndContext(key: PublicKey, config?: Commitment | GetAccountInfoConfig) {
        const k = key.toBase58();
        if (this.#supports(config) && this.#rows.has(k))
            return { context: { slot: this.slot }, value: this.#copy(k) };
        return super.getAccountInfoAndContext(key, config);
    }
    override async getMultipleAccountsInfoAndContext(keys: PublicKey[], config?: Commitment | GetAccountInfoConfig) {
        const addresses = keys.map(k => k.toBase58());
        if (this.#supports(config) && addresses.every(k => this.#rows.has(k)))
            return { context: { slot: this.slot }, value: addresses.map(k => this.#copy(k)) };
        return super.getMultipleAccountsInfoAndContext(keys, config);
    }
}
export function beginMarketLayout(connection: Connection, minSlot: number) {
    if (!(connection instanceof MarketSnapshotConnection) || connection.slot !== minSlot || connection.readsPending())
        return;
    const epoch = connection.readEpoch();
    return () => connection.readEpoch() === epoch && !connection.readsPending();
}
export function forkMarketSnapshot(connection: Connection): {
    connection: Connection;
    slot: number;
} | undefined {
    if (connection instanceof MarketSnapshotConnection)
        return { connection: connection.fork(), slot: connection.slot };
}
export function forkMarketDiscoverySnapshot(connection: Connection, marketId: number): {
    connection: Connection;
    slot: number;
} | undefined {
    if (connection instanceof MarketSnapshotConnection)
        return { connection: connection.fork(marketId), slot: connection.slot };
}
export function forkEurcDiscoverySnapshot(connection: Connection): {
    connection: Connection;
    slot: number;
} | undefined {
    return forkMarketDiscoverySnapshot(connection, 3);
}
function validateSnapshotRequest(keys: string[], slot: number) {
    if (!Number.isSafeInteger(slot) || slot < 0 || keys.length > 100 || keys[0] !== clock)
        throw Error("Invalid SDK snapshot request");
}
function qualifySnapshot(rpc: Pick<LiveRpc, "sdkFetch">, endpoint: string, keys: string[], slot: number, response: Awaited<ReturnType<Connection["getMultipleAccountsInfoAndContext"]>>) {
    const at = response.context.slot, clockData = response.value[0]?.data;
    if (!Number.isSafeInteger(at) || at < slot || at - slot > 32 || clockData?.length !== 40 ||
        clockData.readBigUInt64LE() !== BigInt(at) || response.value.length !== keys.length)
        throw Error("Invalid SDK market snapshot");
    const captured = new Map(keys.map((k, i) => [k, response.value[i]]));
    return new MarketSnapshotConnection(endpoint, rpc.sdkFetch, at, captured);
}
export async function confirmedSdkSnapshot(rpc: Pick<LiveRpc, "sdkFetch">, endpoint: string, keys: string[], slot: number) {
    validateSnapshotRequest(keys, slot);
    const reader = new Connection(endpoint, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: rpc.sdkFetch });
    const response = await reader.getMultipleAccountsInfoAndContext(keys.map(k => new PublicKey(k)), { minContextSlot: slot });
    return qualifySnapshot(rpc, endpoint, keys, slot, response);
}
const eurcOmittedBuiltins = new Set([
    "11111111111111111111111111111111",
    "ComputeBudget111111111111111111111111111111",
    "BPFLoader2111111111111111111111111111111111",
    "BPFLoaderUpgradeab1e11111111111111111111111",
    "NativeLoader1111111111111111111111111111111",
    "Sysvar1111111111111111111111111111111111111",
    "Sysvar1nstructions1111111111111111111111111",
    "SysvarRent111111111111111111111111111111111",
]);
let eurcSnapshotSeeds: readonly string[] | undefined;
function eurcSnapshotKeys(signer: PublicKey, reserve: PublicKey) {
    if (!eurcSnapshotSeeds) {
        const plan = JSON.parse(readFileSync(new URL("../config/network-prepared-markets.json", import.meta.url), "utf8"));
        const markets = Array.isArray(plan.markets) ? plan.markets.filter((m: {
            id?: number;
        }) => m.id === 3) : [];
        const keys = markets[0]?.keys;
        if (markets.length !== 1 || !Array.isArray(keys) || keys.some(k => typeof k !== "string"))
            throw Error("Missing EURC SDK snapshot closure");
        eurcSnapshotSeeds = Object.freeze(keys.filter((k: string) => !eurcOmittedBuiltins.has(k)));
    }
    const keys = [...new Set([clock, ...eurcSnapshotSeeds, String(signer),
            ...mints.map(m => String(associatedTokenAddress(new PublicKey(m), signer))),
            String(associatedTokenAddress(new PublicKey(mints[1]), reserve))])];
    if (keys.length > 100)
        throw Error("EURC SDK snapshot exceeds one bank");
    return keys;
}
export async function eurcBuildConnection(rpc: Pick<LiveRpc, "sdkFetch">, endpoint: string, slot: number, signer: PublicKey, reserve: PublicKey): Promise<Connection> {
    const keys = eurcSnapshotKeys(signer, reserve);
    validateSnapshotRequest(keys, slot);
    const addresses = keys.map(k => new PublicKey(k));
    const reader = new Connection(endpoint, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: rpc.sdkFetch });
    let response: Awaited<ReturnType<Connection["getMultipleAccountsInfoAndContext"]>>;
    try {
        response = await reader.getMultipleAccountsInfoAndContext(addresses, { minContextSlot: slot });
    }
    catch {
        startExecutionSpan("eurc.sdkSnapshotFallback")();
        return reader;
    }
    return qualifySnapshot(rpc, endpoint, keys, slot, response);
}
function marketSnapshotKeys(m: ReferenceMarket) {
    const watched = monitoredMarket(m.id);
    const keys = [...new Set([clock, ...(seeds[m.id] ?? [watched.vaultConfig, watched.vaultState, ...watched.fixedAccounts]), m.oracle, m.col, m.debt, ...m.sources.map(s => s.address),
            ...repaymentPath(m.col, m.debt).map(l => l.pool)])];
    if (keys.length > 100)
        throw Error("Market SDK snapshot exceeds one bank");
    return keys;
}
export async function marketBuildConnection(rpc: Pick<LiveRpc, "sdkFetch">, endpoint: string, m: ReferenceMarket, slot: number, observed?: ShadowCapture) {
    const keys = marketSnapshotKeys(m);
    if (observed && observed.slot >= slot && observed.slot - slot <= 32 &&
        (await import("./shadow-bank.ts")).isFullCaptureFrom(observed, new URL(endpoint).href) &&
        [clock, m.oracle, m.col, m.debt].every(k => Object.hasOwn(observed.rows, k))) {
        const captured = new Map<string, AccountInfo<Buffer> | null>();
        for (const [key, row] of Object.entries(observed.rows)) {
            if (!row) {
                captured.set(key, null);
                continue;
            }
            if (row.data[1] !== "base64" || !/^[0-9]+$/.test(row.lamports) ||
                !Number.isSafeInteger(Number(row.lamports)))
                break;
            captured.set(key, { owner: new PublicKey(row.owner), executable: row.executable,
                data: Buffer.from(row.data[0], "base64"), lamports: Number(row.lamports), rentEpoch: Number(row.rentEpoch) });
        }
        const clk = captured.get(clock)?.data;
        if (captured.size === Object.keys(observed.rows).length && clk?.length === 40 && clk.readBigUInt64LE() === BigInt(observed.slot))
            return new MarketSnapshotConnection(endpoint, rpc.sdkFetch, observed.slot, captured);
    }
    return confirmedSdkSnapshot(rpc, endpoint, keys, slot);
}
export async function readOwnerReviewBank(rpc: Pick<LiveRpc, "read" | "sdkFetch">, endpoint: string, market: ReferenceMarket | undefined, slot: number, signer: PublicKey, reserve: PublicKey, wallet: readonly string[]) {
    const marketKeys = market ? marketSnapshotKeys(market) : eurcSnapshotKeys(signer, reserve);
    validateSnapshotRequest(marketKeys, slot);
    const keys = [...new Set([...marketKeys, ...wallet])];
    if (keys.length > 100)
        return;
    const indices = new Map(keys.map((key, index) => [key, index]));
    let response;
    try {
        response = await withRequestPurpose(market ? "ownerConfirmedBatch" : "eurcSdkSnapshot", () => rpc.read("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed", minContextSlot: slot }]));
    }
    catch (error) {
        if (!market && error instanceof Error && error.message === "Failed Helius getMultipleAccounts (-32602)")
            return;
        throw error;
    }
    if (!Array.isArray(response?.value) || response.value.length !== keys.length || !response.context)
        throw Error("Incomplete owner review bank");
    const rows = marketKeys.map((key): AccountInfo<Buffer> | null => {
        const row = response.value[indices.get(key)!];
        if (row === null)
            return null;
        if (!row || typeof row.owner !== "string" || typeof row.executable !== "boolean" ||
            !Number.isSafeInteger(row.lamports) || row.lamports < 0 ||
            (row.rentEpoch !== undefined && (!Number.isInteger(row.rentEpoch) || row.rentEpoch < 0)) ||
            !Array.isArray(row.data) || row.data.length !== 2 || row.data[1] !== "base64" || typeof row.data[0] !== "string")
            throw Error("Invalid owner market account");
        const owner = new PublicKey(row.owner), data = Buffer.from(row.data[0], "base64");
        if (owner.toBase58() !== row.owner || data.toString("base64") !== row.data[0])
            throw Error("Invalid owner market encoding");
        return { owner, data, lamports: row.lamports, executable: row.executable, rentEpoch: row.rentEpoch };
    });
    const sdk = qualifySnapshot(rpc, endpoint, marketKeys, slot, { context: response.context, value: rows });
    return { raw: { context: response.context, value: wallet.map(key => response.value[indices.get(key)!]) }, sdk };
}
export class PlannerReads {
    readonly #source: Pick<LiveRpc, "sdkFetch">;
    readonly #requests = new Map<string, {
        hash: string;
        purpose: string;
    }>();
    readonly #startSecond = Math.floor(Date.now() / 1000);
    #reusable = true;
    #bytes = 0;
    constructor(source: Pick<LiveRpc, "sdkFetch">) { this.#source = source; }
    private async fingerprint(response: Response) {
        if (!response.ok)
            return null;
        const raw = await response.text();
        return createHash("sha256").update(raw).digest("hex");
    }
    readonly sdkFetch: LiveRpc["sdkFetch"] = async (url, init) => {
        const response = await this.#source.sdkFetch(url, init);
        if (this.#reusable) {
            const body = String(init?.body);
            this.#bytes += Buffer.byteLength(body);
            if (this.#requests.size >= 64 || this.#bytes > 256 * 1024)
                this.#reusable = false;
            else {
                const hash = await this.fingerprint(response.clone());
                if (!hash || (this.#requests.has(body) && this.#requests.get(body)?.hash !== hash))
                    this.#reusable = false;
                else
                    this.#requests.set(body, { hash, purpose: currentRequestPurpose() });
            }
        }
        return response;
    };
    async current() {
        if (!this.#reusable || !this.#requests.size || Math.floor(Date.now() / 1000) !== this.#startSecond)
            return false;
        for (const [body, { hash, purpose }] of this.#requests) {
            const response = await withRequestPurpose("plannerReplay." + purpose, () => this.#source.sdkFetch("", { method: "POST", body }));
            if (await this.fingerprint(response) !== hash)
                return false;
        }
        return Math.floor(Date.now() / 1000) === this.#startSecond;
    }
}
const pub = (s: string) => new PublicKey(s);
const row = (a: AccountInfo<Buffer>): Account => ({ owner: String(a.owner), lamports: a.lamports, executable: a.executable, data: [a.data.toString("base64"), "base64"] });
export async function readMarketPoolBank(connection: Connection, m: ReferenceMarket, signer: PublicKey, minSlot: number) {
    const path = repaymentPath(m.col, m.debt);
    const venueEnabled = liveMeteoraEnabled(m.id, minSlot);
    const poolKeys = path.map(p => pub(p.pool));
    const venues = venueEnabled ? livePools.filter(p => [m.col, m.debt, mints[1]].includes(p.mintA) && [m.col, m.debt, mints[1]].includes(p.mintB)) : [];
    poolKeys.push(...venues.map(p => pub(p.address)));
    const initial = await connection.getMultipleAccountsInfoAndContext(poolKeys, { minContextSlot: minSlot });
    const keys = new Set([clock, String(flashloanPda.getFlashloanAdmin("main")), m.oracle, ...m.sources.map(s => s.address), m.col, m.debt]);
    for (const [i, leg] of path.entries()) {
        const a = initial.value[i];
        if (!a)
            throw Error("Missing repayment pool");
        const pk = fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, row(a), signer);
        for (const index of [4, 5, 6, 8, 10, 11, 12, 13, 14])
            keys.add(pk[index]);
    }
    for (const [i, pool] of venues.entries()) {
        const state = initial.value[path.length + i];
        if (!state || String(state.owner) !== pool.program)
            continue;
        const dependencies = livePoolKeys(pool, state.data, signer, pool.mintA === m.col ? m.col : mints[1]);
        if (dependencies.every(k => liveMeteoraWatchKeys.includes(k)))
            for (const key of dependencies)
                keys.add(key);
    }
    const addresses = [...keys];
    const bank = await connection.getMultipleAccountsInfoAndContext(addresses.map(pub), { minContextSlot: initial.context.slot });
    const slot = bank.context.slot, accounts = Object.fromEntries(addresses.map((k, i) => [k, bank.value[i] ? row(bank.value[i]!) : null]));
    const clk = Buffer.from(accounts[clock]?.data[0] ?? "", "base64");
    if (slot < minSlot || slot - minSlot > 32 || clk.length !== 40 || clk.readBigUInt64LE() !== BigInt(slot))
        throw Error("Incoherent market capture");
    return { accounts, slot };
}
export async function readMarketState(connection: Connection, m: ReferenceMarket, signer: PublicKey, minSlot: number, validatedBlockhash?: string, nativeGetter?: typeof actorMarketGetter, experimentalMarketDecisions = false) {
    const poolBank = await readMarketPoolBank(connection, m, signer, minSlot);
    const { accounts, slot } = poolBank;
    const clk = Buffer.from(accounts[clock]!.data[0], "base64");
    for (const src of m.sources) {
        const v = accounts[src.address];
        if (!v)
            throw Error("Missing market oracle source");
        sourceAge(src, pub(v.owner), Buffer.from(v.data[0], "base64"), slot, Number(clk.readBigInt64LE(32)), clk.readBigUInt64LE(16));
    }
    const oracle = pub(m.oracle), oracleRow = accounts[m.oracle];
    if (!oracleRow || oracleRow.executable)
        throw Error("Missing market oracle");
    const actor = nativeGetter?.(m, oracleRow);
    if (!actor) {
        const actual = await readOracleSources(connection, oracle, slot);
        if (actual.length !== m.sources.length || actual.some((a, i) => String(a.source) !== m.sources[i].address ||
            a.invert !== m.sources[i].invert || Object.keys(a.sourceType)[0] !== m.sources[i].type))
            throw Error("Oracle configuration changed");
    }
    const sources = m.sources.map(s => pub(s.address));
    const h = await readLiquidationBand(connection, m.id, m, oracle, Buffer.from(oracleRow.data[0], "base64"), sources, slot, undefined, validatedBlockhash, actor);
    if (h.slot < slot || h.slot - minSlot > 32)
        throw Error("Incoherent market health bank");
    if (h.classification !== "inside-liquidation-band" && !experimentalMarketDecisions)
        throw Error("Market is outside the eligible liquidation interval");
    return { poolBank, threshold: h.liquidationTick, oracleRate: h.rate };
}
