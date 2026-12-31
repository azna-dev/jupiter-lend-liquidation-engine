import { ActorBankPublisher, type ActorBankInput } from "./actor-bank-frame.ts";
import { Worker } from "node:worker_threads";
import { mkdir, rename, writeFile, unlink } from "node:fs/promises";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { join } from "node:path";
import { sha256 } from "./fixture-bank.ts";
export class WarmWorker {
    private worker?: Worker;
    private readonly bankPublisher = new ActorBankPublisher();
    private id = 0;
    private busy = false;
    private closed = false;
    private retiring?: {
        worker: Worker;
        done: Promise<void>;
    };
    private retirementFailure?: Error;
    private observedRuntime?: ReturnType<typeof import("./shadow-bank.ts").candidateRuntimeStatus>;
    private readonly createWorker: () => Worker;
    constructor(createWorker = () => new Worker(new URL("./shadow-worker.ts", import.meta.url))) {
        this.createWorker = createWorker;
    }
    get runtime() { return this.observedRuntime; }
    private retire(worker: Worker): Promise<void> {
        if (this.retiring?.worker === worker)
            return this.retiring.done;
        if (this.worker === worker) {
            this.worker = undefined;
            this.bankPublisher.clear();
        }
        const done = Promise.resolve().then(() => worker.terminate()).then(() => { }).catch(error => {
            this.retirementFailure = error instanceof Error ? error : new Error(String(error));
            throw this.retirementFailure;
        }).finally(() => {
            if (this.retiring?.worker === worker)
                this.retiring = undefined;
        });
        this.retiring = { worker, done };
        return done;
    }
    async run<T>(input: object, deadline: number): Promise<T> {
        if (this.closed)
            throw Error("Warm worker is closed");
        if (this.retirementFailure)
            throw this.retirementFailure;
        if (this.busy)
            throw Error("Warm worker occupied");
        if (!Number.isFinite(deadline) || deadline <= Date.now())
            throw Error("Worker deadline");
        this.busy = true;
        try {
            if (this.retiring)
                await this.retiring.done;
            if (this.closed)
                throw Error("Warm worker is closed");
            const worker = (this.worker ??= this.createWorker());
            const id = ++this.id;
            return await new Promise<T>((resolve, reject) => {
                let settled = false;
                const finish = () => {
                    if (settled)
                        return false;
                    settled = true;
                    clearTimeout(timer);
                    worker.off("message", onMessage);
                    worker.off("error", fail);
                    worker.off("exit", exit);
                    return true;
                };
                const fail = (e: Error) => {
                    if (!finish())
                        return;
                    void this.retire(worker).then(() => reject(e), reject);
                };
                const exit = (code: number) => fail(Error("Worker exited " + code));
                const onMessage = (m: {
                    id: number;
                    error?: string;
                    result: T;
                    retire?: boolean;
                    runtime?: ReturnType<typeof import("./shadow-bank.ts").candidateRuntimeStatus>;
                }) => {
                    if (m.id !== id)
                        return;
                    if (!finish())
                        return;
                    this.observedRuntime = m.runtime;
                    const deliver = () => m.error ? reject(Error(m.error)) : resolve(m.result);
                    if (m.retire || m.error)
                        void this.retire(worker).then(deliver, reject);
                    else
                        deliver();
                };
                const timer = setTimeout(() => fail(Error("Worker deadline")), Math.max(1, deadline - Date.now()));
                worker.on("message", onMessage).once("error", fail).once("exit", exit);
                try {
                    const request = input as Partial<ActorBankInput> & {
                        candidate?: boolean;
                    };
                    if (request.candidate && request.actorJob && request.runtimeView?.source === "native-completed" &&
                        request.capture && request.marketId) {
                        const frame = this.bankPublisher.encode(request as ActorBankInput, id);
                        const { capture: discarded, ...job } = request;
                        worker.postMessage({ ...job, id, actorBankFrame: frame }, [frame.body]);
                    }
                    else
                        worker.postMessage({ ...input, id });
                }
                catch (error) {
                    fail(error instanceof Error ? error : new Error(String(error)));
                }
            });
        }
        finally {
            this.busy = false;
        }
    }
    async close() {
        this.closed = true;
        if (this.worker)
            await this.retire(this.worker);
        else
            await this.retiring?.done;
        if (this.retirementFailure)
            throw this.retirementFailure;
    }
}
export const encode = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));
export function boundedDecisionLog(rows: readonly unknown[], limit: number) {
    const kept: string[] = [];
    let bytes = 3;
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = encode(rows[i]);
        const size = Buffer.byteLength(row);
        if (size + 3 > limit)
            continue;
        const added = size + Number(kept.length > 0);
        if (bytes + added > limit)
            break;
        kept.push(row);
        bytes += added;
    }
    return { text: "[" + kept.reverse().join(",") + "]\n", bytes, omitted: rows.length - kept.length };
}
export class CandidateLane {
    private readonly sizing = [new WarmWorker()];
    private readonly verification = new WarmWorker();
    private readonly used = new Set<WarmWorker>();
    private filling?: {
        worker: WarmWorker;
        done: Promise<void>;
    };
    private refillFailure?: Error;
    private readonly actorWarm: boolean;
    constructor(actorWarm = false) {
        this.actorWarm = actorWarm;
        if (process.env.JUPITER_READY_SIZING_BANKS === "2")
            this.sizing.push(new WarmWorker());
    }
    async warm(deadline: number) {
        for (const worker of this.sizing)
            await worker.run({ warm: "candidate", trial: true, actorWarm: this.actorWarm }, deadline);
        await this.verification.run({ warm: "candidate", trial: false }, deadline);
    }
    run<T>(input: {
        revalidate?: boolean;
    } & Record<string, unknown>, deadline: number) {
        if (this.refillFailure)
            throw this.refillFailure;
        const available = this.sizing.filter(w => w !== this.filling?.worker);
        const worker = input.revalidate ? this.verification : available.find(w => !this.used.has(w)) ?? available[0];
        this.used.add(worker);
        return worker.run<T>({ ...input, managedRefill: true }, deadline);
    }
    async refill(deadline: number) {
        for (const worker of this.used) {
            if (this.filling)
                await this.filling.done;
            if (this.refillFailure)
                throw this.refillFailure;
            this.used.delete(worker);
            if (this.sizing.length === 2 && this.sizing.includes(worker)) {
                const done = worker.run({ warm: "candidate", trial: true, actorWarm: this.actorWarm }, deadline).then(() => { }, error => {
                    this.refillFailure = error instanceof Error ? error : new Error(String(error));
                }).finally(() => { this.filling = undefined; });
                this.filling = { worker, done };
            }
            else
                await worker.run({ warm: "candidate", trial: worker !== this.verification, actorWarm: this.actorWarm && worker !== this.verification }, deadline);
        }
    }
    async close() {
        try {
            await this.filling?.done;
        }
        finally {
            await Promise.all([...this.sizing, this.verification].map(worker => worker.close()));
        }
        if (this.refillFailure)
            throw this.refillFailure;
    }
}
export class EvidenceWriter {
    private chain: Promise<void> = Promise.resolve();
    pending = 0;
    retainedBytes = 0;
    peakPending = 0;
    private byName = new Map<string, number>();
    failure?: Error;
    dir: string;
    limit: number;
    readonly rolling: boolean;
    rotated = 0;
    oversize = 0;
    candidateName(previous: number, limit: number) {
        if (!this.rolling && previous >= limit)
            throw Error("Candidate retention limit");
        return "candidate-" + (previous + 1);
    }
    constructor(dir: string, limit: number, rolling = false) {
        this.rolling = rolling;
        this.dir = dir;
        this.limit = limit;
    }
    async submit(file: string, record: unknown, required: boolean) {
        if (this.failure)
            throw this.failure;
        if (this.pending >= 3) {
            if (!required)
                return false;
            await this.chain;
        }
        this.pending++;
        this.peakPending = Math.max(this.peakPending, this.pending);
        this.chain = this.chain
            .then(async () => {
            if (this.failure)
                throw this.failure;
            const raw = Buffer.from(encode(record)), compressed = await promisify(gzip)(raw);
            const meta = Buffer.from(JSON.stringify({
                sha256: sha256(compressed),
                rawSha256: sha256(raw),
                bytes: compressed.length,
            }) + "\n");
            const size = compressed.length + meta.length;
            if (this.rolling && size > this.limit) {
                this.oversize++;
                return;
            }
            if (this.rolling && required) {
                for (const [old, bytes] of this.byName) {
                    if (this.retainedBytes - (this.byName.get(file) ?? 0) + size <= this.limit)
                        break;
                    if (old === file || !/^(candidate-\d+-(?:\d+(?:-decision)?|execution)|ordinary-\d+)\.json\.gz$/.test(old))
                        continue;
                    await unlink(join(this.dir, old));
                    await unlink(join(this.dir, old + ".sha256.json"));
                    this.retainedBytes -= bytes;
                    this.byName.delete(old);
                    this.rotated++;
                }
            }
            const next = this.retainedBytes -
                (this.byName.get(file) ?? 0) +
                compressed.length +
                meta.length;
            if (next > this.limit) {
                if (required && this.rolling) {
                    this.oversize++;
                    return;
                }
                if (required)
                    throw Error("Candidate evidence storage budget");
                return;
            }
            await mkdir(this.dir, { recursive: true });
            for (const [name, bytes] of [
                [file, compressed],
                [file + ".sha256.json", meta],
            ] as const) {
                const target = join(this.dir, name);
                await writeFile(target + ".tmp", bytes);
                await rename(target + ".tmp", target);
            }
            this.byName.set(file, compressed.length + meta.length);
            this.retainedBytes = next;
        })
            .catch((e) => {
            this.failure = e instanceof Error ? e : Error(String(e));
        })
            .finally(() => {
            this.pending--;
        });
        if (required)
            await this.drain();
        return true;
    }
    async drain() {
        await this.chain;
        if (this.failure)
            throw this.failure;
    }
}
