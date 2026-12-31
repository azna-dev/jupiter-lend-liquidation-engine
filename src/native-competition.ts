import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { getBase58Decoder } from "@solana/kit";
import { liquidationEffect } from "./paper-activity.ts";
export type NativeFill = {
    signature: string;
    vault: number;
    slot: number;
    at: number;
    debt: string;
    collateral: string;
};
export function nativeFills(data: unknown, start: number, now: number, owner: string | undefined, markets: ReadonlySet<number>) {
    if (!Array.isArray(data) || data.length > 128)
        throw Error("Invalid native receipt window");
    const result = new Map<string, NativeFill>();
    for (const row of data) {
        if (!row || row.failed !== false || row.payer === owner || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.payer) ||
            !Number.isSafeInteger(row.at) || row.at < start || row.at > now || !Number.isSafeInteger(row.slot) || row.slot <= 0 ||
            typeof row.hex !== "string" || !/^[0-9a-f]{128}$/.test(row.hex) || !Array.isArray(row.logs) ||
            row.logs.length > 512 || !row.logs.every((l: unknown) => typeof l === "string") ||
            !Array.isArray(row.vaults) || row.vaults.length > 32)
            continue;
        const signature = getBase58Decoder().decode(Buffer.from(row.hex, "hex"));
        for (const vault of row.vaults) {
            if (!markets.has(vault))
                continue;
            const amounts = liquidationEffect(row.logs, vault);
            if (amounts)
                result.set(signature + ":" + vault, { signature, vault, slot: row.slot, at: row.at, ...amounts });
        }
    }
    return [...result.values()];
}
export class CompetitionReader {
    private last?: bigint;
    private polling?: Promise<void>;
    private timer?: NodeJS.Timeout;
    private seen = new Set<string>();
    readonly stats = { source: "triton-processed", reads: 0, errors: 0, lastReadMs: 0, overflows: 0 };
    start(path: string, start: number, owner: string | undefined, markets: ReadonlySet<number>, apply: (fill: NativeFill) => void) {
        const read = async () => {
            const f = await open(path + ".fills", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
                const st = await f.stat({ bigint: true });
                if (!st.isFile() || (st.mode & 63n) !== 0n || st.size > 4194304n)
                    throw Error("Invalid native receipt file");
                if (st.mtimeNs === this.last)
                    return;
                const body = JSON.parse(await f.readFile("utf8"));
                const fills = nativeFills(body.rows, start, Date.now(), owner, markets);
                this.stats.overflows = body.dropped;
                for (const fill of fills) {
                    const key = fill.signature + ":" + fill.vault;
                    if (this.seen.has(key))
                        continue;
                    this.seen.add(key);
                    if (this.seen.size > 4096)
                        this.seen.delete(this.seen.values().next().value!);
                    apply(fill);
                }
                this.last = st.mtimeNs;
            }
            finally {
                await f.close();
            }
        };
        const poll = () => {
            if (!this.polling)
                this.polling = read().then(() => { this.stats.reads++; this.stats.lastReadMs = Date.now(); })
                    .catch(() => { this.stats.errors++; }).finally(() => { this.polling = undefined; });
            return this.polling;
        };
        this.timer = setInterval(poll, 5000).unref();
        void poll();
        return async () => { clearInterval(this.timer); await this.polling; await poll(); };
    }
}
