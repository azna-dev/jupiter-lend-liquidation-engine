import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { BidJournal } from "./bid-journal.ts";
import { loadBidPolicy, type BidPolicy } from "./bid-policy.ts";
type Observed = {
    episode: string;
    fingerprint: string;
    deployment: string;
    market: string;
    slot: number;
    observedAtMs: number;
    nowMs: number;
    principal: string;
    status: string;
    upperSol: string | null;
    lowerUsdc: string | null;
    markAtMs: number | null;
    markSlot: number | null;
    reserveNetMicroUsd: string | null;
    reserveUsdc: string | null;
    branchLamports: string | null;
    cleanupFeeLamports: string | null;
    simulatedFeeLamports: string | null;
    qualified: boolean;
};
type Result = {
    status: string;
    output?: {
        principal: string;
    };
    principal?: string;
    researchCandidate?: {
        principal: string;
    };
    flows?: {
        reserveOnlyNetMicroUsd?: string;
    };
    costs?: {
        baseAndPriorityLamports?: number | string;
        programExpenseLamports?: string;
    };
    reserveUsdcBaseUnits?: string;
    transactionFeeLamports?: string | number;
    cleanupFeeLamports?: string;
    branchExpenseLamports?: string;
};
export function bidObservation(context: Pick<Observed, "episode" | "fingerprint" | "deployment" | "market" | "slot" | "observedAtMs" | "nowMs" | "qualified">, result: Result, mark?: {
    solUpper: string;
    lower: string;
    slot: number;
    atMs: number;
}): Observed {
    return { ...context, status: result.status, principal: result.output?.principal ?? result.researchCandidate?.principal ?? result.principal ?? "", upperSol: mark?.solUpper ?? null,
        lowerUsdc: mark?.lower ?? null, markAtMs: mark?.atMs ?? null, markSlot: mark?.slot ?? null,
        reserveNetMicroUsd: result.flows?.reserveOnlyNetMicroUsd?.toString() ?? null, reserveUsdc: result.reserveUsdcBaseUnits ?? null,
        branchLamports: result.branchExpenseLamports ?? result.costs?.programExpenseLamports ?? null,
        cleanupFeeLamports: result.cleanupFeeLamports ?? null,
        simulatedFeeLamports: (result.transactionFeeLamports ?? result.costs?.baseAndPriorityLamports)?.toString() ?? null };
}
const units = (s: string | null) => s !== null && /^[0-9]+$/.test(s) ? BigInt(s) : null;
export function shadowBidEvidence(row: Observed, journal: BidJournal, model: BidPolicy | null) {
    const upper = units(row.upperSol), lower = units(row.lowerUsdc), fee = units(row.simulatedFeeLamports);
    const bound = units(row.reserveNetMicroUsd), cash = units(row.reserveUsdc), branch = units(row.branchLamports), cleanup = units(row.cleanupFeeLamports);
    const valid = !!upper && !!lower && fee !== null && fee >= 5000n && fee <= 55000n && row.qualified &&
        row.markAtMs !== null && row.markAtMs <= row.nowMs && row.nowMs - row.markAtMs <= 60000 &&
        row.markSlot !== null && Math.abs(row.markSlot - row.slot) <= 48;
    const lamports = (micro: bigint) => upper ? micro * 1000000000n / upper : 0n;
    let margin = -1n;
    if (valid && ["naturalFullExecution", "researchFullSimulation"].includes(row.status) && bound !== null) {
        margin = lamports(bound - 500000n) + (fee! - 5000n);
    }
    else if (valid && row.status === "cashCycleSimulationSettled" && cash !== null && branch !== null && cleanup !== null) {
        margin = lamports(cash * lower! / 1000000n - 500000n - 25000n) - 5000n - branch - cleanup;
    }
    const spendable = lamports(50000000n) - 17153200n;
    return journal.decide({ episode: row.episode, fingerprint: row.fingerprint, deployment: row.deployment, market: row.market,
        principal: row.principal, slot: row.slot, observedAtMs: row.observedAtMs, nowMs: row.nowMs, stateAgeLimitMs: 3000,
        contextualPriority: valid ? Number(fee! - 5000n) : 0, marginLamports: margin, spendableLamports: spendable, budgetLamports: lamports(5000000n),
        explorationLamports: lamports(1000000n), maxPriority: 50000, maxTip: 5000, senderQualified: true, stateValid: valid && margin >= 0n,
        halted: false, unresolved: false, mode: "shadow-learning" }, model, { source: row,
        balances: "simulated $50 account; per-decision scenarios, cumulative live spending unavailable",
        prioritySource: "isolated worker simulation; no contemporaneous RPC bid estimate",
        senderScope: "economic scenario only; current v1 paid route has no live qualification",
        outcomeProbabilities: null, expectedRetainedContribution: null });
}
export class ShadowBids {
    path: string;
    worker?: Worker;
    pending = 0;
    dropped = 0;
    recorded = 0;
    errors = 0;
    closed = false;
    constructor(path: string) { this.path = path; }
    submit(row: Observed) {
        if (this.closed || this.pending >= 16) {
            this.dropped++;
            return;
        }
        if (!this.worker) {
            this.worker = new Worker(new URL("./bid-shadow.ts", import.meta.url), { workerData: { path: this.path } });
            this.worker.on("message", (ok: boolean) => { this.pending--; if (ok)
                this.recorded++;
            else
                this.errors++; });
            this.worker.on("error", () => { this.errors += this.pending; this.pending = 0; this.closed = true; });
        }
        this.pending++;
        this.worker.postMessage(row);
    }
    async drain() {
        this.closed = true;
        if (!this.worker)
            return;
        const w = this.worker;
        if (w.threadId === -1)
            return;
        const done = new Promise<void>(resolve => w.once("exit", () => resolve()));
        w.postMessage(null);
        await done;
    }
    stats() { return { recorded: this.recorded, dropped: this.dropped, errors: this.errors }; }
}
if (parentPort && workerData?.path && import.meta.url.endsWith("/bid-shadow.ts") &&
    process.argv[1]?.replaceAll("\\", "/").endsWith("/bid-shadow.ts")) {
    const db = new DatabaseSync(workerData.path), journal = new BidJournal(db);
    let model: BidPolicy | null = null;
    try {
        model = loadBidPolicy(JSON.parse(readFileSync("config/bid_policy.json", "utf8")));
    }
    catch { }
    parentPort.on("message", (v: Observed | null) => {
        if (v === null) {
            db.close();
            parentPort!.close();
            return;
        }
        try {
            shadowBidEvidence(v, journal, model);
            parentPort!.postMessage(true);
        }
        catch {
            parentPort!.postMessage(false);
        }
    });
}
