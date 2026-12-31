import { Ledger } from "./ledger.ts";
export type State = "planned" | "committed" | "incurred" | "cancelled";
export function runway(db: Ledger, envelope = 500000000n) {
    db.db.exec("CREATE TABLE IF NOT EXISTS service_budget(id TEXT PRIMARY KEY, amount TEXT NOT NULL,review TEXT NOT NULL,state TEXT NOT NULL)");
    const rows = db.db.prepare("SELECT * FROM service_budget").all();
    const total = (state: State) => rows
        .filter((r) => r.state === state)
        .reduce((t, r) => t + BigInt(String(r.amount)), 0n);
    const account = db.summary(db.context.session);
    const equity = envelope + account.pnl + account.inventory + account.infrastructure;
    const pending = BigInt(String(db.db.prepare("SELECT downside FROM pending").get()?.downside ?? 0));
    return {
        envelope,
        planned: total("planned"),
        committed: total("committed"),
        incurred: total("incurred"),
        equity,
        pendingDownside: pending,
        capitalTransferred: account.capital,
        recoverableRent: account.rent,
        availableAfterPlans: equity - total("committed") - total("planned") - pending - account.rent,
    };
}
export function serviceBudget(db: Ledger, id: string, amount: bigint, review: string, state: State) {
    if (!["planned", "committed", "incurred", "cancelled"].includes(state) ||
        !id ||
        amount < 0n ||
        !Number.isFinite(Date.parse(review)))
        throw Error("Invalid service commitment");
    return db.atomic(() => {
        const start = runway(db);
        const old = db.db
            .prepare("select * from service_budget where id=?")
            .get(id);
        if (old && (old.amount !== String(amount) || old.review !== review))
            throw Error("Conflicting service commitment");
        if (old?.state === state)
            return start;
        if ((!old && state !== "planned") ||
            old?.state === "incurred" ||
            old?.state === "cancelled" ||
            (old?.state === "committed" && state === "planned") ||
            (state === "incurred" && old?.state !== "committed"))
            throw Error("Invalid service transition");
        if (!old && amount > start.availableAfterPlans)
            throw Error("Outside combined capital envelope");
        db.db
            .prepare("insert into service_budget values(?,?,?,?) on conflict(id) do update set state=excluded.state")
            .run(id, String(amount), review, state);
        if (state === "incurred")
            db.record({
                id: "infra/" + id,
                session: db.context.session,
                kind: "infrastructure",
                amount: -amount,
                cost: 0n,
                mint: "USD",
                units: -amount,
            });
        return runway(db);
    });
}
if (import.meta.main) {
    const [state, id, units, review] = process.argv.slice(2);
    const db = new Ledger(process.env.BOT_DB_PATH || "data/bot.sqlite");
    try {
        const record = state && state !== "show"
            ? serviceBudget(db, id, BigInt(units), review, state as State)
            : runway(db);
        console.log(JSON.stringify(record, (_, value) => (typeof value === "bigint" ? String(value) : value), 2));
    }
    finally {
        db.db.close();
    }
}
