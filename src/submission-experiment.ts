import type { DatabaseSync } from "node:sqlite";
export const submissionLimit = 100;
export class SubmissionExperiment {
    private readonly db: DatabaseSync;
    constructor(db: DatabaseSync) {
        this.db = db;
        db.exec(`CREATE TABLE IF NOT EXISTS experiment_submissions_v1(
      ordinal INTEGER PRIMARY KEY CHECK(ordinal BETWEEN 1 AND 100),
      signature TEXT NOT NULL, kind TEXT NOT NULL, attempt INTEGER NOT NULL,
      started_ms INTEGER NOT NULL)`);
    }
    get used(): number {
        return Number(this.db.prepare("SELECT COALESCE(MAX(ordinal),0) AS used FROM experiment_submissions_v1").get()!.used);
    }
    assertAvailable(kind: "liquidation" | "cleanup") {
        if (this.used >= (kind === "cleanup" ? submissionLimit : submissionLimit - 1))
            throw Error("Experimental submission budget exhausted for " + kind);
    }
    claim(signature: string, kind: "liquidation" | "cleanup", attempt: number): number {
        if (!signature || !Number.isSafeInteger(attempt) || attempt < 1)
            throw Error("Missing experiment dispatch identity");
        const row = this.db.prepare(`INSERT INTO experiment_submissions_v1
      SELECT COALESCE(MAX(ordinal),0)+1,?,?,?,? FROM experiment_submissions_v1
      HAVING COALESCE(MAX(ordinal),0)<? RETURNING ordinal`)
            .get(signature, kind, attempt, Date.now(), kind === "cleanup" ? submissionLimit : submissionLimit - 1);
        if (!row)
            throw Error("Experimental submission budget exhausted for " + kind);
        return Number(row.ordinal);
    }
}
