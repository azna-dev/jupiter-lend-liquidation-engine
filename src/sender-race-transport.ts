import { SenderRateLimited, type SenderRoute } from "./sender-race.ts";
import { tritonMainnetEndpoint } from "./live-delivery.ts";
import { readFileSync, statSync } from "node:fs";
export function loadIrisEndpoint() {
    const path = process.env.ASTRALANE_API_KEY_FILE;
    if (!path || !statSync(path).isFile() || (process.platform !== "win32" && (statSync(path).mode & 0o077)))
        throw Error("Missing or insecure Astralane credential file");
    const key = readFileSync(path, "utf8").trim();
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(key))
        throw Error("Invalid Astralane credential");
    const url = new URL("https://edge.astralane.io/iris");
    url.searchParams.set("api-key", key);
    return url.href;
}
type RaceEndpoints = Partial<Record<SenderRoute, string>>;
const hosts = {
    jito: new Set(["mainnet.block-engine.jito.wtf"]),
    helius: new Set(["sender.helius-rpc.com"]),
    astralane: new Set(["edge.astralane.io"]),
};
export function validateRaceEndpoint(route: SenderRoute, input: string) {
    if (route === "jet")
        return tritonMainnetEndpoint(input);
    const url = new URL(input);
    if (url.protocol !== "https:" || url.port || url.hash || url.username || url.password || !hosts[route].has(url.hostname))
        throw Error("Unapproved sender origin for " + route);
    const path = { jito: "/api/v1/transactions", helius: "/fast", astralane: "/iris" }[route];
    if (url.pathname !== path)
        throw Error("Unexpected sender method path for " + route);
    if (route === "helius")
        url.searchParams.set("swqos_only", "true");
    if (route === "jito")
        url.searchParams.delete("bundleOnly");
    return url.href;
}
export function raceTransport(endpoints: RaceEndpoints, http: typeof fetch = fetch) {
    const prepared = new Map<SenderRoute, string>();
    for (const route of Object.keys(endpoints) as SenderRoute[])
        prepared.set(route, validateRaceEndpoint(route, endpoints[route]!));
    return async (route: SenderRoute, wire: Uint8Array, signature: string, minSlot: number) => {
        const endpoint = prepared.get(route);
        if (!endpoint || !Number.isSafeInteger(minSlot) || minSlot < 0)
            throw Error("Sender route unavailable");
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [
                Buffer.from(wire).toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 0, minContextSlot: minSlot }
            ] });
        try {
            const response = await http(endpoint, { method: "POST", redirect: "error", body,
                headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000) });
            if (response.status === 429)
                throw new SenderRateLimited(route, "http");
            const json = await response.json() as {
                id?: number;
                jsonrpc?: string;
                error?: {
                    code?: number;
                    message?: string;
                };
                result?: string;
            };
            if (json.id === 1 && json.jsonrpc === "2.0" && json.error &&
                (json.error.code === 429 || /rate[ -]limit|too many requests|exceeded.*(?:requests per second|rps|tps)/i.test(json.error.message ?? "")))
                throw new SenderRateLimited(route, "rpc");
            if (!response.ok)
                throw Error();
            if (json.id !== 1 || json.jsonrpc !== "2.0" || json.error || json.result !== signature)
                throw Error();
            return signature;
        }
        catch (error) {
            if (error instanceof SenderRateLimited)
                throw error;
            throw Error(route + " submission unacknowledged");
        }
    };
}
