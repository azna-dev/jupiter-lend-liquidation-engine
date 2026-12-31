import { recordRead, readStart } from "./replay-recorder.ts";
import { currentRequestPurpose } from "./execution-latency.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { executionMilestone, recordDispatchBoundary, startExecutionSpan, traceDelivery } from "./execution-latency.ts";
import { getSignatureFromTransaction, getTransactionDecoder, } from "@solana/kit";
import { coordinatedDispatch } from "./paper-budget.ts";
import { DispatchPrevented, type Lookup } from "./lifecycle.ts";
import type { Receipt } from "./receipt.ts";
import type { SettlementEvent } from "./settlement.ts";
import { readFileSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DeliveryPath } from "./live-signer.ts";
import type { Product } from "./provider-capacity.ts";
import { FinancialPreparationUnavailable, type FinancialReadWindow } from "./financial-preparation.ts";
export function pilotDeliveryPath(value: unknown) {
    if (value === "helius-rpc")
        return "rpc" as const;
    if (value === "triton-jet")
        return "triton-jet" as const;
    throw Error("Unsupported pilot delivery policy");
}
export function tritonMainnetEndpoint(input: string) {
    if (!/^https:\/\/[a-z0-9-]+\.mainnet\.rpcpool\.com\/trt_rpc_[A-Za-z0-9_-]+$/.test(input))
        throw Error("Expected a private Triton mainnet endpoint");
    return input;
}
export function loadJetEndpoint() {
    try {
        const file = process.env.TRITON_JET_RPC_FILE;
        const path = file || join(homedir(), ".config", "liquidation-engine", "providers.json");
        const stat = statSync(path);
        if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077)))
            throw Error();
        const raw = readFileSync(path, "utf8");
        return tritonMainnetEndpoint(file ? raw.trim() : JSON.parse(raw).tritonJet);
    }
    catch {
        throw Error("Missing or invalid private Triton Jet credential");
    }
}
export const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const reads = new Set([
    "getGenesisHash",
    "getAccountInfo",
    "getMultipleAccounts",
    "getProgramAccounts",
    "getBalance",
    "getSlot",
    "getBlockHeight",
    "getBlockTime",
    "getLatestBlockhash",
    "isBlockhashValid",
    "getTransaction",
    "getSignatureStatuses",
    "getBlocks",
    "getBlock",
    "getFirstAvailableBlock",
    "simulateTransaction",
    "getFeeForMessage",
    "getRecentPrioritizationFees",
    "getMinimumBalanceForRentExemption",
]);
export function heliusEndpoint(input: string) {
    const u = new URL(input);
    if (u.origin !== "https://mainnet.helius-rpc.com" ||
        u.pathname !== "/" ||
        u.username ||
        u.password ||
        u.hash)
        throw Error("Expected mainnet Helius RPC");
    return u.href;
}
export function signedRequest(wire: Uint8Array, minContextSlot: number) {
    const signature = getSignatureFromTransaction(getTransactionDecoder().decode(wire));
    if (!signature || !Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
        throw Error("Invalid signed request");
    return {
        method: "sendTransaction",
        params: [
            Buffer.from(wire).toString("base64"),
            {
                encoding: "base64",
                skipPreflight: false,
                preflightCommitment: "confirmed",
                maxRetries: 0,
                minContextSlot,
            },
        ],
    };
}
export function absoluteFee(microLamportsPerCu: bigint, units: number) {
    if (microLamportsPerCu < 0n ||
        !Number.isSafeInteger(units) ||
        units < 1 ||
        units > 1400000)
        throw Error("Invalid compute fee quote");
    return (microLamportsPerCu * BigInt(units) + 999999n) / 1000000n;
}
export const versionOneReceipt = {
    commitment: "finalized",
    encoding: "jsonParsed",
    maxSupportedTransactionVersion: 1,
} as const;
export async function providerTurn(bucket: Product, deadline = Date.now() + 6000, kind: import("./paper-budget.ts").RequestClass = "decision", method = "*") {
    if (bucket === "jupiter")
        return;
    const fast = process.env.HELIUS_VERIFIED_PLAN === "developer";
    const at = await coordinatedDispatch("data/provider-clock.sqlite", bucket, bucket === "triton" ? 105 : fast ? 21 : 105, Date.now(), deadline, kind, method);
    if (at > deadline)
        throw Error("Provider queue exceeds decision deadline");
    const wait = at - Date.now();
    if (wait > 0)
        await sleep(wait);
}
export class LiveRpc {
    #endpoint: string;
    #genesisQualification?: Promise<void>;
    #jetEndpoint?: string;
    #jetQualification?: Promise<void>;
    constructor(endpoint: string, jetEndpoint?: string) {
        if (jetEndpoint !== undefined)
            this.#jetEndpoint = tritonMainnetEndpoint(jetEndpoint);
        this.#endpoint = heliusEndpoint(endpoint);
    }
    private async request(body: string, options: {
        authority?: () => void;
        endpoint?: string;
        deadline?: number;
        readWindow?: FinancialReadWindow;
    } = {}) {
        const { authority, endpoint = this.#endpoint, readWindow } = options;
        const deadline = options.deadline ?? readWindow?.deadlineMs ?? Date.now() + 6000;
        const queue = startExecutionSpan("rpc.throttle");
        const method = JSON.parse(body).method;
        const purpose = startExecutionSpan("rpc.purpose." + currentRequestPurpose() + "." + method);
        const product = endpoint === this.#endpoint ? "helius" : endpoint === this.#jetEndpoint ? "triton" : "sender";
        const requestSpan = startExecutionSpan("rpc." + product + "." + method);
        try {
            readWindow?.check();
            const turn = providerTurn(product, Math.min(deadline, Date.now() + 6000), authority ? "delivery" :
                ["getSignatureStatuses", "getTransaction", "getBlocks"].includes(method) ? "recovery" : "decision", method);
            await (readWindow ? readWindow.waitFor(turn) : turn);
            readWindow?.check();
            if (authority) {
                try {
                    if (existsSync("/etc/jupiter-challenger-role"))
                        throw Error("Challenger dispatch prohibited");
                    if (Date.now() > deadline)
                        throw Error("Dispatch deadline expired");
                    authority();
                }
                catch (error) {
                    throw new DispatchPrevented("Dispatch fenced before transport", { cause: error });
                }
            }
        }
        catch (error) {
            requestSpan();
            purpose();
            if (readWindow && error instanceof Error &&
                (error.message === "Provider queue exceeds decision deadline" || error.message === "Provider deadline expired"))
                throw new FinancialPreparationUnavailable(error.message, { cause: error });
            if (authority && !(error instanceof DispatchPrevented))
                throw new DispatchPrevented("Pre-transport gate denied dispatch", { cause: error });
            throw error;
        }
        finally {
            queue();
        }
        if (authority)
            recordDispatchBoundary("fetchHandoff");
        const response = startExecutionSpan(authority ? "delivery.fetch" : "rpc.fetch");
        const send = () => fetch(endpoint, {
            method: "POST",
            body,
            headers: { "content-type": "application/json" },
            redirect: "error",
            signal: readWindow?.signal ?? AbortSignal.timeout(5000),
        });
        const replayStart = authority ? undefined : readStart();
        const r = await (authority ? traceDelivery(send) : send()).catch(() => {
            recordRead(replayStart, product, method, body, 0, "");
            readWindow?.check();
            throw Error(product + " transport unavailable");
        }).finally(() => { response(); requestSpan(); purpose(); });
        if (r.status === 429) {
            const delay = 1000 * Number(r.headers.get("retry-after") ?? 1);
            const cooldown = coordinatedDispatch("data/provider-clock.sqlite", product, 105, Date.now(), Infinity, "recovery", method, Number.isFinite(delay) ? Math.min(60000, Math.max(1000, delay)) : 1000);
            await (readWindow ? readWindow.waitFor(cooldown) : cooldown);
        }
        if (replayStart !== undefined) {
            if (!r.ok)
                recordRead(replayStart, product, method, body, r.status, "");
            else {
                const text = r.text.bind(r);
                r.text = async () => { const raw = await text(); recordRead(replayStart, product, method, body, r.status, raw); return raw; };
                r.json = async () => JSON.parse(await r.text());
            }
        }
        if (!r.ok)
            throw Error(product + " HTTP " + r.status);
        return r;
    }
    readonly sdkFetch = async (_url: any, init?: any) => {
        const body = String(init?.body), j = JSON.parse(body);
        if (!reads.has(j.method) || j.jsonrpc !== "2.0")
            throw Error("Unexpected SDK method");
        return this.request(body);
    };
    async read(method: string, params: any[] = [], window?: FinancialReadWindow) {
        if (!reads.has(method))
            throw Error("Unsupported read");
        const j = await (await this.request(JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }), { readWindow: window })).json();
        window?.check();
        const envelope = j?.id === 1 && j.jsonrpc === "2.0";
        if (!envelope || j.error || !("result" in j))
            throw Error("Failed Helius " +
                method +
                " (" +
                (envelope && !("result" in j) && Number.isInteger(j.error?.code) ? j.error.code : "malformed") +
                ")");
        return j.result;
    }
    genesis(window?: FinancialReadWindow) {
        window?.check();
        const qualification = this.#genesisQualification ??= this.read("getGenesisHash", [], window).then(value => {
            if (value !== mainnetGenesis)
                throw Error("Mainnet genesis mismatch");
        }).catch(error => {
            this.#genesisQualification = undefined;
            throw error;
        });
        return window ? window.waitFor(qualification) : qualification;
    }
    qualifyJet() {
        const endpoint = this.#jetEndpoint ??= loadJetEndpoint();
        return this.#jetQualification ??= this.request(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash", params: [] }), { endpoint }).then(async (response) => {
            const j = await response.json();
            if (j.id !== 1 || j.jsonrpc !== "2.0" || j.error || j.result !== mainnetGenesis)
                throw Error("Triton mainnet qualification failed");
        }).catch(error => {
            this.#jetQualification = undefined;
            throw error;
        });
    }
    async qualifyDelivery(path: DeliveryPath) {
        await Promise.all([this.genesis(), path === "triton-jet" && this.qualifyJet()]);
    }
    async deliver(wire: Uint8Array, minSlot: number, authority: () => void, path: DeliveryPath = "rpc", deadline = Date.now() + 6000) {
        const body = signedRequest(wire, minSlot);
        let endpoint = this.#endpoint;
        if (path === "triton-jet") {
            try {
                await this.qualifyJet();
                endpoint = this.#jetEndpoint!;
            }
            catch (error) {
                throw new DispatchPrevented("Triton endpoint unqualified", { cause: error });
            }
        }
        else if (path === "sender-swqos" || path === "sender-max") {
            const u = new URL("https://sender.helius-rpc.com/fast");
            const key = new URL(this.#endpoint).searchParams.get("api-key");
            if (!key)
                throw Error("Sender API key required");
            u.searchParams.set("api-key", key);
            if (path === "sender-swqos")
                u.searchParams.set("swqos_only", "true");
            endpoint = u.href;
        }
        else if (path !== "rpc")
            throw new DispatchPrevented("Unknown delivery route");
        executionMilestone("transport-selected", { transport: path, minContextSlot: minSlot });
        const j = await (await this.request(JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }), { authority, endpoint, deadline })).json();
        if (j.id !== 1 ||
            j.jsonrpc !== "2.0" ||
            j.error ||
            typeof j.result !== "string")
            throw Error("Missing or rejected acknowledgement");
        executionMilestone("transport-ack", { transport: path, signature: j.result });
        return j.result as string;
    }
}
type RpcRead = {
    read(method: string, params?: any[]): Promise<any>;
};
const n = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;
export async function lookupLive(rpc: RpcRead, signature: string, blockhash: string, startSlot: number, lastHeight: number, event: (r: Receipt) => SettlementEvent): Promise<Lookup> {
    const statuses = await rpc.read("getSignatureStatuses", [
        [signature],
        { searchTransactionHistory: true },
    ]);
    if (!n(statuses.context?.slot) ||
        !Array.isArray(statuses.value) ||
        statuses.value.length !== 1)
        throw Error("Incomplete signature status");
    const status = statuses.value[0];
    if (status !== null) {
        if (!n(status.slot) || status.slot < startSlot || !("err" in status))
            throw Error("Malformed transaction status");
        if (["processed", "confirmed", "finalized"].includes(status.confirmationStatus))
            executionMilestone("signature-status-observed", { signature, slot: status.slot, commitment: status.confirmationStatus, failed: status.err !== null });
        if (status.confirmationStatus === "finalized") {
            const receipt = await rpc.read("getTransaction", [
                signature,
                versionOneReceipt,
            ]);
            if (!receipt ||
                receipt.slot !== status.slot ||
                !receipt.meta ||
                !("err" in receipt.meta) ||
                (status.err === null) !== (receipt.meta.err === null))
                throw Error("Finalized receipt unavailable or inconsistent");
            return { state: "finalized", signature, event: event(receipt) };
        }
        return {
            state: ["processed", "confirmed"].includes(status.confirmationStatus)
                ? status.confirmationStatus
                : "unknown",
            signature,
        };
    }
    const finalizedHeight = await rpc.read("getBlockHeight", [
        { commitment: "finalized" },
    ]);
    const valid = await rpc.read("isBlockhashValid", [
        blockhash,
        { commitment: "confirmed", minContextSlot: startSlot },
    ]);
    const finalizedSlot = await rpc.read("getSlot", [
        { commitment: "finalized" },
    ]);
    if (!n(finalizedHeight) ||
        !n(finalizedSlot) ||
        !n(valid.context?.slot) ||
        valid.context.slot < startSlot ||
        typeof valid.value !== "boolean")
        throw Error("Invalid finalized state");
    const missing = {
        state: "missing" as const,
        signature,
        blockhash,
        blockhashValid: valid.value,
        finalizedHeight,
        finalizedSlot,
        completeHistory: null,
    };
    if (valid.value || finalizedHeight <= lastHeight || finalizedSlot < startSlot)
        return missing;
    const through = Math.min(finalizedSlot, startSlot + 512);
    const first = await rpc.read("getFirstAvailableBlock");
    if (!n(first) || first > startSlot)
        return missing;
    const slots = await rpc.read("getBlocks", [
        startSlot,
        through,
        { commitment: "finalized" },
    ]);
    if (!Array.isArray(slots) ||
        slots[0] !== startSlot ||
        slots.some((s) => s > through) ||
        !slots.every((s, i) => n(s) && (!i || s > slots[i - 1])))
        return missing;
    let prev: number | undefined, prevHash: string | undefined;
    for (const slot of slots) {
        const b = await rpc.read("getBlock", [
            slot,
            {
                commitment: "finalized",
                transactionDetails: "signatures",
                rewards: false,
                maxSupportedTransactionVersion: 1,
            },
        ]);
        if (!b ||
            !Array.isArray(b.signatures) ||
            typeof b.blockhash !== "string" ||
            !n(b.blockHeight) ||
            (slot === startSlot && b.blockhash !== blockhash) ||
            (prev !== undefined &&
                (b.parentSlot !== prev || b.previousBlockhash !== prevHash)))
            return missing;
        if (b.signatures.includes(signature)) {
            const receipt = await rpc.read("getTransaction", [
                signature,
                versionOneReceipt,
            ]);
            if (receipt?.slot === slot &&
                receipt.transaction?.signatures?.[0] === signature &&
                receipt.meta &&
                "err" in receipt.meta)
                return { state: "finalized", signature, event: event(receipt) };
            return { state: "unknown", signature };
        }
        if (b.blockHeight > lastHeight)
            return {
                ...missing,
                finalizedSlot: slot,
                finalizedHeight: b.blockHeight,
                completeHistory: { fromSlot: startSlot, throughSlot: slot },
            };
        prev = slot;
        prevHash = b.blockhash;
    }
    return missing;
}
