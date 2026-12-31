import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getOracleProgramId } from "@jup-ag/lend/borrow";
import { PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { referenceMarket } from "./market-registry.ts";
const oracleProgram = String(getOracleProgramId());
const pins: {
    programs: {
        address: string;
    }[];
} = JSON.parse(readFileSync(new URL("../config/eurc-route-identities.json", import.meta.url), "utf8"));
const pinnedOracle = pins.programs.some(p => p.address === oracleProgram);
const selector = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const getters = [selector("global:get_exchange_rate_operate"), selector("global:get_exchange_rate_liquidate")];
const oracleDiscriminator = selector("account:Oracle");
export type SnapshotViewRequest = {
    method: "getLatestBlockhash" | "simulateTransaction";
    id: string | number;
};
export function classifyMarketSnapshotView(body: unknown, slot: number, purpose: string, oracle: AccountInfo<Buffer> | null | undefined, marketId: number): SnapshotViewRequest | undefined {
    if (purpose !== "liquidationSdk" || typeof body !== "string" || !pinnedOracle)
        return;
    try {
        const market = referenceMarket(marketId);
        if (!market.sources.length || market.sources.length > 2 || market.sources.some(s => s.type !== "chainlink"))
            return;
        const oracleAccounts = [market.oracle, ...market.sources.map(s => s.address)];
        const request = JSON.parse(body), params = request.params;
        if (request.jsonrpc !== "2.0" || !Array.isArray(params) ||
            !(typeof request.id === "string" || Number.isSafeInteger(request.id)))
            return;
        const method = request.method;
        if (method !== "getLatestBlockhash" && method !== "simulateTransaction")
            return;
        const config = params[method === "getLatestBlockhash" ? 0 : 1];
        const allowed = method === "getLatestBlockhash" ? ["commitment", "minContextSlot"] :
            ["commitment", "minContextSlot", "encoding", "sigVerify", "replaceRecentBlockhash"];
        if (params.length !== (method === "getLatestBlockhash" ? 1 : 2) || !config || Array.isArray(config) ||
            config.commitment !== "confirmed" || Object.keys(config).some(k => !allowed.includes(k)) ||
            (config.minContextSlot !== undefined && (!Number.isSafeInteger(config.minContextSlot) ||
                config.minContextSlot < 0 || config.minContextSlot > slot)))
            return;
        if (method === "getLatestBlockhash")
            return { method, id: request.id };
        if (config.encoding !== "base64" || (config.sigVerify !== undefined && config.sigVerify !== false) ||
            (config.replaceRecentBlockhash !== undefined && config.replaceRecentBlockhash !== false) ||
            typeof params[0] !== "string" || params[0].length > 8192 || !oracle || oracle.executable ||
            String(oracle.owner) !== oracleProgram || oracle.data.length < 10 ||
            !oracle.data.subarray(0, 8).equals(oracleDiscriminator))
            return;
        const wire = Buffer.from(params[0], "base64");
        if (wire.toString("base64") !== params[0])
            return;
        const tx = VersionedTransaction.deserialize(wire), message = tx.message;
        if (message.version !== "legacy" || message.header.numRequiredSignatures !== 1 || tx.signatures.length !== 1 ||
            !Buffer.from(tx.serialize()).equals(wire) || message.compiledInstructions.length !== 1 ||
            message.staticAccountKeys.length !== oracleAccounts.length + 2)
            return;
        const ix = message.compiledInstructions[0], data = Buffer.from(ix.data);
        if (String(message.staticAccountKeys[ix.programIdIndex]) !== oracleProgram ||
            message.isAccountSigner(ix.programIdIndex) || message.isAccountWritable(ix.programIdIndex) ||
            data.length !== 10 || !getters.some(g => data.subarray(0, 8).equals(g)) ||
            !data.subarray(8).equals(oracle.data.subarray(8, 10)) || ix.accountKeyIndexes.length !== oracleAccounts.length ||
            ix.accountKeyIndexes.some((index, i) => message.isAccountSigner(index) || message.isAccountWritable(index) ||
                String(message.staticAccountKeys[index]) !== oracleAccounts[i]))
            return;
        return { method, id: request.id };
    }
    catch {
        return;
    }
}
export function classifyEurcSnapshotView(body: unknown, slot: number, purpose: string, oracle: AccountInfo<Buffer> | null | undefined): SnapshotViewRequest | undefined {
    return classifyMarketSnapshotView(body, slot, purpose, oracle, 3);
}
export async function sameSnapshotViewResponse(request: SnapshotViewRequest, response: Response, slot: number) {
    if (!response.ok)
        return false;
    try {
        const body = await response.clone().json();
        if (body.jsonrpc !== "2.0" || body.id !== request.id || body.error !== undefined ||
            body.result?.context?.slot !== slot || !Number.isSafeInteger(body.result.context.slot))
            return false;
        const value = body.result.value;
        if (request.method === "simulateTransaction")
            return value?.err === null;
        return typeof value?.blockhash === "string" && new PublicKey(value.blockhash).toBase58() === value.blockhash &&
            Number.isSafeInteger(value.lastValidBlockHeight) && value.lastValidBlockHeight >= 0;
    }
    catch {
        return false;
    }
}
export const eurcSnapshotOracleAddress = referenceMarket(3).oracle;
