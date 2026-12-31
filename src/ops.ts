import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { channels } from "./channels.ts";
import nodemailer from "nodemailer";
import { runway } from "./runway.ts";
import { Ledger, pilot } from "./ledger.ts";
import { json } from "./sandbox.ts";
export class DeliveryError extends Error {
    kind: "configuration" | "ambiguous";
    constructor(kind: DeliveryError["kind"]) {
        super("Delivery " + kind);
        this.kind = kind;
    }
}
export async function send(channel: string, dest: string, message: string) {
    if (channel !== "email")
        throw new DeliveryError("configuration");
    const env = process.env;
    if (!dest ||
        dest !== channels.email ||
        !env.SMTP_HOST ||
        !env.SMTP_USER ||
        !env.SMTP_PASSWORD ||
        !env.SMTP_FROM)
        throw new DeliveryError("configuration");
    const port = Number(env.SMTP_PORT || 587);
    const smtp = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port,
        secure: port === 465,
        requireTLS: true,
        auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
        connectionTimeout: 8000,
        socketTimeout: 10000,
        greetingTimeout: 8000,
    });
    const res = await smtp
        .sendMail({
        from: env.SMTP_FROM,
        to: dest,
        subject: "Solana liquidator operational alert",
        text: message,
    })
        .catch((error: {
        responseCode?: number;
        code?: string;
    }) => {
        throw new DeliveryError(error.code === "EAUTH" || Number(error.responseCode) >= 500
            ? "configuration"
            : "ambiguous");
    });
    if (!res.accepted.length)
        throw new DeliveryError("configuration");
    return res.messageId;
}
export async function deliver(db: Ledger, transport: (channel: string, dest: string, message: string) => Promise<string | void> = send) {
    if (transport === send &&
        (db.context.mode === "controlled_protocol_fixture" ||
            db.context.mode === "reference_wallet"))
        throw Error("Research/fixture alerts require a test transport");
    const now = Date.now();
    const rows = db.db
        .prepare("select o.*,i.at,i.reason,c.details from outbox o join incidents i on o.incident=i.id left join incident_context c on c.incident=i.id where o.state not in ('accepted','configuration') and o.next<=? limit 20")
        .all(now);
    for (const r of rows) {
        const args = [r.incident, r.channel, r.destination];
        if (!db.db
            .prepare("update outbox set state='attempted',tries=tries+1,next=? where incident=? and channel=? and destination=? and next<=? and state not in ('accepted','configuration')")
            .run(now + 60000, ...args, now).changes)
            continue;
        const ctx = r.details ? JSON.parse(String(r.details)) : db.context;
        const limits = ctx.limits ?? pilot;
        const settled = ctx.settled ?? db.summary(ctx.session);
        const pending = ctx.pending ??
            db.db.prepare("select id,session,cost,downside from pending").all();
        const pendingCost = pending.reduce((sum: bigint, p: {
            cost: string;
        }) => sum + BigInt(p.cost), 0n);
        const msg = JSON.stringify({
            ...ctx,
            limits,
            settled,
            pending,
            budgetsUnit: "micro-USD",
            remainingSessionSpend: BigInt(limits.spend) - BigInt(settled.sessionSpend) - pendingCost,
            remainingDaySpend: BigInt(limits.spend) - BigInt(settled.daySpend) - pendingCost,
            incident: r.incident,
            reason: r.reason,
            utc: new Date(Number(r.at)).toISOString(),
            localTime: new Date(Number(r.at)).toLocaleString(undefined, {
                timeZone: ctx.timezone,
            }),
            recovery: "npm run risk:status",
        }, json);
        let state = "accepted", receipt: string | void, delay = Math.min(3600000, 5000 * 2 ** Math.min(Number(r.tries), 10));
        try {
            receipt = await transport(String(r.channel), String(r.destination), msg);
        }
        catch (e) {
            state = e instanceof DeliveryError ? e.kind : "ambiguous";
        }
        db.atomic(() => {
            const update = db.db
                .prepare("update outbox set state=?,next=? where incident=? and channel=? and destination=? and state='attempted' and tries=?")
                .run(state, Date.now() + delay, ...args, Number(r.tries) + 1);
            if (update.changes && state === "accepted" && receipt)
                db.db
                    .prepare("insert or replace into delivery_receipts values(?,?,?,?)")
                    .run(...args, receipt);
        });
    }
}
if (import.meta.main) {
    const db = new Ledger(process.env.BOT_DB_PATH || "data/bot.sqlite");
    switch (process.argv[2]) {
        case "halt":
            console.log(db.halt(process.argv.slice(3).join(" ") || "operator request"));
            break;
        case "resume": {
            const i = process.argv.indexOf("--incident");
            if (i < 0 || !process.argv.includes("--acknowledge"))
                throw Error("Specify --incident ID --acknowledge");
            db.resumePaper(process.argv[i + 1]);
            console.log("Paper monitoring rearmed");
            break;
        }
        case "report":
            console.log(JSON.stringify({
                unit: "micro-USD",
                context: db.context,
                settled: db.summary(db.context.session),
                infrastructureRunway: runway(db),
                activeIncident: db.active() ?? null,
                pending: db.db.prepare("select * from pending").all(),
            }, json, 2));
            break;
        case "watchdog":
            do {
                if (db.stale(90000))
                    db.halt("runner heartbeat missing or older than 90 seconds");
                await deliver(db);
                if (process.argv.includes("--once"))
                    break;
                await new Promise((r) => setTimeout(r, 10000));
            } while (true);
            break;
        case "test": {
            const channel = process.argv[process.argv.indexOf("--channel") + 1];
            if (!process.argv.includes("--send"))
                throw Error("Explicit --send required");
            const dest = channels.email;
            if (channel !== "email" || !dest)
                throw new DeliveryError("configuration");
            await send(channel, dest, "Solana liquidator operator delivery test");
            mkdirSync("data", { recursive: true });
            writeFileSync("data/test-" + channel + ".json", JSON.stringify({
                acceptedAt: new Date().toISOString(),
                destination: createHash("sha256").update(dest).digest("hex"),
            }));
            break;
        }
        default:
            throw Error("Unknown operation");
    }
    db.db.close();
}
