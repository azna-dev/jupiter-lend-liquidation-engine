import { recordFrame } from "./replay-recorder.ts";
import { createConnection, type Socket } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getBase58Decoder, getBase58Encoder } from "@solana/kit";
import type { ShadowCapture } from "./shadow-bank.ts";
import { sameRow, type CaptureRow } from "./shadow-state.ts";
import { referenceMarkets, referenceMints } from "./market-registry.ts";
const maxHeader = referenceMarkets.length <= 10 ? 64 << 10 : 192 << 10;
const maxClosure = referenceMarkets.length <= 10 ? 64 : 256;
const maxRows = 4 << 20;
const maxFrame = 4 + maxRows + maxHeader;
const keyText = getBase58Decoder();
const clock = "SysvarC1ock11111111111111111111111111111111";
const marketIds = referenceMarkets.map(m => m.id).sort((a, b) => a - b);
const oneLeg = new Set(referenceMarkets.filter(m => m.debt === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v").map(m => m.id));
if (marketIds.length > 30)
    throw Error("Graph exceeds the closure bitmask capacity");
type Graph = Readonly<Record<number, readonly bigint[]>>;
let installedGraph: string | undefined;
const staticMarkets = new Map<string, Set<number>>();
function graphIdentity() {
    if (!installedGraph) {
        const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
        const roles = readFileSync(new URL("../config/network-market-roles.json", import.meta.url));
        const plan = readFileSync(new URL("../config/network-prepared-markets.json", import.meta.url));
        if (JSON.parse(roles.toString()).subscriptionSha256 !== hash(plan))
            throw Error("Graph subscription mismatch");
        const planned = JSON.parse(plan.toString()).markets as {
            id: number;
            keys: string[];
        }[];
        if (planned.map(m => m.id).sort((a, b) => a - b).join() !== marketIds.join())
            throw Error("Graph market membership mismatch");
        for (const market of planned) {
            for (const key of market.keys) {
                const scopes = staticMarkets.get(key) ?? new Set<number>();
                scopes.add(market.id);
                staticMarkets.set(key, scopes);
            }
        }
        installedGraph = hash(roles);
    }
    return installedGraph;
}
function readGraph(h: ReturnType<typeof header>, prior?: Graph): Graph | undefined {
    if (h.graph === undefined && h.revisions === undefined && !prior)
        return;
    const identity = h.closure ? createHash("sha256").update(graphIdentity() + JSON.stringify(h.closure)).digest("hex") : graphIdentity();
    if (h.schema !== 2 || h.graph !== identity || !Array.isArray(h.revisions) || h.revisions.length !== 11 * marketIds.length - oneLeg.size)
        throw Error("Unqualified market graph");
    const result: Record<number, readonly bigint[]> = {};
    let index = 0;
    for (const market of marketIds) {
        const values: bigint[] = [];
        for (let stage = 0; stage < 11; stage++) {
            if (stage === 6 && oneLeg.has(market))
                continue;
            const row = h.revisions[index++];
            if (!Array.isArray(row) || row.length !== 3 || row[0] !== market || row[1] !== stage ||
                typeof row[2] !== "string" || !/^[1-9][0-9]{0,19}$/.test(row[2]))
                throw Error("Malformed graph revision");
            const revision = BigInt(row[2]);
            if (revision > 0xffffffffffffffffn || (prior && revision < prior[market][stage]))
                throw Error("Invalid graph revision sequence");
            values[stage] = revision;
        }
        result[market] = Object.freeze(values);
    }
    return Object.freeze(result);
}
export type NativeLineage = {
    root: readonly string[];
    projectionParent: readonly string[] | null;
    dictionaryBase: number;
};
export type MirrorSourceView = {
    slot: number;
    bank: string;
    generation: string;
    sequence: number;
    firstIngressMonoNs: string;
    usableMonoNs: string;
};
type View = {
    bankAncestors: readonly string[][];
    sourceView: MirrorSourceView;
    ancestry: NativeLineage;
    graph?: Graph;
    identity?: string;
    actors: Set<string>;
    extra: Map<string, Set<number>>;
    bankId: string;
    generation: string;
    sequence: number;
    base: number;
    keys: string[];
    registry?: string;
    ingressNs: bigint;
    usableNs: bigint;
    capture: ShadowCapture;
};
function header(frame: Buffer) {
    const hlen = frame.readUInt32LE(0);
    if (hlen > maxHeader || hlen + 4 > frame.length || frame.length - 4 - hlen > maxRows)
        throw Error("Invalid mirror header length or payload");
    return JSON.parse(frame.toString("utf8", 4, 4 + hlen));
}
function conflictsWithAncestor(slot: bigint, parents: readonly string[][], ancestor: readonly string[]) {
    const height = BigInt(ancestor[0]);
    for (const [parentSlot, id] of parents) {
        const parent = BigInt(parentSlot);
        if ((slot > height && parent < height) || (parent === height && id !== ancestor[1]))
            return true;
        slot = parent;
    }
    return false;
}
function materialize(frame: Buffer, expected: Set<string>, now: bigint, h: ReturnType<typeof header>, prior?: View, graphBase = prior?.graph, screenOnly = false): View {
    const hlen = frame.readUInt32LE(0);
    const keys: string[] = prior ? prior.keys : h.keys;
    const actorKeys = new Set<string>();
    const extra = new Map<string, Set<number>>();
    if (h.closure && !Array.isArray(h.closure)) {
        const closure = h.closure;
        if (!h.graph || closure.version !== 2 || Object.keys(closure).length !== 2 ||
            !Array.isArray(closure.rows) || !closure.rows.length || closure.rows.length > maxClosure)
            throw Error("Invalid role-aware closure");
        let previous = "";
        let actors = 0;
        const all = (1 << marketIds.length) - 1;
        for (const row of closure.rows) {
            if (!Array.isArray(row) || row.length !== 3)
                throw Error("Invalid role-aware closure binding");
            const [hex, actor, discovery] = row;
            if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex) || hex <= previous ||
                (actor !== 0 && actor !== all) || !Number.isInteger(discovery) || discovery < 0 || discovery > all || !(actor | discovery))
                throw Error("Invalid role-aware closure membership");
            previous = hex;
            if (actor) {
                actors++;
                actorKeys.add(keyText.decode(Buffer.from(hex, "hex")));
            }
            extra.set(keyText.decode(Buffer.from(hex, "hex")), new Set(marketIds.filter((_, i) => ((actor | discovery) & (1 << i)) !== 0)));
        }
        if (actors !== 0 && actors !== referenceMints.length + 3)
            throw Error("Incomplete actor closure");
    }
    else if (h.closure !== undefined) {
        if (!h.graph || !Array.isArray(h.closure) || !h.closure.length || h.closure.length > 64)
            throw Error("Invalid dynamic closure");
        let previousMarket = 0, previousKey = "";
        for (const row of h.closure) {
            if (!Array.isArray(row) || row.length !== 2 || !marketIds.includes(row[0]) || typeof row[1] !== "string" ||
                !/^[0-9a-f]{64}$/.test(row[1]) || row[0] < previousMarket || (row[0] === previousMarket && row[1] <= previousKey))
                throw Error("Invalid dynamic closure binding");
            const key = keyText.decode(Buffer.from(row[1], "hex")), scopes = extra.get(key) ?? new Set<number>();
            scopes.add(row[0]);
            extra.set(key, scopes);
            previousMarket = row[0];
            previousKey = row[1];
        }
    }
    const count = expected.size + [...extra.keys()].filter(k => !expected.has(k)).length;
    const bank = (v: unknown): v is string[] => Array.isArray(v) && v.length === 2 &&
        v.every(s => typeof s === "string" && /^(0|[1-9]\d{0,19})$/.test(s) && BigInt(s) <= 0xffffffffffffffffn);
    if (![1, 2].includes(h.schema) || (h.schema === 2 && (!Number.isSafeInteger(h.base) || h.base <= 0 || h.base > h.sequence)) ||
        h.commitment !== (screenOnly ? "screen-only" : "processed-complete") || !bank(h.bank) || !bank(h.root) ||
        !/^[0-9a-f]{32}$/.test(h.generation) || !Number.isSafeInteger(h.sequence) || h.sequence <= 0 ||
        !Array.isArray(keys) || keys.length !== count || new Set(keys).size !== count ||
        keys.some(k => !expected.has(k) && !extra.has(k)))
        throw Error("Unexpected mirror identity or closure");
    const slot = Number(h.bank[0]), ingressNs = BigInt(h.ingressNs), usableNs = BigInt(h.usableNs);
    if (!Number.isSafeInteger(slot) || BigInt(slot) <= BigInt(h.root[0]) || ingressNs <= 0n ||
        usableNs < ingressNs || usableNs > now)
        throw Error("Invalid mirror timing or ancestry");
    let offset = 4 + hlen;
    const rows: Record<string, CaptureRow | null> = prior ? { ...prior.capture.rows } : {};
    let changed = keys;
    if (prior) {
        if (h.schema !== 2 || h.parent !== prior.base || h.base <= prior.base || h.sequence <= prior.sequence ||
            h.generation !== prior.generation || !Array.isArray(h.indices) || h.indices.length > keys.length ||
            h.indices.some((i: number, n: number) => !Number.isSafeInteger(i) || i < 0 || i >= keys.length || (n > 0 && h.indices[n - 1] >= i)))
            throw Error("Invalid mirror projection delta");
        changed = h.indices.map((i: number) => keys[i]);
    }
    for (const key of changed) {
        const present = frame.readUInt8(offset++);
        if (present === 0) {
            rows[key] = null;
            continue;
        }
        if (present !== 1 || offset + 45 > frame.length)
            throw Error("Invalid mirror row");
        const owner = keyText.decode(frame.subarray(offset, offset + 32));
        offset += 32;
        const lamports = frame.readBigUInt64LE(offset);
        offset += 8;
        const exec = frame.readUInt8(offset++);
        const size = frame.readUInt32LE(offset);
        offset += 4;
        if (!lamports || exec > 1 || offset + size + 8 > frame.length)
            throw Error("Truncated mirror row");
        const data = frame.toString("base64", offset, offset + size);
        offset += size;
        const rentEpoch = String(frame.readBigUInt64LE(offset));
        offset += 8;
        const row: CaptureRow = { owner, lamports: String(lamports), executable: !!exec, data: [data, "base64"], rentEpoch, space: size };
        Object.freeze(row.data);
        rows[key] = Object.freeze(row);
    }
    const clk = Buffer.from(rows[clock]?.data[0] ?? "", "base64");
    if (offset !== frame.length || clk.length !== 40 || clk.readBigUInt64LE() !== BigInt(slot))
        throw Error("Incomplete mirror view or mismatched bank clock");
    if (h.projectionParent != null && !bank(h.projectionParent))
        throw Error("Invalid projection parent");
    const ancestry = { root: Object.freeze([...h.root] as string[]), projectionParent: h.projectionParent ? Object.freeze([...h.projectionParent] as string[]) : null,
        dictionaryBase: h.base ?? h.sequence };
    const bankAncestors: string[][] = [];
    if (h.bankLinks !== undefined) {
        if (!h.graph || !Array.isArray(h.bankLinks) || h.bankLinks.length > 16)
            throw Error("Invalid native bank links");
        let child = h.bank;
        for (const edge of h.bankLinks) {
            if (!Array.isArray(edge) || edge.length !== 2 || !bank(edge[0]) || !bank(edge[1]) ||
                edge[0][0] !== child[0] || edge[0][1] !== child[1])
                throw Error("Disconnected native bank links");
            const parent = edge[1], parentSlot = BigInt(parent[0]);
            if (parentSlot >= BigInt(child[0]))
                throw Error("Invalid native bank ancestry");
            bankAncestors.push(parent);
            child = parent;
        }
        if (conflictsWithAncestor(BigInt(slot), bankAncestors, h.root))
            throw Error("Invalid native bank ancestry");
        if (h.projectionParent) {
            const [parentSlot, parentId] = h.projectionParent;
            if (BigInt(parentSlot) > BigInt(slot) || (parentSlot === h.bank[0] && parentId !== h.bank[1]) ||
                conflictsWithAncestor(BigInt(slot), bankAncestors, h.projectionParent))
                throw Error("Contradictory native projection parent");
        }
    }
    const sourceView = Object.freeze({ slot, bank: h.bank[1], generation: h.generation, sequence: h.sequence,
        firstIngressMonoNs: String(ingressNs), usableMonoNs: String(usableNs) });
    return { bankAncestors, sourceView, ancestry, graph: readGraph(h, graphBase), identity: h.graph, actors: actorKeys, extra, bankId: h.bank[1], generation: h.generation, sequence: h.sequence, base: h.base ?? h.sequence, keys, registry: h.registry, ingressNs, usableNs,
        capture: { slot, rows: Object.freeze(rows), capturedAt: Math.floor(Date.now() - Number(now - usableNs) / 1e6) } };
}
export function decodeMirrorView(frame: Buffer, expected: Set<string>, now = process.hrtime.bigint()): View {
    return materialize(frame, expected, now, header(frame));
}
export function closureOccupancy(installed: ReadonlyMap<string, unknown>, requested: Iterable<string>) {
    let count = installed.size;
    for (const key of requested)
        if (!installed.has(key))
            count++;
    return count;
}
export class NextTickHints {
    private generation?: string;
    private sent = false;
    private hints = new Map<number, {
        keys: string[];
        slot: number;
    }>();
    offer(generation: string, market: number, slot: number, key: string) {
        if (market === 1 || market === 3)
            this.offerWindow(generation, market, slot, [key]);
    }
    offerWindow(generation: string, market: number, slot: number, keys: readonly string[]) {
        if (![1, 3, 13, 14, 21].includes(market) || !Number.isSafeInteger(slot) || slot < 1)
            return;
        if (this.generation !== generation) {
            this.hints.clear();
            this.sent = false;
            this.generation = generation;
        }
        if (!this.sent && slot >= (this.hints.get(market)?.slot ?? 0))
            this.hints.set(market, { keys: [...new Set(keys)].slice(0, market === 1 || market === 13 ? 2 : 1), slot });
    }
    onDemand(generation: string) {
        if (this.sent || this.generation !== generation || !this.hints.size)
            return [];
        this.sent = true;
        return [1, 3, 13, 14, 21].flatMap(market => {
            const hint = this.hints.get(market);
            return hint ? hint.keys.map(key => ({ market, key, slot: hint.slot })) : [];
        });
    }
}
export class MirrorViews {
    private readonly screenOnly: boolean;
    constructor(privateRegistry?: string, screenOnly = false) { this.registry = privateRegistry; this.screenOnly = screenOnly; }
    private readonly registry?: string;
    private latest?: View;
    warmCapacity(generation: string | undefined, requests: ReadonlyMap<string, unknown>, count: number) {
        const v = this.latest;
        if (!v?.graph || maxClosure !== 256 || !Number.isSafeInteger(count) || count < 1)
            return false;
        return closureOccupancy(v.extra, generation === v.generation ? requests.keys() : []) + count <= maxClosure - 32;
    }
    private lastAppliedSequence = -1;
    private dictionary?: View;
    private readonly pending = new Set<string>();
    releasedWrites = 0;
    private readonly projectionWaiters = new Set<(closed?: boolean) => void>();
    private projectionCheckQueued = false;
    private closed = false;
    enrolledMarketKeys(market: number, generation: string) {
        const view = this.latest;
        if (!view?.graph || view.generation !== generation)
            return [];
        return [...view.extra].filter(([key, markets]) => markets.has(market) && !view.actors.has(key)).map(([key]) => key);
    }
    actorScope(keys: readonly string[]) {
        const actors = this.latest?.actors;
        return !!actors && actors.size === keys.length && keys.every(key => actors.has(key));
    }
    get graphGeneration() { return this.latest?.graph ? this.latest.generation : undefined; }
    private lineage = randomBytes(16).toString("hex");
    private renewalLineage = this.lineage;
    private accountVersions = new Map<string, number>();
    invalidate() { this.lastAppliedSequence = -1; this.latest = undefined; this.pending.clear(); this.lineage = randomBytes(16).toString("hex"); this.renewalLineage = this.lineage; this.accountVersions.clear(); }
    previewRows(keys: readonly string[], generation: string, slot: number) {
        const v = this.dictionary;
        if (!v || v.generation !== generation || v.capture.slot > slot || slot - v.capture.slot > 32)
            return;
        const rows: Record<string, CaptureRow | null> = {};
        for (const key of keys)
            if (Object.hasOwn(v.capture.rows, key))
                rows[key] = v.capture.rows[key];
        return rows;
    }
    clear() { this.invalidate(); this.dictionary = undefined; }
    observedThrough(generation: string, sequence: number) {
        return this.latest?.generation === generation && this.latest.sequence >= sequence && this.pending.size === 0;
    }
    appliedThrough(generation: string, sequence: number) {
        return this.latest?.generation === generation && this.lastAppliedSequence >= sequence;
    }
    waitForProjection(generation: string, sequence: number, timeoutMs = 1500, receiptOnly = false) {
        const ready = () => receiptOnly ? this.appliedThrough(generation, sequence) : this.observedThrough(generation, sequence);
        if (this.closed)
            return Promise.reject(Error("Graph input projection unavailable"));
        if (ready())
            return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
            const check = (expired = false) => {
                if (!expired && !ready())
                    return;
                this.projectionWaiters.delete(check);
                clearTimeout(timer);
                if (expired)
                    reject(Error("Graph input projection unavailable"));
                else
                    resolve();
            };
            const timer = setTimeout(check, timeoutMs, true);
            this.projectionWaiters.add(check);
        });
    }
    private projectionAdvanced() {
        if (this.projectionCheckQueued || !this.projectionWaiters.size)
            return;
        this.projectionCheckQueued = true;
        queueMicrotask(() => {
            this.projectionCheckQueued = false;
            for (const check of this.projectionWaiters)
                check();
        });
    }
    close() {
        this.closed = true;
        this.clear();
        for (const check of this.projectionWaiters)
            check(true);
    }
    accept(frame: Buffer, keys: Set<string>, now: bigint) {
        const h = header(frame), v = this.latest;
        const fences: number[] = [];
        if (h.schema === 3) {
            const count = h.kind === undefined ? h.keys?.length : this.dictionary?.keys.length;
            if (!Number.isSafeInteger(count) || !Array.isArray(h.pendingIndices) ||
                !h.pendingIndices.length || h.pendingIndices.length > count ||
                ![undefined, "delta", "applied"].includes(h.kind))
                throw Error("Invalid successor fence");
            for (const i of h.pendingIndices) {
                if (!Number.isSafeInteger(i) || i < 0 || i >= count || i <= (fences.at(-1) ?? -1))
                    throw Error("Invalid successor index");
                fences.push(i);
            }
            h.schema = 2;
        }
        else if (h.pendingIndices !== undefined)
            throw Error("Unexpected successor fence");
        if (h.kind === undefined || h.kind === "delta") {
            if (h.kind === "delta" && !this.dictionary)
                throw Error("Missing mirror projection base");
            const base = this.dictionary;
            if (base?.identity && base.generation === h.generation && base.identity !== h.graph)
                throw Error("Closure changed within generation");
            if (base && base.generation === h.generation && h.sequence <= base.sequence)
                throw Error("Reordered mirror base");
            const installed = materialize(frame, keys, now, h, h.kind === "delta" ? base : undefined, base?.generation === h.generation ? base?.graph : undefined, this.screenOnly);
            if (this.registry && (h.schema !== 2 || installed.registry !== this.registry))
                throw Error("Unqualified mirror deployment registry");
            if (v && v.generation === installed.generation && (installed.sequence < v.sequence ||
                (installed.sequence === v.sequence && !(this.pending.size && installed.base > v.base))))
                throw Error("Reordered mirror view");
            if (v?.graph && installed.graph && v.generation === installed.generation) {
                const [oldRoot, oldId] = v.ancestry.root, [newRoot, newId] = installed.ancestry.root;
                if (BigInt(newRoot) < BigInt(oldRoot) || (newRoot === oldRoot && newId !== oldId) ||
                    conflictsWithAncestor(BigInt(installed.capture.slot), installed.bankAncestors, v.ancestry.root))
                    throw Error("Regressing or conflicting native root");
            }
            const parent = h.projectionParent;
            const successor = v && installed.graph && v.graph && v.generation === installed.generation &&
                v.registry === installed.registry && (installed.capture.slot > v.capture.slot ||
                (h.kind === "delta" && installed.capture.slot === v.capture.slot && installed.bankId === v.bankId)) &&
                Array.isArray(parent) && parent.length === 2 && parent[0] === String(v.capture.slot) && parent[1] === v.bankId;
            if (successor) {
                for (const key of installed.keys) {
                    if (!sameRow(v.capture.rows[key], installed.capture.rows[key]))
                        this.accountVersions.set(key, installed.base);
                }
            }
            else {
                const canRenew = v && v.graph && installed.graph && v.generation === installed.generation &&
                    v.registry === installed.registry && installed.bankAncestors.some(([slot, id]) => slot === String(v.capture.slot) && id === v.bankId);
                this.lineage = randomBytes(16).toString("hex");
                if (!canRenew)
                    this.renewalLineage = this.lineage;
                this.accountVersions.clear();
            }
            this.pending.clear();
            for (const i of fences)
                this.pending.add(installed.keys[i]);
            this.dictionary = this.latest = installed;
            this.lastAppliedSequence = installed.sequence;
            this.projectionAdvanced();
            const changedStages = installed.graph ? new Map<number, number[]>() : undefined;
            if (changedStages && installed.graph)
                for (const market of marketIds) {
                    const before = successor ? v.graph![market] : undefined;
                    const stages: number[] = [];
                    installed.graph[market].forEach((rev, stage) => { if (before?.[stage] !== rev)
                        stages.push(stage); });
                    if (stages.length)
                        changedStages.set(market, stages);
                }
            return { ...installed, continuesLineage: !!successor, changedStages };
        }
        if (!v || h.schema !== 2 || frame.length !== 4 + frame.readUInt32LE(0) ||
            h.generation !== v.generation || h.base !== v.base || !Number.isSafeInteger(h.sequence) ||
            h.sequence < v.sequence || (h.sequence === v.sequence && !(h.kind === "applied" && this.pending.size)))
            throw Error("Mirror control without matching immutable view");
        if (h.kind === "applied") {
            const retained = new Set(fences.map(i => v.keys[i]));
            for (const key of this.pending)
                if (!retained.has(key)) {
                    this.releasedWrites++;
                    break;
                }
            this.pending.clear();
            for (const i of fences)
                this.pending.add(v.keys[i]);
            this.lastAppliedSequence = h.sequence;
        }
        else if (h.kind === "pending" && Array.isArray(h.indices) && h.indices.length && h.indices.length <= v.keys.length) {
            for (const i of h.indices) {
                if (!Number.isSafeInteger(i) || i < 0 || i >= v.keys.length)
                    throw Error("Invalid pending mirror dependency");
                this.pending.add(v.keys[i]);
            }
        }
        else
            throw Error("Unknown mirror control");
        this.latest = { ...v, sequence: h.sequence };
        if (h.kind === "applied")
            this.projectionAdvanced();
    }
    acquire(keys: readonly string[], minSlot: number, maxAgeMs: number, node?: {
        market: number;
        stage: number;
    }) {
        const v = this.latest;
        if (!keys.length || !Number.isSafeInteger(minSlot) || minSlot < 0 || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0)
            throw Error("Invalid state lease request");
        if (!v)
            return { status: "SourceUnavailable" as const };
        const requested = [...new Set(keys)];
        const missing = requested.filter(k => !Object.hasOwn(v.capture.rows, k) || (v.graph && node &&
            (staticMarkets.has(k) || v.extra.has(k)) && !staticMarkets.get(k)?.has(node.market) && !v.extra.get(k)?.has(node.market)));
        if (missing.length)
            return { status: "NeedsAccounts" as const, keys: missing };
        const fresh = () => Number(process.hrtime.bigint() - v.ingressNs) <= maxAgeMs * 1e6;
        if (v.capture.slot < minSlot || !fresh())
            return { status: "Stale" as const };
        const pending = requested.filter(k => this.pending.has(k));
        if (pending.length)
            return { status: "PendingRelevantWrites" as const, keys: pending };
        const stageRevision = node && v.graph ? v.graph[node.market]?.[node.stage] : undefined;
        if (node && v.graph && stageRevision === undefined)
            return { status: "SourceUnavailable" as const };
        const lineage = this.lineage, versions = requested.map(k => this.accountVersions.get(k));
        const valid = () => !!this.latest && lineage === this.lineage && fresh() &&
            (!node || stageRevision === this.latest.graph?.[node.market]?.[node.stage]) &&
            requested.every((k, i) => !this.pending.has(k) && versions[i] === this.accountVersions.get(k));
        return { status: "Ready" as const, lease: {
                sourceView: v.sourceView, lineageId: lineage, renewalLineageId: this.renewalLineage, dependencyWitness: () => ({ ancestry: v.ancestry, rows: requested.map((address, i) => ({ address, version: versions[i] ?? null,
                        exists: v.capture.rows[address] !== null })) }),
                snapshot: { ...v.capture, rows: Object.fromEntries(requested.map(k => [k, v.capture.rows[k]])) },
                ...(v.graph && { graph: v.graph }), generation: v.generation, bankId: v.bankId, sequence: v.sequence, valid
            } };
    }
    lease(keys: readonly string[], minSlot: number, maxAgeMs: number) {
        const result = this.acquire(keys, minSlot, maxAgeMs);
        return result.status === "Ready" ? result.lease : undefined;
    }
}
export class MirrorIngress {
    private socket?: Socket;
    private retry?: NodeJS.Timeout;
    private closed = false;
    private readonly views: MirrorViews;
    private inputPath?: string;
    private inputGeneration?: string;
    private demandGeneration?: string;
    private readonly nextTicks = new NextTickHints();
    hintNextTick(generation: string, market: number, slot: number, key: string) {
        if (this.views.graphGeneration === generation && maxClosure === 256)
            this.nextTicks.offer(generation, market, slot, key);
    }
    hintTickWindow(generation: string, market: number, slot: number, keys: readonly string[]) {
        if (this.views.graphGeneration === generation && maxClosure === 256)
            this.nextTicks.offerWindow(generation, market, slot, keys);
    }
    private readonly demands = new Map<string, Set<number>>();
    private demandWriter = Promise.resolve();
    private readonly inputEpoch = randomBytes(32);
    private readonly inputOwners = new Map<string, {
        version: bigint;
        digest?: Buffer;
        pending?: Buffer;
        busy: boolean;
        slot?: number;
    }>();
    constructor(registry?: string, screenOnly = false) { this.views = new MirrorViews(registry, screenOnly); }
    previewRows(keys: readonly string[], generation: string, slot: number) {
        return this.views.previewRows(keys, generation, slot);
    }
    readonly stats = { connections: 0, views: 0, invalidations: 0, disconnects: 0, healthHits: 0, healthMisses: 0, closureQueued: 0, closureFailures: 0 };
    start(path: string, keys: Set<string>, notify: (changed: Set<string>, ageMs: number, nodes?: ReadonlyMap<number, readonly number[]>, source?: MirrorSourceView) => void, onRelease?: () => void) {
        this.inputPath = path + ".inputs";
        const thin = path.endsWith(".lead") ? "lead" as const : path.endsWith(".screen");
        const connect = () => {
            if (this.closed)
                return;
            const retry = () => {
                recordFrame(thin, null, process.hrtime.bigint(), true);
                this.views.clear();
                this.stats.disconnects++;
                if (!this.closed)
                    this.retry = setTimeout(connect, 1000);
            };
            try {
                const file = lstatSync(path), dir = lstatSync(dirname(path));
                if (!file.isSocket() || !dir.isDirectory() || file.uid !== dir.uid ||
                    (file.mode & 0o077) !== 0 || (dir.mode & 0o022) !== 0)
                    throw Error("Untrusted mirror socket");
            }
            catch {
                retry();
                return;
            }
            const socket = this.socket = createConnection(path);
            socket.once("connect", () => { this.stats.connections++; });
            let previous: View | undefined;
            let buf = Buffer.alloc(4), used = 0, header = true;
            socket.on("data", (chunk: Buffer) => {
                try {
                    for (let i = 0; i < chunk.length;) {
                        const n = Math.min(buf.length - used, chunk.length - i);
                        chunk.copy(buf, used, i, i + n);
                        used += n;
                        i += n;
                        if (used !== buf.length)
                            continue;
                        if (header) {
                            const size = buf.readUInt32LE();
                            if (size > maxFrame)
                                throw Error("Oversize mirror view");
                            if (!size) {
                                recordFrame(thin, null, process.hrtime.bigint());
                                previous = undefined;
                                this.views.invalidate();
                                this.stats.invalidations++;
                            }
                            else {
                                buf = Buffer.allocUnsafe(size);
                                header = false;
                            }
                        }
                        else {
                            const before = this.views.releasedWrites;
                            const now = process.hrtime.bigint(), view = this.views.accept(buf, keys, now);
                            if (onRelease && before !== this.views.releasedWrites)
                                queueMicrotask(onRelease);
                            recordFrame(thin, buf, now);
                            if (view)
                                this.stats.views++;
                            if (view && (!previous || previous.generation !== view.generation || previous.base !== view.base ||
                                (view.graph && !view.continuesLineage))) {
                                const changed = new Set([...keys].filter(k => !previous || previous.generation !== view.generation ||
                                    !sameRow(previous.capture.rows[k], view.capture.rows[k])));
                                notify(changed, Number(now - view.ingressNs) / 1e6, view.changedStages, view.sourceView);
                                previous = view;
                            }
                            buf = Buffer.alloc(4);
                            header = true;
                        }
                        used = 0;
                    }
                }
                catch {
                    this.views.clear();
                    socket.destroy();
                }
            });
            socket.on("error", () => socket.destroy()).once("close", retry);
        };
        connect();
    }
    private async sendInput(frame: Buffer) {
        const path = this.inputPath;
        if (!path || this.closed)
            throw Error("Graph input source unavailable");
        const file = lstatSync(path), directory = lstatSync(dirname(path));
        if (!file.isSocket() || !directory.isDirectory() || file.uid !== directory.uid ||
            (file.mode & 0o077) !== 0 || (directory.mode & 0o022) !== 0)
            throw Error("Untrusted graph input socket");
        return new Promise<number>((resolve, reject) => {
            const sock = createConnection(path);
            const timer = setTimeout(() => sock.destroy(Error("Graph input acknowledgement timeout")), 2500);
            const body = Buffer.alloc(8);
            let used = 0;
            sock.once("connect", () => sock.write(frame));
            sock.on("data", (chunk: Buffer) => {
                if (used + chunk.length > 8) {
                    sock.destroy(Error("Invalid graph input acknowledgement"));
                    return;
                }
                chunk.copy(body, used);
                used += chunk.length;
            });
            sock.on("error", reject).once("close", () => {
                clearTimeout(timer);
                const n = Number(body.readBigUInt64LE());
                if (used === 8 && Number.isSafeInteger(n) && n > 0)
                    resolve(n);
                else
                    reject(Error("Missing graph input acknowledgement"));
            });
        });
    }
    async publishInput(generation: string, category: 0 | 1 | 2 | 4 | 5, market: number, value: unknown, sourceSlot?: number) {
        if (this.closed || !this.inputPath || this.views.graphGeneration !== generation)
            throw Error("Graph input source unavailable");
        if (market !== 0 && !marketIds.includes(market))
            throw Error("Unknown graph input market");
        if (this.inputGeneration !== generation) {
            this.inputOwners.clear();
            this.inputGeneration = generation;
        }
        const key = category + "/" + market, digest = createHash("sha256").update(JSON.stringify(value, (_key, field) => typeof field === "bigint" ? field.toString() : field)).digest();
        const owner = this.inputOwners.get(key) ?? { version: 0n, busy: false };
        if (owner.busy)
            throw Error("Concurrent graph input owner");
        if (sourceSlot !== undefined && (!Number.isSafeInteger(sourceSlot) || sourceSlot <= 0 ||
            sourceSlot < (owner.slot ?? 0)))
            throw Error("Regressing graph input source slot");
        this.inputOwners.set(key, owner);
        owner.busy = true;
        const publish = async (next: Buffer) => {
            const frame = Buffer.alloc(90);
            Buffer.from(generation, "hex").copy(frame);
            frame[16] = category;
            frame[17] = market;
            this.inputEpoch.copy(frame, 18);
            frame.writeBigUInt64LE(owner.version + 1n, 50);
            next.copy(frame, 58);
            owner.pending = next;
            const seq = await this.sendInput(frame);
            const deadline = performance.now() + 1500;
            while (!this.views.appliedThrough(generation, seq)) {
                const remaining = deadline - performance.now();
                if (remaining <= 0)
                    throw Error("Graph input projection unavailable");
                await this.views.waitForProjection(generation, seq, remaining, true);
            }
            owner.version++;
            owner.digest = next;
            owner.pending = undefined;
        };
        try {
            if ((owner.pending || !owner.digest?.equals(digest)) && !this.views.appliedThrough(generation, 0)) {
                await this.views.waitForProjection(generation, 0, 150, true);
                if (this.closed || !this.views.appliedThrough(generation, 0))
                    throw Error("Graph input source has unapplied updates");
            }
            if (owner.pending)
                await publish(owner.pending);
            if (!owner.digest?.equals(digest))
                await publish(digest);
            if (sourceSlot !== undefined)
                owner.slot = sourceSlot;
        }
        finally {
            owner.busy = false;
        }
    }
    get graphGeneration() { return this.views.graphGeneration; }
    financialInputFence(generation: string, market: number) {
        const selected = ["0/0", "1/" + market, "2/" + market, "4/" + market, "5/0"];
        const bound = selected.map(key => this.inputOwners.get(key));
        if (this.inputGeneration !== generation || bound.some(owner => !owner?.version || owner.busy || owner.pending))
            return;
        const versions = bound.map(owner => owner!.version);
        return () => !this.closed && generation === this.graphGeneration && selected.every((key, index) => {
            const owner = this.inputOwners.get(key);
            return owner === bound[index] && owner?.version === versions[index] && !owner.busy && !owner.pending;
        });
    }
    enrolledMarketKeys(market: number, generation: string) { return this.views.enrolledMarketKeys(market, generation); }
    actorScope(keys: readonly string[]) { return this.views.actorScope(keys); }
    canWarm(count: number) {
        return this.views.warmCapacity(this.demandGeneration, this.demands, count);
    }
    acquire(keys: string[], minSlot: number, maxAgeMs: number, node?: {
        market: number;
        stage: number;
    }) {
        const result = this.views.acquire(keys, minSlot, maxAgeMs, node);
        const generation = this.views.graphGeneration;
        if (result.status === "NeedsAccounts" && generation && node) {
            if (this.demandGeneration !== generation) {
                this.demandGeneration = generation;
                this.demands.clear();
            }
            for (const key of result.keys) {
                let markets = this.demands.get(key);
                if (!markets) {
                    if (this.demands.size >= maxClosure)
                        continue;
                    markets = new Set();
                    this.demands.set(key, markets);
                }
                if (markets.has(node.market))
                    continue;
                markets.add(node.market);
                this.demandWriter = this.demandWriter.then(async () => {
                    if (this.closed || this.views.graphGeneration !== generation)
                        return;
                    const frame = Buffer.alloc(90);
                    Buffer.from(generation, "hex").copy(frame);
                    frame[16] = 6;
                    frame[17] = node.market;
                    frame.writeBigUInt64LE(1n, 50);
                    const address = getBase58Encoder().encode(key);
                    if (address.length !== 32)
                        throw Error("Invalid closure address");
                    frame.set(address, 58);
                    if (await this.sendInput(frame) !== 1)
                        throw Error("Closure request rejected");
                    this.stats.closureQueued++;
                    if (!this.closed && this.views.graphGeneration === generation && this.demands.size < maxClosure - 32) {
                        for (const hint of this.nextTicks.onDemand(generation)) {
                            if (this.demands.size >= maxClosure - 32)
                                break;
                            this.acquire([hint.key], hint.slot, 1500, { market: hint.market, stage: 8 });
                        }
                    }
                }).catch(() => {
                    this.stats.closureFailures++;
                    if (this.demands.get(key) === markets) {
                        markets.delete(node.market);
                        if (!markets.size)
                            this.demands.delete(key);
                    }
                });
            }
        }
        if (result.status === "Ready")
            this.stats.healthHits++;
        else
            this.stats.healthMisses++;
        return result;
    }
    take(keys: string[], minSlot: number, maxAgeMs: number) {
        const result = this.acquire(keys, minSlot, maxAgeMs);
        return result.status === "Ready" ? result.lease : undefined;
    }
    current(view: {
        valid: () => boolean;
    }) {
        return view.valid();
    }
    close() { this.closed = true; clearTimeout(this.retry); this.socket?.destroy(); this.views.close(); }
}
