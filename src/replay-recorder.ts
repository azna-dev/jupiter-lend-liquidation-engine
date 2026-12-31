import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { channel } from "node:diagnostics_channel";
type Event = {
    kind: string;
    mono: bigint;
    [k: string]: unknown;
};
let offer: ((event: Event, bytes: number) => void) | undefined;
const maxPending = 16 << 20;
export function recordFrame(screen: boolean | "lead", frame: Buffer | null, mono: bigint, disconnect = false) {
    offer?.({ kind: "mirror", stream: screen === "lead" ? "lead" : screen ? "screen" : "full", mono, frame, disconnect }, frame?.length ?? 0);
}
const rpc = /^get(AccountInfo|MultipleAccounts|ProgramAccounts|Balance|Slot|BlockHeight|BlockTime|LatestBlockhash|GenesisHash|FeeForMessage|RecentPrioritizationFees|MinimumBalanceForRentExemption)$|^isBlockhashValid$/;
export function readStart() { return offer ? process.hrtime.bigint() : undefined; }
export function recordRead(start: bigint | undefined, source: string, method: string, query: string, status: number, data: string | Buffer) {
    if (!offer || start === undefined)
        return;
    const blockHeader = method === "getBlock" && /"transactionDetails"\s*:\s*"none"/.test(query);
    if (!blockHeader && !rpc.test(method) && !["simulateTransaction", "/price/v3", "/swap/v1/quote", "/swap/v2/build"].includes(method))
        return;
    if (method === "simulateTransaction")
        query = "";
    const safe = status === 200 ? data : "";
    offer({ kind: "read", mono: process.hrtime.bigint(), start, source, method, query, status, data: safe }, 2 * (query.length + safe.length));
}
export function startReplay(state: string, code: string, fixture = false) {
    let worker: Worker;
    try {
        worker = new Worker(new URL("./replay-writer.ts", import.meta.url), { workerData: { directory: join(state, "replay-v1"), code, fixture } });
    }
    catch {
        return async () => { };
    }
    worker.unref();
    let bytes = 0, seq = 0, drops = 0, failed = false;
    const events = channel("jupiter.observer.candidate");
    offer = (event, cost) => {
        if (failed)
            return;
        seq++;
        cost += 384;
        if (bytes + cost > maxPending) {
            drops++;
            return;
        }
        try {
            worker.postMessage({ ...event, seq, cost, drops });
            bytes += cost;
        }
        catch {
            drops++;
        }
    };
    const mark = (value: unknown) => {
        const e = value as {
            kind: string;
            market?: number;
            slot?: number;
            healthSlot?: number;
            stage?: string;
            traceId?: string;
            status?: string;
        };
        if (e.kind === "early-construction" || e.kind === "candidate-queue" || e.kind === "competitor-fill")
            offer?.({ kind: "marker", mono: process.hrtime.bigint(), event: e.kind, market: e.market, slot: e.slot ?? e.healthSlot,
                stage: e.stage, status: e.status, trace: e.traceId }, 128);
    };
    events.subscribe(mark);
    worker.on("message", (cost: number) => { bytes -= cost; });
    worker.on("error", () => { failed = true; console.error("Replay recorder unavailable"); });
    worker.on("exit", () => { failed = true; });
    return async () => {
        events.unsubscribe(mark);
        offer = undefined;
        if (failed)
            return;
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => { void worker.terminate(); resolve(); }, 2500);
            worker.once("exit", () => { clearTimeout(timer); resolve(); });
            try {
                worker.postMessage({ kind: "close", drops, seq: seq + 1, mono: process.hrtime.bigint() });
            }
            catch {
                resolve();
            }
        });
    };
}
