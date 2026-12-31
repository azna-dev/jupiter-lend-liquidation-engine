import type { DatabaseSync } from "node:sqlite";
export function standingControl(db: DatabaseSync, grant: string, instance: string) {
    db.exec("CREATE TABLE IF NOT EXISTS standing_control(grant_id TEXT PRIMARY KEY, admitted INTEGER NOT NULL, request_id INTEGER NOT NULL)");
    db.prepare(`INSERT INTO standing_control(grant_id,admitted,request_id)
    SELECT ?,admitted,request_id FROM standing_control ORDER BY request_id DESC,admitted ASC LIMIT 1
    ON CONFLICT(grant_id) DO UPDATE SET admitted=excluded.admitted,request_id=excluded.request_id
    WHERE excluded.request_id>standing_control.request_id`).run(grant);
    let prior = db.prepare("SELECT admitted,request_id FROM standing_control WHERE grant_id=?").get(grant);
    const write = db.prepare("INSERT INTO standing_control VALUES(?,?,?) ON CONFLICT(grant_id) DO UPDATE SET admitted=excluded.admitted,request_id=excluded.request_id");
    return (request?: {
        action?: string;
        id?: number;
        instance?: string;
    }) => {
        const id = request?.id;
        if (request && typeof id === "number" && Number.isSafeInteger(id) && id >= 0 &&
            id > Number(prior?.request_id ?? -1) && (request.action === "stop" ||
            (request.action === "start" && request.instance === instance))) {
            const admitted = Number(request.action === "start");
            write.run(grant, admitted, id);
            prior = { admitted, request_id: id };
        }
        return prior?.admitted === 1;
    };
}
