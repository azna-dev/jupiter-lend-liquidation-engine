import { channel } from "node:diagnostics_channel";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
export function recordExecutionTimings(state: string) {
    const bus = channel("jupiter.execution.latency");
    const directory = join(state, "execution-timings");
    const pending: unknown[] = [];
    const priority: unknown[] = [];
    const seenStatus = new Map<string, string>();
    let dropped = 0;
    let committed: Promise<void> | undefined;
    async function flush() {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        while (priority.length || pending.length) {
            const reserved = priority.length > 0;
            const batch = (reserved ? priority : pending).splice(0, 32);
            const path = join(directory, new Date().toISOString().slice(0, 10) + ".jsonl");
            const file = await open(path, "a", 0o600);
            try {
                const body = batch.map(row => JSON.stringify(row)).join("\n") + "\n";
                if (reserved || (await file.stat()).size + Buffer.byteLength(body) <= 4 * 1024 * 1024)
                    await file.writeFile(body);
                else
                    dropped += batch.length;
            }
            finally {
                await file.close();
            }
        }
    }
    function schedule() {
        if (committed)
            return;
        committed = Promise.resolve().then(flush).catch(err => {
            console.error("Execution timing journal unavailable", err?.code ?? "write-failed");
            pending.length = 0;
            priority.length = 0;
        }).finally(() => { committed = undefined; if (pending.length || priority.length)
            schedule(); });
    }
    function receive(message: unknown) {
        const row = message as {
            experiment?: {
                ordinal: number;
            };
            ordinal?: number;
            stage?: string;
            signature?: string;
            commitment?: string;
        };
        if (row.stage === "signature-status-observed" && row.signature && row.commitment) {
            if (seenStatus.get(row.signature) === row.commitment)
                return;
            if (seenStatus.size >= 256 && !seenStatus.has(row.signature))
                seenStatus.delete(seenStatus.keys().next().value!);
            seenStatus.set(row.signature, row.commitment);
        }
        if (row.stage === "candidate-critical" || row.experiment?.ordinal || row.stage === "experiment-transport-attempt" || row.stage === "swap-venue-attempt" ||
            row.stage === "transport-ack" || row.stage === "signature-status-observed" || row.stage === "finalization-observed") {
            priority.push(message);
            schedule();
            return;
        }
        if (pending.length >= 64) {
            dropped++;
            return;
        }
        pending.push(message);
        schedule();
    }
    bus.subscribe(receive);
    const milestones = channel("jupiter.execution.milestone");
    milestones.subscribe(receive);
    const candidates = channel("jupiter.observer.candidate");
    const receiveCandidate = (record: unknown) => receive({ stage: "candidate-critical", at: new Date().toISOString(), record });
    candidates.subscribe(receiveCandidate);
    return async () => {
        bus.unsubscribe(receive);
        milestones.unsubscribe(receive);
        candidates.unsubscribe(receiveCandidate);
        while (committed)
            await committed;
        if (dropped)
            console.error("Execution timing samples omitted", dropped);
    };
}
