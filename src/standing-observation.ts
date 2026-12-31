import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
const dayMs = 86400000;
const daily = { credits: 60000, traffic: 3000000000, disk: 134217728 };
export function reserveStandingObservation(db: DatabaseSync, now: number) {
    const day = Math.floor(now / dayMs);
    const end = (day + 1) * dayMs;
    db.exec("CREATE TABLE IF NOT EXISTS standing_observation(id TEXT PRIMARY KEY, day INTEGER NOT NULL, credits INTEGER NOT NULL, traffic INTEGER NOT NULL, disk INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS standing_observation_day ON standing_observation(day)");
    const spent = db.prepare("SELECT coalesce(sum(credits),0) credits,coalesce(sum(traffic),0) traffic,coalesce(sum(disk),0) disk FROM standing_observation WHERE day>=?").get(day)!;
    const credits = Math.min(15000, daily.credits - Number(spent.credits));
    const trafficBytes = Math.min(750000000, daily.traffic - Number(spent.traffic));
    const diskBytes = Math.min(4194304, daily.disk - Number(spent.disk));
    if (credits < 8 || trafficBytes < 10000 || diskBytes < 1000000 || end - now < 1000)
        return { available: false as const, retryAt: end };
    const id = randomUUID();
    db.prepare("INSERT INTO standing_observation(id,day,credits,traffic,disk) VALUES(?,?,?,?,?)")
        .run(id, day, credits, trafficBytes, diskBytes);
    return { available: true as const, id, options: { credits, trafficBytes, diskBytes, reconcileMs: 6000,
            absoluteDeadline: end, seconds: Math.ceil((end - now) / 1000), maxCandidates: 2000 } };
}
export function settleStandingObservation(db: DatabaseSync, id: string, meter: {
    estimatedCredits: number;
    outboundHttpBodyBytes: number;
    httpResponseBytes: number;
    websocketPayloadBytes: number;
}) {
    const parts = [meter.outboundHttpBodyBytes, meter.httpResponseBytes, meter.websocketPayloadBytes];
    const bytes = parts.reduce((sum, x) => sum + x, 0);
    if (![meter.estimatedCredits, ...parts, bytes].every(n => Number.isSafeInteger(n) && n >= 0))
        throw Error("Invalid standing observation meter");
    const prior = db.prepare("SELECT credits,traffic,closed FROM standing_observation WHERE id=?").get(id);
    if (!prior || (prior.closed && (prior.credits !== meter.estimatedCredits || prior.traffic !== bytes)))
        throw Error("Unknown or inconsistent standing observation settlement");
    if (!prior.closed)
        db.prepare("UPDATE standing_observation SET credits=?,traffic=?,closed=1 WHERE id=?")
            .run(meter.estimatedCredits, bytes, id);
}
