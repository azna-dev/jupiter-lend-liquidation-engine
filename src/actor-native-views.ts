import { createHash } from "node:crypto";
import { VersionedTransaction } from "@solana/web3.js";
import { getOracleProgramId } from "@jup-ag/lend/borrow";
import type { FixtureBank, NativeViewConfig, NativeViewValue } from "./fixture-bank.ts";
import { parseDiscovery } from "./discovery.ts";
const oracle = String(getOracleProgramId()), vault = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const selector = (name: string) => createHash("sha256").update("global:" + name).digest("hex").slice(0, 16);
const rates = new Set([selector("get_exchange_rate_liquidate"), selector("get_exchange_rate_operate")]);
const budget = "ComputeBudget111111111111111111111111111111", ata = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
type View = {
    wire: string;
    config: NativeViewConfig;
    expected: string;
};
const allowed = new Set(["commitment", "minContextSlot", "encoding", "sigVerify", "replaceRecentBlockhash", "accounts"]);
const observedMethods = new Set(["getAccountInfo", "getMultipleAccounts", "getLatestBlockhash", "getBalance", "getMinimumBalanceForRentExemption", "simulateTransaction"]);
function economicOutput(wire: string, config: NativeViewConfig, value: NativeViewValue) {
    if (wire.length > 8192 || config.encoding !== "base64" || config.sigVerify || config.replaceRecentBlockhash ||
        Object.keys(config).some(k => !allowed.has(k)) || (config.accounts &&
        (config.accounts.encoding !== "base64" || config.accounts.addresses.length > 2)))
        return;
    const message = VersionedTransaction.deserialize(Buffer.from(wire, "base64")).message;
    const ixs = message.compiledInstructions.map(ix => ({ program: String(message.staticAccountKeys[ix.programIdIndex]),
        selector: Buffer.from(ix.data).toString("hex", 0, 8) }));
    if (!ixs.length)
        return;
    const single = ixs.length === 1 && ixs[0].program === oracle && rates.has(ixs[0].selector);
    const combined = ixs.length === 2 && ixs[0].program === oracle && rates.has(ixs[0].selector) &&
        ixs[1].program === vault && ixs[1].selector === selector("get_exchange_prices");
    if (single || combined) {
        if (value.err !== null || (single && value.accounts !== null) || (combined && value.accounts?.length !== 2))
            return;
        const programs = combined ? [oracle, vault] : [oracle];
        const observed = programs.map((p, i) => {
            const prefix = "Program return: " + p + " ", rows = value.logs.filter(l => l.startsWith(prefix));
            if (rows.length !== 1)
                return;
            const bytes = Buffer.from(rows[0].slice(prefix.length), "base64");
            if (bytes.length !== (i === 0 ? 16 : 64))
                return;
            return bytes.toString("base64");
        });
        if (observed.includes(undefined))
            return;
        if (value.returnData.programId !== programs.at(-1) || value.returnData.data[0] !== observed.at(-1))
            return;
        return JSON.stringify(["getter", observed, (value.accounts ?? []).map(a => a && [a.owner, a.data])]);
    }
    if (ixs.at(-1)?.program !== vault || ixs.at(-1)?.selector !== "dfb3e27d302e274a" ||
        ixs[0].program !== budget || ixs[1]?.program !== ata || ixs[2]?.program !== ata || value.accounts !== null)
        return;
    const decision = parseDiscovery(value.logs, value.err, ixs.length - 1);
    if (decision.status === "discoveryOnly")
        return JSON.stringify(["sentinel", decision.result]);
}
export class ActorNativeViews {
    private readonly views: View[] = [];
    private readonly rents = new Map<number, number>();
    private supported = true;
    reason?: string;
    observeMethod = (method: string) => { if (!observedMethods.has(method)) {
        this.supported = false;
        this.reason = "unqualified method " + method;
    } };
    observeRent = (size: number, rent: number) => {
        if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(rent) || rent < 0 || this.rents.size >= 8)
            this.supported = false;
        else
            this.rents.set(size, rent);
    };
    observeView = (wire: string, config: NativeViewConfig, value: NativeViewValue) => {
        if (!this.supported)
            return;
        let expected: string | undefined;
        try {
            expected = economicOutput(wire, config, value);
        }
        catch { }
        if (expected === undefined || expected.length > 64 * 1024 || this.views.length >= 12) {
            this.supported = false;
            this.reason = "unqualified or oversized native view";
            return;
        }
        this.views.push({ wire, config: structuredClone(config), expected });
    };
    get size() { return this.views.length; }
    get ready() { return this.supported && this.views.some(v => v.expected.startsWith('["sentinel",')); }
    refresh(bank: FixtureBank) {
        if (!this.ready)
            return false;
        for (const [size, rent] of this.rents)
            if (bank.vm.minimumBalanceForRentExemption(BigInt(size)) !== BigInt(rent))
                return false;
        for (const v of this.views) {
            const next = bank.simulateReadOnly(v.wire, v.config);
            if (economicOutput(v.wire, v.config, next) !== v.expected)
                return false;
        }
        return true;
    }
}
