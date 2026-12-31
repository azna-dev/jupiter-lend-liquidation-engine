import { releaseDigest } from "./release-digests.ts";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { CLOCK, type FixtureBank } from "./fixture-bank.ts";
import { sealedExecutableRow, type ShadowCapture } from "./shadow-bank.ts";
import { sameRow, type CaptureRow } from "./shadow-state.ts";
import type { ActorJob } from "./actor-market-plan.ts";
import type { EconomicRoute } from "./actor-semantic-cache.ts";
import { planDigest, routeFor } from "./prepared-opportunity.ts";
import { prepareMessageChecker, type PreparedTerms } from "./prepared-message.ts";
const marketRegistry = JSON.parse(readFileSync(new URL("../config/network-prepared-markets.json", import.meta.url), "utf8")).markets as {
    id: number;
    keys: string[];
}[];
const subscribed = new Set(marketRegistry.flatMap(m => m.keys));
const events = channel("jupiter.actor.scoped-compiler");
type Kernel = {
    memory: WebAssembly.Memory;
    input_buffer(n: number): number;
    execute(): number;
    output_buffer(): number;
};
let module: WebAssembly.Module | undefined;
export function prepareScopedModule() {
    if (!module) {
        const bytes = readFileSync(new URL("../config/actor-scoped.wasm", import.meta.url));
        if (createHash("sha256").update(bytes).digest("hex") !== releaseDigest("compilerWasm"))
            throw Error("Scoped compiler artifact mismatch");
        module = new WebAssembly.Module(bytes);
    }
    return module;
}
function newEngine() {
    return new WebAssembly.Instance(prepareScopedModule()).exports as unknown as Kernel;
}
function integer(n: bigint, width: number) {
    const b = Buffer.alloc(width);
    if (width === 2)
        b.writeUInt16LE(Number(n));
    else if (width === 4)
        b.writeUInt32LE(Number(n));
    else
        b.writeBigUInt64LE(n);
    return b;
}
const key = (address: string) => new PublicKey(address).toBuffer();
function request(k: Kernel, op: number, ...parts: Buffer[]) {
    const length = parts.reduce((n, part) => n + part.length, 10);
    const input = k.input_buffer(length);
    if (!input)
        throw Error("Actor compiler frame exceeds capacity");
    const frame = Buffer.from(k.memory.buffer, input, length);
    frame[0] = 1;
    frame[1] = op;
    frame.writeBigUInt64LE(1n, 2);
    let offset = 10;
    for (const part of parts) {
        frame.set(part, offset);
        offset += part.length;
    }
    const n = k.execute();
    const result = Buffer.from(new Uint8Array(k.memory.buffer, k.output_buffer(), Math.abs(n)));
    if (n < 0)
        throw Error("Scoped native compiler: " + result.toString("utf8"));
    return result;
}
const bankKey = (slot: number, id: string) => Buffer.concat([integer(BigInt(slot), 8), integer(BigInt(id), 8)]);
function account(row: CaptureRow | null, addressBytes: (value: string) => Buffer) {
    if (!row)
        return Buffer.from([0]);
    const data = Buffer.from(row.data[0], "base64");
    return Buffer.concat([Buffer.from([1]), addressBytes(row.owner), integer(BigInt(row.lamports), 8), Buffer.from([Number(row.executable)]),
        integer(BigInt(data.length), 4), data, integer(BigInt(row.rentEpoch), 8)]);
}
function lateTerms(t: EconomicRoute["terms"], blockhash: string): PreparedTerms {
    const reserve = BigInt(t.reserveUsdcFloor);
    const swaps = "swaps" in t ? t.swaps.map(s => ({ amount: BigInt(s.amountOut), threshold: BigInt(s.maximumIn) })) :
        [{ amount: BigInt(t.maximumUsdc) + reserve, threshold: BigInt(t.maximumCollateralIn) },
            { amount: BigInt(t.principal) + BigInt(t.flashFee) - BigInt(t.guaranteedUnused), threshold: BigInt(t.maximumUsdc) }];
    return { blockhash, collateralPerDebt: BigInt(t.collateralPerDebt), swaps, reserveUnits: reserve };
}
function encodedTerms(t: PreparedTerms) {
    const floor = t.collateralPerDebt;
    if (floor === null || floor <= 0n || floor >= 1n << 128n)
        throw Error("Invalid actor collateral floor");
    return Buffer.concat([key(t.blockhash), integer(floor & ((1n << 64n) - 1n), 8), integer(floor >> 64n, 8),
        ...t.swaps.flatMap(s => [integer(s.amount, 8), integer(s.threshold, 8)]), integer(t.reserveUnits, 8)]);
}
type Witness = {
    version: number | null;
    row: CaptureRow | null;
};
type Session = {
    kernel: Kernel;
    scope: string;
    slot: number;
    bank: string;
    content: string;
    sequence: number;
    rows: Map<string, Witness>;
    revision?: Buffer;
    depth: number;
    root: readonly string[];
};
const sessions = new WeakMap<object, Session>();
const sameBank = (pair: readonly string[] | null, slot: number, id: string) => pair?.[0] === String(slot) && pair[1] === id;
export function compileActorRoute(bank: FixtureBank, capture: ShadowCapture, job: ActorJob, market: number, route: EconomicRoute) {
    const view = bank.installedView, owner = bank.semanticRuntimeOwner, planning = job.financial.planning;
    if (!owner || !view || view.role !== "primary" || view.source !== "native-completed" || typeof view.bankId !== "string" || !view.bankId || typeof view.registry !== "string" ||
        typeof view.programSeal !== "string" || typeof view.contentId !== "string" || typeof view.runtimeId !== "string" || view.generation !== job.financial.generation || typeof view.sequence !== "number" || !Number.isSafeInteger(view.sequence) ||
        view.slot !== capture.slot || !planning?.qualified?.includes(route.terms.principal) || Date.now() > job.financial.expiresAtMs)
        throw Error("Unavailable native message context");
    const encodedKeys = new Map<string, Buffer>();
    function addressBytes(value: string) {
        let bytes = encodedKeys.get(value);
        if (!bytes) {
            bytes = key(value);
            encodedKeys.set(value, bytes);
        }
        return bytes;
    }
    const sequence = view.sequence!, current = bankKey(view.slot, view.bankId);
    const { ancestry } = job.dependencies;
    const rows = new Map<string, Witness>();
    for (const { address, version, exists } of job.dependencies.rows) {
        const row = capture.rows[address];
        if (rows.has(address) || !Object.hasOwn(capture.rows, address) || exists !== (row !== null))
            throw Error("Incomplete native message witness");
        rows.set(address, { version, row });
    }
    if (rows.size !== Object.keys(capture.rows).length || !rows.has(CLOCK))
        throw Error("Missing native message closure");
    for (const { address } of route.message.accounts) {
        if (rows.has(address))
            continue;
        const row = sealedExecutableRow(address, view.programSeal);
        if (!row)
            return bank.missingDependency(address);
        rows.set(address, { row, version: null });
    }
    const ordered = [...rows.keys()].sort();
    const scope = planDigest([market, view.source, view.generation, view.registry, view.runtimeId, view.programSeal, job.lineage ?? null,
        job.actor, job.financial.activation, job.financial.policySha256, planning.policy, planning.branchProfile ?? null, planning.tip ?? 0, ordered]);
    let session = sessions.get(owner);
    const same = session && session.slot === view.slot && session.bank === view.bankId && session.content === view.contentId && session.sequence === sequence;
    const child = session && job.lineage && sameBank(ancestry.projectionParent, session.slot, session.bank) && view.slot > session.slot &&
        sequence > session.sequence && session.depth < 64 && (sameBank(ancestry.root, view.slot, view.bankId) ||
        sameBank(ancestry.root, session.slot, session.bank) || ancestry.root.join("/") === session.root.join("/"));
    let rebased = false, registered = false;
    sessions.delete(owner);
    if (!session || session.scope !== scope || !(same || child)) {
        const kernel = newEngine();
        request(kernel, 0);
        request(kernel, 14, current, integer(BigInt(ordered.length), 2), ...ordered.flatMap(k => [addressBytes(k), account(rows.get(k)!.row, addressBytes)]));
        session = { kernel, scope, slot: view.slot, bank: view.bankId, content: view.contentId, sequence, rows: new Map(), depth: 0, root: ancestry.root };
    }
    else if (!same) {
        const parent = bankKey(session.slot, session.bank);
        request(session.kernel, 5, current, parent);
        for (const [address, next] of rows) {
            const old = session.rows.get(address)!;
            if (!sameRow(old.row, next.row)) {
                request(session.kernel, 15, current, addressBytes(address), integer(BigInt(next.version ?? sequence), 8), account(next.row, addressBytes));
            }
        }
        request(session.kernel, 7, current);
        if (sameBank(ancestry.root, view.slot, view.bankId) || sameBank(ancestry.root, session.slot, session.bank)) {
            request(session.kernel, 9, sameBank(ancestry.root, view.slot, view.bankId) ? current : parent);
            rebased = true;
        }
        session.depth++;
    }
    const raw = Buffer.from(route.message.messageBase64, "base64");
    const terms = lateTerms(route.terms, job.financial.blockhash);
    const check = prepareMessageChecker(raw);
    const policy = planning.policy, resources = check.resources;
    if (resources.priorityFeeLamports !== BigInt(policy.priorityFeeLamports) || resources.computeUnitLimit !== policy.computeUnitLimit ||
        resources.loadedAccountsDataSizeLimit !== policy.loadedAccountsDataSizeLimit || resources.heapSize !== undefined)
        throw Error("Native message differs from the issued resource policy");
    const staticClock = route.message.accounts.some(a => a.address === CLOCK);
    const selected = marketRegistry.find(m => m.id === market);
    if (!selected)
        throw Error("Unknown actor market subscriptions");
    const referenced = new Set([...selected.keys, ...route.message.accounts.map(a => a.address)]);
    const keys = ordered.filter(k => (k !== CLOCK || staticClock) && (referenced.has(k) || !subscribed.has(k)));
    const deps = ordered.filter(k => k !== CLOCK || staticClock).map(k => rows.get(k)!.version);
    const revision = createHash("sha256").update(check.structuralBytes())
        .update(planDigest([scope, route.terms.principal, route.terms.branch, deps])).digest();
    const changed = ordered.some(k => (k !== CLOCK || staticClock) && session!.rows.has(k) && !sameRow(session!.rows.get(k)!.row, rows.get(k)!.row));
    if (!session.revision?.equals(revision) || changed) {
        if (session.revision)
            request(session.kernel, 3, session.revision);
        request(session.kernel, 23, revision, current, Buffer.from([market, 0]), integer(BigInt(route.terms.principal), 8), integer(BigInt(keys.length), 2), ...keys.map(addressBytes), raw);
        registered = true;
    }
    const bytes = request(session.kernel, 12, revision, current, encodedTerms(terms));
    check(bytes, terms);
    if (bank.installedView?.lease !== view.lease || Date.now() > job.financial.expiresAtMs)
        throw Error("Expired native message lease");
    session.rows = new Map([...rows].map(([k, v]) => [k, { version: v.version, row: v.row && { ...v.row, data: [...v.row.data] } }]));
    Object.assign(session, { revision, slot: view.slot, bank: view.bankId, content: view.contentId, sequence, root: [...ancestry.root] });
    sessions.set(owner, session);
    events.publish({ marketId: market, registered, reused: !registered, rebased, keys: keys.length, artifact: releaseDigest("compilerWasm") });
    return routeFor(bytes);
}
