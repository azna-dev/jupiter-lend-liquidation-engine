import { releaseDigest } from "./release-digests.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { PublicKey } from "@solana/web3.js";
import { marketTokenProgram, usdgMint, verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { fixedPoolKeys, whirlpoolProgram, canonicalWhirlpoolTicks, sparseWhirlpoolTicks, type Capture, type Account } from "./eurc-pool-wire.ts";
import type { FixedLeg } from "./eurc-pools.ts";
import { CLOCK, MissingPlanningAccount, UnsupportedPlanningCapability, type FixtureBank } from "./fixture-bank.ts";
import type { ActorJob } from "./actor-market-plan.ts";
import type { ShadowCapture } from "./shadow-bank.ts";
type Kernel = {
    memory: WebAssembly.Memory;
    input_offset(): number;
    output_offset(): number;
    clear(): void;
    install(slot: number, kind: number, len: number): number;
    exact_out(pool: number, mintA: number, mintB: number, vaultA: number, vaultB: number, t0: number, t1: number, t2: number, direction: number, decimalsA: number, decimalsB: number, output: bigint, bps: number, time: bigint): number;
};
const capacity = 96;
const whirl = String(whirlpoolProgram);
const observed = channel("jupiter.actor.native-quote");
let module: WebAssembly.Module | undefined;
export function prepareQuoteModule() {
    if (!module) {
        const data = readFileSync(new URL("../config/actor-quote.wasm", import.meta.url));
        if (createHash("sha256").update(data).digest("hex") !== releaseDigest("quoteWasm"))
            throw Error("Native Orca artifact digest mismatch");
        module = new WebAssembly.Module(data);
    }
    return module;
}
function newKernel() {
    return new WebAssembly.Instance(prepareQuoteModule()).exports as unknown as Kernel;
}
type QuoteValue = {
    tokenOut: bigint;
    tokenEstIn: bigint;
    tokenMaxIn: bigint;
    tradeFee: bigint;
    tradeFeeRateMin: number;
    tradeFeeRateMax: number;
};
type DerivedQuote = {
    inputs: string;
    accounts: symbol[];
    value: QuoteValue;
};
type Entry = {
    identity: symbol;
    quote?: DerivedQuote;
    slot: number;
    kind: number;
    version: number | null;
    encoded: string;
    bank: string;
    keys?: {
        identity: string;
        values: string[];
    };
};
type Resident = {
    kernel: Kernel;
    entries: Map<string, Entry>;
    scope: string;
    bank: string;
    content: string;
    slot: number;
    sequence: number;
};
const banks = new WeakMap<object, Resident>();
export type NativeQuote = ReturnType<typeof actorQuote>;
export function actorQuote(bank: FixtureBank, capture: ShadowCapture, job: Pick<ActorJob, "lineage" | "dependencies"> & {
    actor: {
        owner: string;
    };
}) {
    const view = bank.installedView, owner = bank.semanticRuntimeOwner;
    if (!owner || !view || typeof view.bankId !== "string" || !view.bankId || typeof view.contentId !== "string" ||
        view.source !== "native-completed" || view.role !== "primary" || typeof view.sequence !== "number" || !Number.isSafeInteger(view.sequence) ||
        typeof view.registry !== "string" || typeof view.runtimeId !== "string" || typeof view.programSeal !== "string" ||
        view.slot !== capture.slot)
        throw Error("Missing quote runtime identity");
    const versions = new Map(job.dependencies.rows.map(r => [r.address, r]));
    if (versions.size !== job.dependencies.rows.length)
        throw Error("Duplicate quote source identity");
    const bankId = view.bankId;
    const scope = JSON.stringify([job.lineage ?? null, view.source, view.generation, view.registry, view.programSeal, view.runtimeId]);
    const parent = job.dependencies.ancestry.projectionParent;
    let current = banks.get(owner);
    if (!current) {
        current = { kernel: newKernel(), entries: new Map(), scope, bank: view.bankId, content: view.contentId, slot: view.slot, sequence: view.sequence };
        banks.set(owner, current);
    }
    const resident = current;
    const same = resident.bank === view.bankId && resident.content === view.contentId && resident.slot === view.slot && resident.sequence === view.sequence;
    const child = !!job.lineage && parent?.[0] === String(resident.slot) && parent[1] === resident.bank &&
        view.slot > resident.slot && view.sequence > resident.sequence;
    if (resident.scope !== scope || !(same || child)) {
        resident.kernel.clear();
        resident.entries.clear();
    }
    Object.assign(resident, { scope, bank: view.bankId, content: view.contentId, slot: view.slot, sequence: view.sequence });
    function sameSource(snapshot: Capture, key: string) {
        const row = snapshot.accounts[key], source = capture.rows[key], revision = versions.get(key);
        if (!Object.hasOwn(capture.rows, key) && !revision)
            throw new MissingPlanningAccount(key);
        if (!Object.hasOwn(snapshot.accounts, key) || !Object.hasOwn(capture.rows, key) || !revision ||
            revision.exists !== (source !== null) || (source === null ? row !== null : !row || row.owner !== source.owner ||
            row.executable !== source.executable || row.data[1] !== "base64" || row.data[0] !== source.data[0]))
            throw Error("Quote account differs from its admitted bank " + key);
        return { row, version: revision.version };
    }
    return (snapshot: Capture, payer: PublicKey, leg: FixedLeg, amount: bigint, bps: number) => {
        if (bank.installedView?.lease !== view.lease || resident.bank !== view.bankId || resident.content !== view.contentId ||
            snapshot.slot !== view.slot || String(payer) !== job.actor.owner || amount <= 0n || amount >= 1n << 64n ||
            !Number.isInteger(bps) || bps < 0 || bps > 30)
            throw Error("Invalid native quote lease or amount");
        const clock = sameSource(snapshot, CLOCK).row;
        if (!clock || clock.executable || clock.owner !== "Sysvar1111111111111111111111111111111111111")
            throw Error("Invalid quote Clock");
        const clockBytes = Buffer.from(clock.data[0], "base64");
        if (clockBytes.length !== 40 || clockBytes.readBigUInt64LE() !== BigInt(view.slot))
            throw Error("Mixed quote Clock");
        const timestamp = clockBytes.readBigInt64LE(32);
        const counts = { hits: 0, decodes: 0, evictions: 0, tickDecodes: 0 };
        const k = resident.kernel, entries = resident.entries;
        function install(key: string, kind: number, mint?: string, sparseStart?: number): Entry {
            const { row, version } = sameSource(snapshot, key);
            if (row === null ? kind !== 3 || sparseStart === undefined :
                !row || row.executable || row.owner !== (mint ? String(marketTokenProgram(mint)) : whirl))
                throw Error("Invalid native quote account " + key);
            const encoded = row?.data[0] ?? "absent";
            const prev = entries.get(key);
            if (prev && prev.kind === kind && prev.version === version && prev.encoded === encoded &&
                (version !== null || prev.bank === bankId)) {
                entries.delete(key);
                entries.set(key, prev);
                counts.hits++;
                return prev;
            }
            const oldest = !prev && entries.size === capacity ? entries.keys().next().value : undefined;
            const slot = prev?.slot ?? (oldest === undefined ? entries.size : entries.get(oldest)!.slot);
            const expected = [653, 82, 165, 9988][kind], raw = row ? Buffer.from(encoded, "base64") : sparseWhirlpoolTicks(key, leg.pool, sparseStart!);
            const bytes = kind === 3 ? canonicalWhirlpoolTicks(raw) : raw;
            if (mint === usdgMint && kind === 1)
                verifyMarketMint(mint, row!.owner, bytes);
            else if (mint === usdgMint && kind === 2)
                verifyMarketTokenAccount(mint, row!.owner, bytes);
            else if (bytes.length !== expected)
                throw Error("Unknown native quote layout");
            const input = Buffer.from(k.memory.buffer, k.input_offset(), 32 + expected);
            new PublicKey(key).toBuffer().copy(input);
            bytes.copy(input, 32, 0, expected);
            if (k.install(slot, kind, expected) !== 1)
                throw Error("Native quote account refused");
            if (oldest !== undefined) {
                entries.delete(oldest);
                counts.evictions++;
            }
            if (prev)
                entries.delete(key);
            counts.decodes++;
            if (kind === 3)
                counts.tickDecodes++;
            const entry = { identity: Symbol(), slot, kind, version, encoded, bank: bankId };
            entries.set(key, entry);
            return entry;
        }
        const pool = install(leg.pool, 0);
        const structural = JSON.stringify([leg.mintA, leg.mintB, leg.aToB, String(payer)]);
        if (pool.keys?.identity !== structural)
            pool.keys = { identity: structural,
                values: fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, snapshot.accounts[leg.pool] as Account, payer) };
        const keys = pool.keys.values;
        const oracle = sameSource(snapshot, keys[14]);
        if (oracle.row !== null)
            throw new UnsupportedPlanningCapability("Unqualified fixed-fee pool oracle");
        const a = install(keys[5], 1, keys[5]), b = install(keys[6], 1, keys[6]), va = install(keys[8], 2, keys[5]), vb = install(keys[10], 2, keys[6]);
        const [t0, t1, t2] = keys.slice(11, 14).map((key, i) => {
            if (snapshot.accounts[key] !== null)
                return install(key, 3);
            const data = Buffer.from(snapshot.accounts[leg.pool]!.data[0], "base64");
            const step = data.readUInt16LE(41), width = 88 * step;
            const first = Math.floor((data.readInt32LE(81) + (leg.aToB ? 0 : step)) / width) * width;
            return install(key, 3, undefined, first + (leg.aToB ? -1 : 1) * i * width);
        });
        const inputs = JSON.stringify([structural, leg.decimalsA, leg.decimalsB, String(amount), bps, String(timestamp),
            keys[14], oracle.version, oracle.version === null ? view.contentId : null]);
        const accounts = [a.identity, b.identity, va.identity, vb.identity, t0.identity, t1.identity, t2.identity];
        const previous = pool.quote;
        const publish = (coreQuotes: number) => {
            if (observed.hasSubscribers)
                observed.publish({ ...counts, pool: leg.pool, entries: entries.size, capacity, amount: String(amount),
                    time: String(timestamp), slippage: bps, coreQuotes, derivedHits: 1 - coreQuotes });
        };
        if (previous && previous.inputs === inputs && accounts.every((token, i) => previous.accounts[i] === token)) {
            publish(0);
            return { quote: { ...previous.value }, keys: [...keys] };
        }
        const size = k.exact_out(pool.slot, a.slot, b.slot, va.slot, vb.slot, t0.slot, t1.slot, t2.slot, Number(leg.aToB), leg.decimalsA, leg.decimalsB, amount, bps, timestamp);
        if (size !== 40)
            throw Error("Incomplete native exact-output quote");
        const o = Buffer.from(k.memory.buffer, k.output_offset(), size);
        const quote = { tokenOut: o.readBigUInt64LE(), tokenEstIn: o.readBigUInt64LE(8), tokenMaxIn: o.readBigUInt64LE(16),
            tradeFee: o.readBigUInt64LE(24), tradeFeeRateMin: o.readUInt32LE(32), tradeFeeRateMax: o.readUInt32LE(36) };
        pool.quote = { inputs, accounts, value: { ...quote } };
        publish(1);
        return { quote, keys: [...keys] };
    };
}
