import { getBase58Decoder } from "@solana/kit";
import type { ActorJob } from "./actor-market-plan.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import type { ShadowCapture } from "./shadow-bank.ts";
import { sameRow, type CaptureRow } from "./shadow-state.ts";
const maxRows = 8192, maxBytes = 64 * 1024 * 1024;
const alphabet = /^[1-9A-HJ-NP-Za-km-z]+$/;
const bytePowers = Array.from({ length: 33 }, (_, index) => {
    const bytes = new Uint8Array(index + 1);
    bytes[0] = 1;
    return getBase58Decoder().decode(bytes);
});
function precedes(a: string, b: string) { return a.length === b.length ? a < b : a.length < b.length; }
function checkAddress(text: string) {
    if (text.length < 32 || text.length > 44 || !alphabet.test(text))
        throw Error("Invalid actor bank address");
    let zeros = 0;
    while (text[zeros] === "1")
        zeros++;
    if (zeros === 32 && text.length === 32)
        return;
    const significant = text.slice(zeros), width = 32 - zeros;
    if (width <= 0 || precedes(significant, bytePowers[width - 1]) || !precedes(significant, bytePowers[width]))
        throw Error("Invalid actor bank address width");
}
export type ActorBankInput = {
    capture: ShadowCapture;
    marketId: number;
    runtimeView: ResidentViewIdentity;
    actorJob: ActorJob;
};
type Identity = {
    market: number;
    slot: number;
    bank: string;
    sequence: number;
    generation: string | number;
    registry: string;
    lineage: string | null;
};
type Dictionary = {
    id: number;
    view: Identity;
    keys: string[];
    rows: (CaptureRow | null)[];
};
export type ActorBankFrame = {
    version: 2;
    id: number;
    base: number | null;
    view: Identity;
    capturedAt: number;
    rowCount: number;
    edits: number;
    body: ArrayBuffer;
};
function validInteger(n: number) { return Number.isSafeInteger(n) && n >= 0; }
function identity(input: Omit<ActorBankInput, "capture">, slot: number): Identity {
    const v = input.runtimeView;
    if (v.source !== "native-completed" || !v.bankId || !v.registry || !validInteger(slot) ||
        v.sequence === undefined || !validInteger(v.sequence) || v.generation === undefined || !validInteger(input.marketId))
        throw Error("Incomplete actor bank handle");
    return { market: input.marketId, slot, bank: v.bankId, sequence: v.sequence, generation: v.generation,
        registry: v.registry, lineage: input.actorJob.lineage ?? null };
}
function direct(previous: Identity, next: Identity, parent: readonly string[] | null) {
    return next.lineage !== null && previous.lineage === next.lineage && previous.market === next.market &&
        previous.registry === next.registry && previous.generation === next.generation &&
        previous.slot < next.slot && previous.sequence < next.sequence &&
        parent?.[0] === String(previous.slot) && parent[1] === previous.bank;
}
function keep(row: CaptureRow | null): CaptureRow | null {
    return row && { ...row, data: [row.data[0], row.data[1]] };
}
function writeU64(bytes: Buffer, offset: number, value: string) {
    if (typeof value !== "string" || value.length > 20)
        throw Error("Invalid actor bank integer");
    const n = BigInt(value);
    if (String(n) !== value)
        throw Error("Noncanonical actor bank integer");
    bytes.writeBigUInt64LE(n, offset);
}
export class ActorBankPublisher {
    #prior?: Dictionary;
    clear() { this.#prior = undefined; }
    encode(input: ActorBankInput, id: number): ActorBankFrame {
        const { capture } = input, keys = Object.keys(capture.rows), view = identity(input, capture.slot);
        if (!validInteger(id) || id === 0 || !validInteger(capture.capturedAt) || keys.length === 0 || keys.length > maxRows)
            throw Error("Invalid actor bank dictionary");
        const prior = this.#prior;
        const delta = prior && direct(prior.view, view, input.actorJob.dependencies.ancestry.projectionParent) &&
            keys.length === prior.keys.length && keys.every((key, i) => key === prior.keys[i]);
        const rows = delta ? prior.rows.slice() : new Array<CaptureRow | null>(keys.length);
        const edits: number[] = [];
        let size = 0, residentBytes = 0;
        for (let i = 0; i < keys.length; i++) {
            const row = capture.rows[keys[i]];
            if (keys[i].length > 44 || (row && row.owner.length > 44))
                throw Error("Invalid actor bank address width");
            if (row && (row.data[1] !== "base64" || typeof row.data[0] !== "string"))
                throw Error("Unsupported actor bank row encoding");
            const length = row ? Buffer.byteLength(row.data[0], "base64") : 0;
            residentBytes += length;
            if (residentBytes > maxBytes)
                throw Error("Actor bank exceeds resident capacity");
            if (delta && sameRow(prior.rows[i], row) && prior.rows[i]?.space === row?.space)
                continue;
            rows[i] = keep(row);
            edits.push(i);
            size += 2 + (delta ? 0 : 1 + keys[i].length) + 1 + (row ? 21 + row.owner.length + (row.space === undefined ? 0 : 4) + length : 0);
            if (size > maxBytes)
                throw Error("Actor bank frame exceeds capacity");
        }
        const body = new ArrayBuffer(size), bytes = Buffer.from(body);
        let at = 0;
        function putKey(text: string) {
            checkAddress(text);
            bytes[at++] = text.length;
            at += bytes.write(text, at, text.length, "latin1");
        }
        for (const i of edits) {
            bytes.writeUInt16LE(i, at);
            at += 2;
            if (!delta)
                putKey(keys[i]);
            const row = rows[i];
            if (!row) {
                bytes[at++] = 0;
                continue;
            }
            bytes[at++] = 1 + (row.executable ? 2 : 0) + (row.space === undefined ? 0 : 4);
            putKey(row.owner);
            writeU64(bytes, at, row.lamports);
            at += 8;
            writeU64(bytes, at, row.rentEpoch);
            at += 8;
            if (row.space !== undefined) {
                if (!validInteger(row.space) || row.space > 0xffffffff)
                    throw Error("Invalid actor bank account space");
                bytes.writeUInt32LE(row.space, at);
                at += 4;
            }
            const length = Buffer.byteLength(row.data[0], "base64");
            bytes.writeUInt32LE(length, at);
            at += 4;
            if (bytes.write(row.data[0], at, length, "base64") !== length ||
                bytes.toString("base64", at, at + length) !== row.data[0])
                throw Error("Invalid actor bank account bytes");
            at += length;
        }
        if (at !== size)
            throw Error("Actor bank encoder length mismatch");
        this.#prior = { view, keys, rows, id };
        return { version: 2, id, base: delta ? prior.id : null, view, capturedAt: capture.capturedAt, rowCount: keys.length, edits: edits.length, body };
    }
}
export class ActorBankReceiver {
    #prior?: Dictionary;
    decode(frame: ActorBankFrame, input: Omit<ActorBankInput, "capture">, id: number): ShadowCapture {
        if (frame.version !== 2 || frame.id !== id || !validInteger(id) || !id || !(frame.body instanceof ArrayBuffer) ||
            frame.body.byteLength > maxBytes || !validInteger(frame.capturedAt) || !validInteger(frame.rowCount) ||
            !frame.rowCount || frame.rowCount > maxRows || !validInteger(frame.edits) || frame.edits > frame.rowCount)
            throw Error("Invalid actor bank protocol or bounds");
        const view = identity(input, frame.view.slot);
        for (const k of Object.keys(view) as (keyof Identity)[])
            if (frame.view[k] !== view[k])
                throw Error("Actor bank handle mismatch");
        const prior = this.#prior, delta = frame.base !== null;
        if (prior && id <= prior.id)
            throw Error("Stale actor bank handle");
        if (delta && (!prior || frame.base !== prior.id || frame.rowCount !== prior.keys.length ||
            !direct(prior.view, view, input.actorJob.dependencies.ancestry.projectionParent)))
            throw Error("Unknown actor bank parent");
        if (!delta && frame.edits !== frame.rowCount)
            throw Error("Incomplete actor bank root");
        const keys = delta ? prior!.keys.slice() : [], rows = delta ? prior!.rows.slice() : [];
        const bytes = Buffer.from(frame.body);
        let at = 0, last = -1;
        function take(n: number) {
            if (n > bytes.length - at)
                throw Error("Truncated actor bank frame");
            const b = bytes.subarray(at, at + n);
            at += n;
            return b;
        }
        function readKey() {
            const key = take(take(1)[0]).toString("latin1");
            checkAddress(key);
            return key;
        }
        for (let i = 0; i < frame.edits; i++) {
            const index = take(2).readUInt16LE();
            if (index <= last || index >= frame.rowCount || (!delta && index !== i))
                throw Error("Invalid actor bank dictionary ordinal");
            last = index;
            if (!delta)
                keys[index] = readKey();
            const flags = take(1)[0];
            if (!flags) {
                rows[index] = null;
                continue;
            }
            if (!(flags & 1) || flags > 7)
                throw Error("Unknown actor bank row flags");
            const owner = readKey(), lamports = String(take(8).readBigUInt64LE());
            const rentEpoch = String(take(8).readBigUInt64LE()), space = flags & 4 ? take(4).readUInt32LE() : undefined;
            const data = take(take(4).readUInt32LE()).toString("base64");
            rows[index] = { owner, lamports, rentEpoch, executable: !!(flags & 2), data: [data, "base64"], ...(space !== undefined && { space }) };
        }
        if (at !== bytes.length || (!delta && new Set(keys).size !== keys.length))
            throw Error("Ambiguous actor bank frame");
        if (rows.reduce((n, row) => n + (row ? Buffer.byteLength(row.data[0], "base64") : 0), 0) > maxBytes)
            throw Error("Actor bank exceeds resident capacity");
        this.#prior = { id, view, keys, rows };
        return { slot: view.slot, capturedAt: frame.capturedAt, rows: Object.fromEntries(keys.map((key, i) => [key, keep(rows[i])])) };
    }
}
