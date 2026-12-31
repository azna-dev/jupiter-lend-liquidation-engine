import { parentPort, workerData } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, renameSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
type Projection = {
    header: any;
    rows: Buffer[];
    control?: string;
    invalid: boolean;
};
export function foldFrame(old: Projection | undefined, b: Buffer): Projection {
    const n = b.readUInt32LE(), h = JSON.parse(b.toString("utf8", 4, n + 4));
    if (h.kind === "pending" || h.kind === "applied") {
        if (!old || old.header.base !== h.base || old.header.generation !== h.generation)
            throw Error("Unbased control");
        old.control = b.toString("base64");
        old.invalid = false;
        return old;
    }
    const delta = h.kind === "delta";
    if (delta && (!old || old.header.base !== h.parent || old.header.generation !== h.generation))
        throw Error("Unbased delta");
    const keys = delta ? old!.header.keys : h.keys, rows = delta ? old!.rows.slice() : [];
    let at = n + 4;
    for (const i of delta ? h.indices : keys.keys()) {
        const end = at + (b.readUInt8(at) === 0 ? 1 : 54 + b.readUInt32LE(at + 42));
        if (end > b.length)
            throw Error("Incomplete replay row");
        rows[i] = Buffer.from(b.subarray(at, end));
        at = end;
    }
    if (at !== b.length || rows.length !== keys.length)
        throw Error("Bad projection size");
    const head = { ...h, keys };
    delete head.kind;
    delete head.indices;
    delete head.parent;
    return { header: head, rows, invalid: false };
}
export function fullFrame(p: Projection) {
    const h = Buffer.from(JSON.stringify(p.header)), n = Buffer.alloc(4);
    n.writeUInt32LE(h.length);
    return Buffer.concat([n, h, ...p.rows]);
}
function run() {
    const port = parentPort!, { directory: dir, code } = workerData;
    const reserve = workerData.fixture && code === "fixture" ? 16777216 : 2 * 1024 ** 3 + 16777216;
    const session = randomUUID(), cache = new Map<string, Projection>();
    let skipped = 0, writeFailures = 0, spacePauses = 0, decodeErrors = 0;
    let current = "", opened = 0, bytes = 0, batch = "", seq = 0, drops = 0, errors = 0, gaps = 0, paused = false, frames = 0, reads = 0;
    const name = /^\d{13}-[a-f0-9-]{36}-\d+\.jsonl\.gz$/;
    function safeDir() {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const s = lstatSync(dir);
        if (!s.isDirectory() || (process.platform !== "win32" && (s.mode & 0o077)))
            throw Error("Unsafe replay directory");
    }
    function flush() {
        try {
            safeDir();
            const body = batch ? gzipSync(batch, { level: 1 }) : Buffer.alloc(0);
            const fs = statfsSync(dir);
            let available = fs.bavail * fs.bsize;
            const paths = readdirSync(dir).filter(x => name.test(x)).sort().map(x => join(dir, x));
            let total = paths.reduce((s, p) => s + lstatSync(p).size, 0);
            for (const path of paths) {
                if (total + body.length <= 512 * 1024 ** 2 && available - body.length >= reserve)
                    break;
                if (path === current)
                    continue;
                const info = lstatSync(path);
                if (!info.isFile())
                    continue;
                unlinkSync(path);
                total -= info.size;
                available += info.size;
            }
            if (available - body.length < reserve || total + body.length > 512 * 1024 ** 2) {
                spacePauses++;
                throw Error("Replay space reserve");
            }
            if (body.length) {
                appendFileSync(current, body, { mode: 0o600, flag: bytes ? "a" : "wx" });
                bytes += body.length;
            }
            paused = false;
        }
        catch {
            errors++;
            writeFailures++;
            paused = true;
            current = "";
            bytes = 0;
        }
        batch = "";
        try {
            const tmp = join(dir, "." + session + ".tmp");
            writeFileSync(tmp, JSON.stringify({ schema: 1, session, code, at: Date.now(), seq, drops, errors, gaps, paused, frames, reads,
                streams: [...cache.keys()], bytes, skipped, spacePauses, writeFailures, decodeErrors }), { mode: 0o600 });
            renameSync(tmp, join(dir, "status.json"));
        }
        catch {
            errors++;
        }
    }
    const timer = setInterval(flush, 1500);
    port.on("message", e => {
        try {
            if (e.seq !== seq + 1) {
                gaps++;
                cache.clear();
                flush();
                current = "";
            }
            seq = e.seq;
            drops = e.drops;
            if (e.kind === "close") {
                clearInterval(timer);
                flush();
                port.close();
                return;
            }
            const now = Date.now();
            if (!paused && (!current || now - opened >= 60000 || bytes >= 32 * 1024 ** 2)) {
                if (batch)
                    flush();
                if (!paused) {
                    current = join(dir, now + "-" + session + "-" + seq + ".jsonl.gz");
                    opened = now;
                    bytes = 0;
                    batch = JSON.stringify({ kind: "start", schema: 1, code, session, seq, drops, errors, gaps, wall: now, mono: String(process.hrtime.bigint()),
                        seeds: [...cache].map(([stream, p]) => ({ stream, frame: fullFrame(p).toString("base64"), control: p.control, invalid: p.invalid })) }) + "\n";
                }
            }
            if (paused && e.kind !== "mirror") {
                skipped++;
                return;
            }
            e.mono = String(e.mono);
            if (e.kind === "mirror") {
                frames++;
                if (e.disconnect)
                    cache.delete(e.stream);
                else if (!e.frame) {
                    const v = cache.get(e.stream);
                    if (v)
                        v.invalid = true;
                }
                else {
                    const b = Buffer.from(e.frame.buffer, e.frame.byteOffset, e.frame.byteLength);
                    try {
                        cache.set(e.stream, foldFrame(cache.get(e.stream), b));
                    }
                    catch {
                        cache.delete(e.stream);
                        gaps++;
                        e.unbased = true;
                    }
                    if (!paused)
                        e.frame = b.toString("base64");
                }
            }
            else if (e.kind === "read") {
                reads++;
                e.start = String(e.start);
                const data = typeof e.data === "string" ? e.data : Buffer.from(e.data).toString("utf8");
                let query;
                if (e.method.startsWith("/")) {
                    const params = new URLSearchParams(e.query);
                    query = [...params].filter(([key]) => ["ids", "inputMint", "outputMint", "amount", "swapMode", "slippageBps", "taker"].includes(key));
                }
                else
                    query = e.query ? JSON.parse(e.query).params ?? [] : null;
                e.query = query;
                const parsed = data ? JSON.parse(data) : null;
                if (e.method === "getBlock" && (query?.[1]?.transactionDetails !== "none" || parsed?.result?.transactions || parsed?.result?.signatures)) {
                    delete e.data;
                    e.redacted = true;
                    gaps++;
                }
                else if (parsed?.error || e.status !== 200) {
                    e.failure = parsed?.error?.code ?? e.status;
                    delete e.data;
                }
                else if (/trt_rpc_|jup_[a-z0-9]{16}|api[-_]?key[=:]|bearer |-----begin /i.test(data)) {
                    delete e.data;
                    e.redacted = true;
                    gaps++;
                }
                else
                    e.data = data;
            }
            if (paused) {
                skipped++;
                return;
            }
            batch += JSON.stringify(e) + "\n";
            if (batch.length >= 4 * 1024 ** 2)
                flush();
        }
        catch {
            errors++;
            decodeErrors++;
            gaps++;
            if (e.kind === "mirror")
                cache.delete(e.stream);
            flush();
            current = "";
        }
        finally {
            if (e.cost)
                port.postMessage(e.cost);
        }
    });
}
if (parentPort && workerData?.directory)
    run();
