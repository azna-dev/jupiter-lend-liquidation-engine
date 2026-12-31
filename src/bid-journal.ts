import { DatabaseSync } from "node:sqlite";
import { bidHash, scoreBid, type BidFeatures, type BidPolicy, type Assignment } from "./bid-policy.ts";
const json = (v: unknown) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? x.toString() : x);
export class BidJournal {
    db: DatabaseSync;
    constructor(db: DatabaseSync) {
        this.db = db;
        db.exec("PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS bid_assignments(episode TEXT PRIMARY KEY, assignment TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bid_decisions(id TEXT PRIMARY KEY, episode TEXT NOT NULL, record TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bid_outcomes(signature TEXT PRIMARY KEY, bytes_hash TEXT NOT NULL, decision_id TEXT NOT NULL REFERENCES bid_decisions(id), state TEXT NOT NULL, record TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS bid_one_open ON bid_outcomes((1)) WHERE state='pending'");
        db.exec("CREATE UNIQUE INDEX IF NOT EXISTS bid_one_intent_per_decision ON bid_outcomes(decision_id)");
        db.exec("CREATE TABLE IF NOT EXISTS bid_spend(trial TEXT NOT NULL, window TEXT NOT NULL, lamports INTEGER NOT NULL, PRIMARY KEY(trial,window))");
    }
    decide(context: BidFeatures, model: BidPolicy | null, detail: Record<string, unknown> = {}) {
        const db = this.db;
        db.exec("BEGIN IMMEDIATE");
        try {
            const episode = json([context.deployment, context.episode, context.market]);
            const id = bidHash(json([episode, context.fingerprint, context.principal, context.observedAtMs, context.mode]));
            const cached = db.prepare("SELECT record FROM bid_decisions WHERE id=?").get(id);
            if (cached) {
                db.exec("COMMIT");
                return JSON.parse(String(cached.record));
            }
            const last = db.prepare("SELECT assignment FROM bid_assignments WHERE episode=?").get(episode);
            const pending = !!db.prepare("SELECT 1 FROM bid_outcomes WHERE state='pending'").get();
            const features = { ...context, unresolved: context.unresolved || pending };
            const previous = last ? JSON.parse(String(last.assignment)) as Assignment : undefined;
            const decision = scoreBid(features, model, previous);
            const record = { id, features, model, detail, decision };
            if (decision.assignment && !last)
                db.prepare("INSERT INTO bid_assignments VALUES(?,?)").run(episode, json(decision.assignment));
            db.prepare("INSERT INTO bid_decisions VALUES(?,?,?)").run(id, episode, json(record));
            db.exec("COMMIT");
            return JSON.parse(json(record));
        }
        catch (e) {
            db.exec("ROLLBACK");
            throw e;
        }
    }
    recordSend(decisionId: string, signature: string, bytesHash: string, route: string, region: string, atMs: number) {
        if (!signature || !/^[0-9a-f]{64}$/.test(bytesHash) || !region || !Number.isSafeInteger(atMs))
            throw Error("Invalid dispatch receipt");
        const db = this.db;
        db.exec("BEGIN IMMEDIATE");
        try {
            const prior = db.prepare("SELECT * FROM bid_outcomes WHERE signature=?").get(signature);
            if (prior) {
                if (prior.bytes_hash !== bytesHash || prior.decision_id !== decisionId)
                    throw Error("Conflicting signature history");
            }
            else {
                const raw = db.prepare("SELECT record FROM bid_decisions WHERE id=?").get(decisionId);
                const rec = raw && JSON.parse(String(raw.record));
                const choice = rec?.decision?.selected;
                if (!choice || choice.route !== route || atMs < rec.features.observedAtMs || atMs - rec.features.observedAtMs > rec.features.stateAgeLimitMs)
                    throw Error("Missing fresh pre-dispatch assignment");
                const spent = (window: string) => BigInt(String(db.prepare("SELECT lamports FROM bid_spend WHERE trial=? AND window=?")
                    .get(rec.decision.assignment.trial, window)?.lamports ?? 0));
                const gross = spent(String(Math.floor(atMs / 86400000))), explored = spent("exploration");
                const reserve = BigInt(5000 + choice.priority + choice.tip);
                if (gross + reserve > BigInt(rec.features.budgetLamports) ||
                    (choice.arm !== "A" && explored + reserve > BigInt(rec.features.explorationLamports)))
                    throw Error("Cumulative learning budget exhausted");
                db.prepare("INSERT INTO bid_outcomes VALUES(?,?,?,'pending',?)").run(signature, bytesHash, decisionId, json({ route, region, atMs }));
            }
            db.exec("COMMIT");
        }
        catch (e) {
            db.exec("ROLLBACK");
            throw e;
        }
    }
    reconcile(signature: string, outcome: {
        state: "settled" | "reverted" | "noop" | "expired" | "unsettled";
        fee: number;
        tip: number;
        retainedMicroUsd: string | null;
        receipt: string;
    }) {
        if (!["settled", "reverted", "noop", "expired", "unsettled"].includes(outcome.state) ||
            ![outcome.fee, outcome.tip].every(n => Number.isSafeInteger(n) && n >= 0) || !outcome.receipt ||
            (outcome.state === "settled" && !/^-?\d+$/.test(outcome.retainedMicroUsd ?? "")) ||
            (outcome.state === "unsettled" && outcome.retainedMicroUsd !== null))
            throw Error("Invalid terminal evidence");
        const db = this.db;
        db.exec("BEGIN IMMEDIATE");
        try {
            const row = db.prepare("SELECT state,record FROM bid_outcomes WHERE signature=?").get(signature);
            if (!row)
                throw Error("Unknown send");
            const original = JSON.parse(String(row.record));
            if (row.state !== "pending") {
                if (json(original.outcome) !== json(outcome))
                    throw Error("Conflicting receipt");
            }
            else {
                if (original.outcome?.state === "unsettled" && outcome.state !== "settled" && json(original.outcome) !== json(outcome))
                    throw Error("Outstanding settlement cannot become a failed send");
                db.prepare("UPDATE bid_outcomes SET state=?,record=? WHERE signature=?")
                    .run(outcome.state === "unsettled" ? "pending" : outcome.state, json({ ...original, outcome }), signature);
                if (outcome.state !== "unsettled") {
                    const rec = db.prepare("SELECT d.record FROM bid_decisions d JOIN bid_outcomes o ON d.id=o.decision_id WHERE o.signature=?").get(signature)!;
                    const assignment = JSON.parse(String(rec.record)).decision.assignment;
                    const windows = [String(Math.floor(original.atMs / 86400000))];
                    if (assignment.arm !== "A")
                        windows.push("exploration");
                    for (const window of windows)
                        db.prepare("INSERT INTO bid_spend VALUES(?,?,?) ON CONFLICT(trial,window) DO UPDATE SET lamports=lamports+excluded.lamports")
                            .run(assignment.trial, window, outcome.fee + outcome.tip);
                }
            }
            db.exec("COMMIT");
        }
        catch (e) {
            db.exec("ROLLBACK");
            throw e;
        }
    }
}
