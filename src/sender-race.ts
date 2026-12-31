import type { DatabaseSync } from "node:sqlite";
import { getSignatureFromTransaction, getTransactionDecoder, getCompiledTransactionMessageDecoder, decompileTransactionMessage, assertIsTransactionMessageWithDurableNonceLifetime } from "@solana/kit";
export const senderRoutes = ["jet", "jito", "astralane", "helius"] as const;
export type SenderRoute = typeof senderRoutes[number];
export type RaceWire = {
    route: SenderRoute;
    wire: Uint8Array;
};
export class SenderRateLimited extends Error {
    readonly route: SenderRoute;
    readonly source: "http" | "rpc";
    constructor(route: SenderRoute, source: "http" | "rpc") {
        super(route + " rate limited (" + source + ")");
        this.route = route;
        this.source = source;
    }
}
export function selectedRoutes(value: string): SenderRoute[] {
    const routes = value.split(",").map(name => name.trim());
    if (new Set(routes).size !== routes.length || routes.some(name => !senderRoutes.includes(name as SenderRoute)))
        throw Error("Select distinct sender routes from jet,jito,astralane,helius");
    return routes as SenderRoute[];
}
export class SenderRaceJournal {
    readonly db: DatabaseSync;
    constructor(db: DatabaseSync) {
        this.db = db;
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sender_races'").get() &&
            !this.db.prepare("SELECT 1 FROM pragma_table_info('sender_races') WHERE name='abandoned_ms'").get()) {
            db.exec("SAVEPOINT sender_schema");
            try {
                db.exec(`DROP VIEW IF EXISTS sender_race_results;
          ALTER TABLE sender_races RENAME TO sender_races_prior;
          CREATE TABLE sender_races (id TEXT PRIMARY KEY NOT NULL,nonce_account TEXT NOT NULL,nonce_value TEXT NOT NULL,
            created_ms INTEGER NOT NULL,winner TEXT,landed_slot INTEGER,outcome TEXT,observed_ms INTEGER,abandoned_ms INTEGER);
          INSERT INTO sender_races SELECT *,NULL FROM sender_races_prior;
          DROP TABLE sender_races_prior;
          RELEASE sender_schema;`);
            }
            catch (error) {
                db.exec("ROLLBACK TO sender_schema; RELEASE sender_schema");
                throw error;
            }
        }
        db.exec(`CREATE TABLE IF NOT EXISTS sender_races (
      id TEXT PRIMARY KEY NOT NULL, nonce_account TEXT NOT NULL, nonce_value TEXT NOT NULL,
      created_ms INTEGER NOT NULL, winner TEXT, landed_slot INTEGER, outcome TEXT, observed_ms INTEGER, abandoned_ms INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS sender_active_nonce ON sender_races(nonce_account,nonce_value) WHERE abandoned_ms IS NULL;
      CREATE TABLE IF NOT EXISTS sender_race_wires (
      race TEXT NOT NULL, route TEXT NOT NULL, signature TEXT NOT NULL UNIQUE, wire BLOB NOT NULL,
      PRIMARY KEY(race,route));
      CREATE TABLE IF NOT EXISTS sender_race_sends (
      race TEXT PRIMARY KEY, started_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sender_race_responses (
      race TEXT NOT NULL, route TEXT NOT NULL, outcome TEXT NOT NULL,
      start_offset_ms REAL NOT NULL, elapsed_ms REAL NOT NULL, PRIMARY KEY(race,route));
      CREATE VIEW IF NOT EXISTS sender_race_results AS
      SELECT r.id AS race_id, r.created_ms, s.started_ms, r.winner, r.landed_slot, r.outcome,
        r.observed_ms AS finalized_observed_ms,
        group_concat(w.route, '|' ORDER BY w.route) AS enrolled_routes,
        CASE
          WHEN count(*) FILTER (WHERE p.outcome IN ('rate-limited-http','rate-limited-rpc')) > 0 THEN 'yes'
          WHEN s.started_ms IS NULL OR count(p.outcome) < count(*) OR
            count(*) FILTER (WHERE p.outcome != 'acknowledged') > 0 THEN 'unknown'
          ELSE 'no'
        END AS rate_limit_observed,
        coalesce(group_concat(w.route, '|' ORDER BY w.route) FILTER
          (WHERE p.outcome IN ('rate-limited-http','rate-limited-rpc')), '') AS rate_limited_routes,
        coalesce(group_concat(w.route, '|' ORDER BY w.route) FILTER
          (WHERE p.outcome IN ('unacknowledged','unexpected-signature')), '') AS unacknowledged_routes,
        coalesce(group_concat(w.route, '|' ORDER BY w.route) FILTER
          (WHERE s.started_ms IS NOT NULL AND p.outcome IS NULL), '') AS missing_response_routes
      FROM sender_races r JOIN sender_race_wires w ON w.race=r.id
      LEFT JOIN sender_race_sends s ON s.race=r.id
      LEFT JOIN sender_race_responses p ON p.race=w.race AND p.route=w.route
      GROUP BY r.id;`);
    }
    enroll(id: string, account: string, nonce: string, wires: RaceWire[], limit: number) {
        if (!id || !account || !nonce || !wires.length || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
            throw Error("Invalid race bounds");
        selectedRoutes(wires.map(x => x.route).join(","));
        const variants = wires.map(({ route, wire }) => {
            const tx = getTransactionDecoder().decode(wire);
            const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
            assertIsTransactionMessageWithDurableNonceLifetime(message);
            if (message.lifetimeConstraint.nonce !== nonce || message.instructions[0].accounts?.[0]?.address !== account)
                throw Error("Sender variants must consume the enrolled nonce");
            return { route, wire, signature: getSignatureFromTransaction(tx) };
        });
        this.db.exec("SAVEPOINT sender_enrollment");
        try {
            const count = this.db.prepare("SELECT count(*) AS n FROM sender_races WHERE abandoned_ms IS NULL").get()!.n;
            if (Number(count) >= limit)
                throw Error("Race budget exhausted");
            this.db.prepare("INSERT INTO sender_races(id,nonce_account,nonce_value,created_ms) VALUES(?,?,?,?)")
                .run(id, account, nonce, Date.now());
            const insert = this.db.prepare("INSERT INTO sender_race_wires VALUES(?,?,?,?)");
            for (const v of variants)
                insert.run(id, v.route, v.signature, v.wire);
            this.db.exec("RELEASE sender_enrollment");
        }
        catch (error) {
            this.db.exec("ROLLBACK TO sender_enrollment; RELEASE sender_enrollment");
            throw error;
        }
        return variants;
    }
    contains(id: string) {
        return this.db.prepare("SELECT 1 FROM sender_races WHERE id=?").get(id) !== undefined;
    }
    abandonUnsent(id: string) {
        return this.db.prepare(`UPDATE sender_races SET abandoned_ms=?,outcome='unsent' WHERE id=?
      AND abandoned_ms IS NULL AND winner IS NULL AND NOT EXISTS (SELECT 1 FROM sender_race_sends WHERE race=?)`)
            .run(Date.now(), id, id).changes === 1;
    }
    finalizedVariant(id: string) {
        const row = this.db.prepare(`SELECT r.nonce_account,r.nonce_value,r.winner,r.landed_slot,r.outcome,w.wire,w.signature
      FROM sender_races r JOIN sender_race_wires w ON w.race=r.id AND w.route=r.winner WHERE r.id=?`).get(id);
        if (!row)
            return undefined;
        const wire = Uint8Array.from(row.wire as Uint8Array), tx = getTransactionDecoder().decode(wire);
        const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
        assertIsTransactionMessageWithDurableNonceLifetime(message);
        if (message.lifetimeConstraint.nonce !== row.nonce_value || message.instructions[0].accounts?.[0]?.address !== row.nonce_account ||
            getSignatureFromTransaction(tx) !== row.signature)
            throw Error("Finalized sender journal wire mismatch");
        return { wire, route: String(row.winner) as SenderRoute, signature: String(row.signature), slot: Number(row.landed_slot), outcome: String(row.outcome) };
    }
    async dispatch(id: string, authorize: () => void, send: (route: SenderRoute, wire: Uint8Array, signature: string) => Promise<string>, claim?: (wires: RaceWire[]) => void, commitClaim?: (reserve: () => void) => void) {
        const rows = this.db.prepare("SELECT route,signature,wire FROM sender_race_wires WHERE race=? ORDER BY route").all(id);
        if (!rows.length)
            throw Error("Unknown sender race");
        authorize();
        const persist = () => {
            if (!this.db.prepare("SELECT 1 FROM sender_races WHERE id=? AND abandoned_ms IS NULL AND winner IS NULL").get(id))
                throw Error("Sender race is closed");
            this.db.prepare("INSERT INTO sender_race_sends VALUES(?,?)").run(id, Date.now());
            claim?.(rows.map(row => ({ route: String(row.route) as SenderRoute, wire: row.wire as Uint8Array })));
        };
        if (commitClaim)
            commitClaim(persist);
        else {
            this.db.exec("SAVEPOINT sender_dispatch");
            try {
                persist();
                this.db.exec("RELEASE sender_dispatch");
            }
            catch (error) {
                this.db.exec("ROLLBACK TO sender_dispatch; RELEASE sender_dispatch");
                throw error;
            }
        }
        const insert = this.db.prepare("INSERT INTO sender_race_responses VALUES(?,?,?,?,?)");
        authorize();
        const origin = performance.now();
        const pending = rows.map(async (row) => {
            const start = performance.now(), route = String(row.route) as SenderRoute, signature = String(row.signature);
            let outcome = "unacknowledged";
            try {
                const ack = await send(route, row.wire as Uint8Array, signature);
                outcome = ack === signature ? "acknowledged" : "unexpected-signature";
            }
            catch (error) {
                if (error instanceof SenderRateLimited && error.route === route)
                    outcome = "rate-limited-" + error.source;
            }
            return { route, outcome, startOffsetMs: start - origin, elapsedMs: performance.now() - start };
        });
        return Promise.all(pending.map(p => p.then(o => {
            insert.run(id, o.route, o.outcome, o.startOffsetMs, o.elapsedMs);
            return o;
        })));
    }
    async observe(id: string, read: (method: string, params: unknown[]) => Promise<any>) {
        const rows = this.db.prepare("SELECT route,signature FROM sender_race_wires WHERE race=? ORDER BY route").all(id);
        if (!rows.length)
            throw Error("Unknown sender race");
        const response = await read("getSignatureStatuses", [rows.map(r => r.signature), { searchTransactionHistory: true }]);
        if (!Array.isArray(response?.value) || response.value.length !== rows.length)
            throw Error("Incomplete race statuses");
        const matches = rows.flatMap((row, i) => {
            const status = response.value[i];
            if (status?.confirmationStatus !== "finalized")
                return [];
            if (!Number.isSafeInteger(status.slot) || status.slot < 0 || !Object.hasOwn(status, "err"))
                throw Error("Malformed finalized race status");
            return [{ route: String(row.route), slot: Number(status.slot), outcome: status.err === null ? "success" : "failed" }];
        });
        if (matches.length > 1)
            throw Error("Multiple finalized variants for one nonce");
        if (!matches.length)
            return undefined;
        const m = matches[0];
        const existing = this.db.prepare("SELECT winner,landed_slot,outcome FROM sender_races WHERE id=?").get(id)!;
        if (existing.winner !== null && (existing.winner !== m.route || existing.landed_slot !== m.slot || existing.outcome !== m.outcome))
            throw Error("Conflicting finalized race evidence");
        this.db.prepare("UPDATE sender_races SET winner=?,landed_slot=?,outcome=?,observed_ms=? WHERE id=? AND winner IS NULL")
            .run(m.route, m.slot, m.outcome, Date.now(), id);
        return m;
    }
}
