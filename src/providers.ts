import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const path = join(homedir(), ".config", "liquidation-engine", "providers.json");
try {
    const stat = statSync(path);
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
        throw Error("Provider credential file requires owner-only permissions");
    const { helius, jupiter } = JSON.parse(readFileSync(path, "utf8"));
    if (typeof helius !== "string" ||
        typeof jupiter !== "string" ||
        !helius ||
        !jupiter)
        throw Error("Incomplete provider configuration");
    const query = new URLSearchParams({ "api-key": helius });
    process.env.HELIUS_RPC_URL ??= "https://mainnet.helius-rpc.com/?" + query;
    process.env.HELIUS_WS_URL ??= "wss://mainnet.helius-rpc.com/?" + query;
    process.env.JUPITER_API_KEY ??= jupiter;
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        throw Error("Unable to load private provider configuration");
}
