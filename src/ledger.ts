import { paperContext, type LedgerContext } from "./ledger-context.ts";
import { channels } from "./channels.ts";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
export type Entry = {
    id: string;
    session: string;
    kind: "execution" | "capital" | "inventory" | "rent" | "infrastructure";
    amount: bigint;
    cost: bigint;
    mint: string;
    units: bigint;
    eventMs?: number;
};
export type Limits = {
    spend: bigint;
    loss: bigint;
    drawdown: bigint;
    burst: bigint;
};
export const pilot: Limits = {
    spend: 5000000n,
    loss: 10000000n,
    drawdown: 10000000n,
    burst: 1000000n,
};
export class Ledger {
    db: DatabaseSync;
    context: LedgerContext;
    destinations: { email?: string };
    private depth = 0;
    constructor(path: string, context = paperContext(), destinations?: { email?: string }) {
        this.context = Object.freeze({ ...context });
        this.destinations =
            destinations ??
                (context.mode === "controlled_protocol_fixture" ||
                    context.mode === "reference_wallet"
                    ? {}
                    : channels);
        if (![
            "mainnet_paper",
            "controlled_protocol_fixture",
            "reference_wallet",
            "live",
        ].includes(context.mode) ||
            !context.experiment ||
            !context.owner ||
            !context.session ||
            context.owner === context.reserve)
            throw Error("Invalid ledger context");
        mkdirSync(dirname(path), { recursive: true });
        this.db = new DatabaseSync(path);
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY,at INTEGER,session TEXT,kind TEXT,amount TEXT,cost TEXT,mint TEXT,units TEXT);
 CREATE TABLE IF NOT EXISTS pending(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT UNIQUE,session TEXT,cost TEXT,downside TEXT);
 CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY,at INTEGER,reason TEXT,active INTEGER);
 CREATE UNIQUE INDEX IF NOT EXISTS one_active ON incidents(active) WHERE active=1;
 CREATE TABLE IF NOT EXISTS outbox(incident TEXT,channel TEXT,destination TEXT,state TEXT,tries INTEGER DEFAULT 0,next INTEGER DEFAULT 0,PRIMARY KEY(incident,channel,destination));
 CREATE TABLE IF NOT EXISTS epochs(segment TEXT PRIMARY KEY,reference TEXT,tolerance TEXT,threshold TEXT,accumulator TEXT);
 CREATE TABLE IF NOT EXISTS outcomes(id TEXT PRIMARY KEY,segment TEXT,net TEXT);
 CREATE TABLE IF NOT EXISTS acknowledgments(incident TEXT PRIMARY KEY,at INTEGER);
 CREATE TABLE IF NOT EXISTS heartbeat(name TEXT PRIMARY KEY,at INTEGER);
 CREATE TABLE IF NOT EXISTS identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT, experiment TEXT, owner TEXT, reserve TEXT);
 CREATE TABLE IF NOT EXISTS incident_reasons(incident TEXT,reason TEXT,at INTEGER,PRIMARY KEY(incident,reason));
 CREATE TABLE IF NOT EXISTS outcome_receipts(signature TEXT PRIMARY KEY,opportunity TEXT);
 CREATE TABLE IF NOT EXISTS reference_evidence(segment TEXT PRIMARY KEY,samples INTEGER,at INTEGER);
 CREATE TABLE IF NOT EXISTS incident_context(incident TEXT PRIMARY KEY,details TEXT);
 CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,event_ms INTEGER,ingested_ms INTEGER,digest TEXT,details TEXT);
 CREATE TABLE IF NOT EXISTS equity_marks(scope TEXT, at INTEGER, digest TEXT, details TEXT, PRIMARY KEY(scope,at));
 CREATE TABLE IF NOT EXISTS delivery_receipts(incident TEXT,channel TEXT,destination TEXT,ack TEXT,PRIMARY KEY(incident,channel,destination));
 `);
        try {
            this.atomic(() => {
                const existing = this.db
                    .prepare("select mode,experiment,owner,reserve from identity")
                    .get();
                if (existing) {
                    for (const key of [
                        "mode",
                        "experiment",
                        "owner",
                        "reserve",
                    ] as const) {
                        if (existing[key] !== context[key])
                            throw Error("Ledger identity mismatch");
                    }
                }
                else {
                    if (context.mode !== "mainnet_paper" &&
                        ["entries", "pending", "incidents", "outcomes"].some((table) => this.db.prepare("select 1 from " + table + " limit 1").get()))
                        throw Error("Legacy ledger must remain paper-only");
                    this.db
                        .prepare("insert into identity values(1,?,?,?,?)")
                        .run(context.mode, context.experiment, context.owner, context.reserve);
                }
            });
        }
        catch (e) {
            this.db.close();
            throw e;
        }
    }
    atomic<T>(fn: () => T) {
        const level = this.depth;
        const name = "ledger_" + level;
        this.db.exec(level ? "SAVEPOINT " + name : "BEGIN IMMEDIATE");
        this.depth++;
        try {
            const value = fn();
            this.db.exec(level ? "RELEASE " + name : "COMMIT");
            return value;
        }
        catch (e) {
            if (level)
                this.db.exec("ROLLBACK TO " + name + "; RELEASE " + name);
            else
                this.db.exec("ROLLBACK");
            throw e;
        }
        finally {
            this.depth--;
        }
    }
    active() {
        return this.db
            .prepare("select id,reason from incidents where active=1")
            .get();
    }
    private latch(reason: string, now: number, session = this.context.session, limits = pilot) {
        const active = this.active();
        if (active) {
            this.db
                .prepare("insert or ignore into incident_reasons values(?,?,?)")
                .run(active.id, reason, now);
            return String(active.id);
        }
        const id = randomUUID();
        this.db
            .prepare("insert into incidents values(?,?,?,1)")
            .run(id, now, reason);
        this.db
            .prepare("insert into incident_reasons values(?,?,?)")
            .run(id, reason, now);
        const insert = this.db.prepare("insert into outbox(incident,channel,destination,state) values(?,?,?,'pending')");
        for (const [channel, destination] of Object.entries(this.destinations))
            if (destination)
                insert.run(id, channel, destination);
        const details = {
            ...this.context,
            session,
            limits,
            settled: this.summary(session, now),
            pending: this.db
                .prepare("select id,session,cost,downside from pending")
                .all(),
        };
        this.db.prepare("insert into incident_context values(?,?)").run(id, JSON.stringify(details, (_, v) => typeof v === "bigint" ? String(v) : v));
        return id;
    }
    halt(reason: string, session = this.context.session, limits = pilot) {
        return this.atomic(() => this.latch(reason, Date.now(), session, limits));
    }
    summary(session: string, now = Date.now()) {
        let pnl = 0n, peak = 0n, sessionSpend = 0n, daySpend = 0n, adverse = 0n, inventory = 0n, capital = 0n, rent = 0n, infrastructure = 0n;
        for (const row of this.db
            .prepare("select * from entries where at<=? order by at,rowid")
            .iterate(now)) {
            const amount = BigInt(String(row.amount)), cost = BigInt(String(row.cost));
            if (row.kind === "execution") {
                const net = amount - cost;
                pnl += net;
                if (pnl + inventory > peak)
                    peak = pnl + inventory;
                if (row.session === session)
                    sessionSpend += cost;
                if (Number(row.at) > now - 86400000)
                    daySpend += cost;
                if (net < 0n && Number(row.at) > now - 900000)
                    adverse -= net;
            }
            else if (row.kind === "inventory") {
                inventory += amount;
                if (pnl + inventory > peak)
                    peak = pnl + inventory;
                if (amount < 0n && Number(row.at) > now - 900000)
                    adverse -= amount;
            }
            else if (row.kind === "capital")
                capital += amount;
            else if (row.kind === "rent")
                rent += amount;
            else if (row.kind === "infrastructure")
                infrastructure += amount;
        }
        return {
            pnl,
            drawdown: peak - pnl - inventory,
            sessionSpend,
            daySpend,
            adverse,
            inventory,
            capital,
            rent,
            infrastructure,
        };
    }
    private breach(session: string, cost: bigint, downside: bigint, now: number, limits: Limits, settled = false) {
        const exceeds = (value: bigint, cap: bigint) => value > cap || (settled && value === cap);
        const s = this.summary(session, now);
        if (exceeds(s.sessionSpend + cost, limits.spend) ||
            exceeds(s.daySpend + cost, limits.spend))
            return "gross spending cap";
        if (exceeds(downside - s.pnl - s.inventory, limits.loss))
            return "experiment loss cap";
        if (exceeds(s.drawdown + downside, limits.drawdown))
            return "drawdown cap";
        if (exceeds(s.adverse + downside, limits.burst))
            return "15-minute adverse loss cap";
        return null;
    }
    checkBudget(session: string, proposedCost = 0n, proposedDownside = 0n, limits = pilot) {
        return this.atomic(() => {
            if (this.active())
                return false;
            if (proposedCost < 0n || proposedDownside < proposedCost)
                throw Error("Invalid exposure");
            const p = this.db.prepare("select cost,downside from pending").get();
            const reason = this.breach(session, proposedCost + BigInt(String(p?.cost ?? 0)), proposedDownside + BigInt(String(p?.downside ?? 0)), Date.now(), limits);
            if (reason)
                this.latch(reason, Date.now(), session, limits);
            return !reason;
        });
    }
    reserve(id: string, session: string, cost: bigint, downside: bigint, limits = pilot) {
        if (!id || !session || cost <= 0n || downside < cost)
            throw Error("Invalid reservation");
        return this.atomic(() => {
            if (this.active())
                return false;
            const pending = this.db.prepare("select * from pending").get();
            if (pending)
                return (pending.id === id &&
                    pending.cost === String(cost) &&
                    pending.downside === String(downside) &&
                    pending.session === session);
            if (this.db.prepare("select id from entries where id=?").get(id))
                return false;
            const now = Date.now(), reason = this.breach(session, cost, downside, now, limits);
            if (reason) {
                this.latch(reason, now, session, limits);
                return false;
            }
            this.db
                .prepare("insert into pending values(1,?,?,?,?)")
                .run(id, session, String(cost), String(downside));
            return true;
        });
    }
    record(e: Entry, limits = pilot) {
        if (e.eventMs !== undefined &&
            (!Number.isSafeInteger(e.eventMs) ||
                e.eventMs < 0 ||
                e.eventMs > Date.now()))
            throw Error("Invalid event time");
        if (e.cost < 0n || (e.kind !== "execution" && e.cost !== 0n))
            throw Error("Invalid cost");
        return this.atomic(() => {
            const args = [
                e.session,
                e.kind,
                String(e.amount),
                String(e.cost),
                e.mint,
                String(e.units),
            ];
            const existing = this.db
                .prepare("select session,kind,amount,cost,mint,units from entries where id=?")
                .get(e.id);
            if (existing) {
                if (JSON.stringify(Object.values(existing)) !== JSON.stringify(args))
                    throw Error("Conflicting settlement");
                return;
            }
            const now = Date.now();
            this.db
                .prepare("insert into entries values(?,?,?,?,?,?,?,?)")
                .run(e.id, e.eventMs ?? now, ...args);
            if (e.kind === "execution") {
                const reserved = this.db
                    .prepare("select * from pending where id=?")
                    .get(e.id);
                if (reserved &&
                    (reserved.session !== e.session ||
                        e.cost > BigInt(String(reserved.cost)) ||
                        e.cost - e.amount > BigInt(String(reserved.downside))))
                    this.latch("Settlement exceeds reservation or mismatches session", now, e.session, limits);
                this.db
                    .prepare("delete from pending where id=? and session=?")
                    .run(e.id, e.session);
            }
            const reason = this.breach(e.session, 0n, 0n, now, limits, true);
            if (reason)
                this.latch(reason, now, e.session, limits);
        });
    }
    freezeReference(segment: string, reference: bigint, tolerance: bigint, threshold: bigint) {
        if (this.context.mode !== "live")
            throw Error("Frozen reference requires a live ledger");
        if (!segment ||
            reference <= 0n ||
            tolerance < 0n ||
            threshold <= 0n ||
            threshold > pilot.loss)
            throw Error("Invalid reference limits");
        this.atomic(() => {
            const samples = this.db
                .prepare("select net from outcomes where segment=?")
                .all(segment);
            const total = samples.reduce((n, row) => n + BigInt(String(row.net)), 0n);
            if (!samples.length || total / BigInt(samples.length) !== reference)
                throw Error("Reference must match the mean of resolved live opportunities");
            const pending = this.db.prepare("select downside from pending").get();
            const stats = this.summary(this.context.session);
            if (this.active() ||
                threshold >
                    pilot.loss +
                        (stats.pnl < 0n ? stats.pnl : 0n) -
                        BigInt(String(pending?.downside ?? 0)))
                throw Error("Reference threshold exceeds remaining risk capacity");
            this.db
                .prepare("insert into epochs values(?,?,?,?, '0')")
                .run(segment, String(reference), String(tolerance), String(threshold));
            this.db
                .prepare("insert into reference_evidence values(?,?,?)")
                .run(segment, samples.length, Date.now());
        });
    }
    resolvedOpportunity(id: string, segment: string, net: bigint, signatures = [id]) {
        if (this.context.mode !== "live" ||
            !id ||
            !segment ||
            !signatures.length ||
            new Set(signatures).size !== signatures.length)
            throw Error("Resolved live receipt signatures required");
        return this.atomic(() => {
            let contribution = 0n;
            for (const signature of signatures) {
                const row = this.db
                    .prepare("select e.amount,e.cost,r.id from entries e join receipts r on r.id=e.id where e.id=? and e.kind='execution'")
                    .get(signature);
                if (!row)
                    throw Error("Unreconciled live opportunity");
                contribution += BigInt(String(row.amount)) - BigInt(String(row.cost));
            }
            if (contribution !== net)
                throw Error("Opportunity differs from settled contribution");
            const old = this.db.prepare("select * from outcomes where id=?").get(id);
            if (old) {
                if (old.segment !== segment || old.net !== String(net))
                    throw Error("Conflicting opportunity");
                const previous = this.db
                    .prepare("select signature from outcome_receipts where opportunity=? order by signature")
                    .all(id)
                    .map((r) => String(r.signature));
                if (JSON.stringify(previous) !== JSON.stringify([...signatures].sort()))
                    throw Error("Conflicting opportunity signatures");
                return;
            }
            for (const signature of signatures)
                this.db
                    .prepare("insert into outcome_receipts values(?,?)")
                    .run(signature, id);
            this.db
                .prepare("insert into outcomes values(?,?,?)")
                .run(id, segment, String(net));
            const epoch = this.db
                .prepare("select * from epochs where segment=?")
                .get(segment);
            if (!epoch)
                return;
            const value = BigInt(String(epoch.accumulator)) +
                BigInt(String(epoch.reference)) -
                BigInt(String(epoch.tolerance)) -
                net;
            const g = value > 0n ? value : 0n;
            this.db
                .prepare("update epochs set accumulator=? where segment=?")
                .run(String(g), segment);
            if (g > BigInt(String(epoch.threshold)))
                this.latch("Performance deterioration: " +
                    segment +
                    " (" +
                    g +
                    " > " +
                    epoch.threshold +
                    " micro-USD)", Date.now());
        });
    }
    resumePaper(id: string) {
        if (this.context.mode === "live")
            throw Error("Paper resume cannot activate a live profile");
        return this.atomic(() => {
            const incident = this.active();
            if (!incident || incident.id !== id)
                throw Error("Active incident ID required");
            if (this.db.prepare("select id from pending").get() ||
                this.stale(90000) ||
                this.breach(this.context.session, 0n, 0n, Date.now(), pilot))
                throw Error("Reconciliation, heartbeat or budget checks failed");
            if ([
                String(incident.reason),
                ...this.db
                    .prepare("select reason from incident_reasons where incident=?")
                    .all(id)
                    .map((row) => String(row.reason)),
            ].some((reason) => !reason.startsWith("runner heartbeat") &&
                reason !== "operator request"))
                throw Error("Financial or integrity incident requires reviewed reconciliation");
            this.db.prepare("update incidents set active=0 where id=?").run(id);
            this.db
                .prepare("insert into acknowledgments values(?,?)")
                .run(id, Date.now());
        });
    }
    beat() {
        this.db
            .prepare("insert or replace into heartbeat values('runner',?)")
            .run(Date.now());
    }
    stale(maxAge: number) {
        const beat = this.db
            .prepare("select at from heartbeat where name='runner'")
            .get();
        return !beat || Date.now() - Number(beat.at) > maxAge;
    }
}
