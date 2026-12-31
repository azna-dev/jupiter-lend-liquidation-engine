import { readStart, recordRead } from "./replay-recorder.ts";
import { completeQuoteBounds } from "./quote-marks.ts";
import { parsePriceBounds } from "./prepared-marks.ts";
import { PaperBudget } from "./paper-budget.ts";
import { PublicKey } from "@solana/web3.js";
import { AccountLayout } from "@solana/spl-token";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import type { LiveRpc } from "./live-delivery.ts";
import type { FinancialReadWindow } from "./financial-preparation.ts";
import type { SettlementEvent, EquitySnapshot } from "./settlement.ts";
import { branchAccountBytes, type BranchAuthorization } from "./eurc-branch.ts";
import { referenceDecimals } from "./market-registry.ts";
import { marketTokenProgram, verifyMarketTokenAccount } from "./market-token.ts";
import { fixturePublicActor } from "./fixture-identities.ts";
const publishedFixtureIdentities = new Set(Object.values(fixturePublicActor).map(key => key.toBase58()));
export function isPublishedFixtureIdentity(address: string) {
    return publishedFixtureIdentities.has(address);
}
export const liveMints = [
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
] as const;
const [sol, usdc, eurc] = liveMints;
export const uint = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
export type LiveMark = {
    atMs: number;
    slot: number;
    prices: Record<string, string>;
    upperPrices: Record<string, string>;
    source: string;
};
export async function getMarks(rpc: LiveRpc, slot: number, requested: readonly string[] = liveMints, window?: FinancialReadWindow): Promise<LiveMark> {
    const key = process.env.JUPITER_API_KEY;
    if (!key)
        throw Error("Missing Jupiter valuation credential");
    window?.check();
    const replayStart = readStart();
    const r = await fetch("https://api.jup.ag/price/v3?" +
        new URLSearchParams({ ids: requested.join(",") }), {
        headers: { "x-api-key": key },
        redirect: "error",
        signal: window?.signal ?? AbortSignal.timeout(5000),
    });
    const query = "ids=" + requested.join(",");
    if (!r.ok) {
        recordRead(replayStart, "owner-jupiter", "/price/v3", query, r.status, "");
        throw Error("Jupiter marks HTTP " + r.status);
    }
    const raw = await r.text();
    recordRead(replayStart, "owner-jupiter", "/price/v3", query, r.status, raw);
    let values: ReturnType<typeof parseOwnerPrices>;
    try {
        values = parseOwnerPrices(raw, slot, requested);
    }
    catch (original) {
        const bounds = parsePriceBounds(raw, [...requested], slot);
        const missing = requested.filter(m => !bounds.has(m));
        if (!missing.length)
            throw original;
        const base = parseOwnerPrices(raw, slot, requested.filter(m => bounds.has(m)));
        await completeQuoteBounds(bounds, missing, slot, async (url) => {
            const start = readStart();
            const res = await fetch(url, { headers: { "x-api-key": key }, redirect: "error", signal: window?.signal ?? AbortSignal.timeout(5000) });
            if (start !== undefined) {
                if (!res.ok)
                    recordRead(start, "owner-jupiter", url.pathname, url.search, res.status, "");
                else
                    res.json = async () => { const value = await res.text(); recordRead(start, "owner-jupiter", url.pathname, url.search, res.status, value); return JSON.parse(value); };
            }
            return res;
        });
        for (const mint of missing) {
            const value = bounds.get(mint);
            if (!value)
                throw original;
            const key = mint === sol ? "SOL" : mint;
            base.prices[key] = value.lower;
            base.upperPrices[key] = value.upper;
            base.slot = Math.min(base.slot, value.slot);
        }
        return { ...await dateMarks(rpc, base, window), source: "Jupiter Price V3 and two-sided Jupiter quotes, " + (missing.includes(usdc) ? "SOL" : "USDC") + "/USD bounded" };
    }
    return dateMarks(rpc, values, window);
}
function parseOwnerPrices(raw: string, slot: number, requested: readonly string[]) {
    const j = JSON.parse(raw.replace(/"usdPrice":\s*(\d+(?:\.\d+)?)(?=\s*[,}])/g, '"usdPrice":"$1"'));
    const prices: Record<string, string> = {}, upperPrices: Record<string, string> = {}, slots: number[] = [];
    for (const mint of requested) {
        const v = j[mint];
        if (!uint(v?.blockId) ||
            Math.abs(v.blockId - slot) > 48 ||
            typeof v.usdPrice !== "string" ||
            !/^\d{1,9}(\.\d{1,20})?$/.test(v.usdPrice))
            throw Error("Stale or invalid Jupiter valuation for " + mint + " - " + (!v ? "mint absent" :
                !uint(v.blockId) ? "invalid provider slot" : Math.abs(v.blockId - slot) > 48 ?
                    "provider slot " + v.blockId + ", candidate " + slot + ", lag " + (slot - v.blockId) + ", allowed 48" : "invalid USD price"));
        const [whole, frac = ""] = v.usdPrice.split(".");
        const weight = BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, "0").slice(0, 6));
        if (weight === 0n)
            throw Error("Unpriced asset");
        const k = mint === sol ? "SOL" : mint;
        prices[k] = String((weight * 9950n) / 10000n);
        upperPrices[k] = String(((weight + 1n) * 10050n + 9999n) / 10000n);
        slots.push(v.blockId);
    }
    return { prices, upperPrices, slot: Math.min(...slots) };
}
async function dateMarks(rpc: LiveRpc, values: ReturnType<typeof parseOwnerPrices>, window?: FinancialReadWindow): Promise<LiveMark> {
    window?.check();
    const at = await rpc.read("getBlockTime", [values.slot], window);
    if (!uint(at) || Date.now() - at * 1000 > 60000 || at * 1000 > Date.now())
        throw Error("Valuation bank time outside policy");
    return {
        ...values,
        atMs: at * 1000,
        source: "Jupiter Price V3, blockId/Clock, 50bps bounds",
    };
}
export class OpeningPriceSample {
    #sample?: {
        raw: string;
        generation: string;
        started: number;
        mints: readonly string[];
    };
    #sequence = 0;
    async observe(budget: PaperBudget, mints: readonly string[], generation: string) {
        const requested = [...mints];
        const seq = ++this.#sequence, started = performance.now();
        this.#sample = undefined;
        const raw = await PaperBudget.requestPriceText(budget, requested);
        if (this.#sequence === seq && /^[a-f0-9]{32}$/.test(generation) && raw.length <= 64 * 1024)
            this.#sample = { raw, generation, started, mints: requested };
        return raw;
    }
    async initial(rpc: LiveRpc, slot: number, requested: readonly string[], generation: string, window?: FinancialReadWindow) {
        const sample = this.#sample;
        if (sample && sample.generation === generation && requested.every(m => sample.mints.includes(m)) &&
            performance.now() - sample.started <= 1500) {
            this.#sample = undefined;
            let values: ReturnType<typeof parseOwnerPrices> | undefined;
            try {
                values = parseOwnerPrices(sample.raw, slot, requested);
            }
            catch { }
            if (values) {
                const dated = await dateMarks(rpc, values, window);
                if (performance.now() - sample.started <= 1500)
                    return dated;
            }
        }
        return getMarks(rpc, slot, requested, window);
    }
}
export function ownedAddresses(owner: string, reserve: string, requested: readonly string[] = liveMints) {
    const p = new PublicKey(owner), r = new PublicKey(reserve);
    return [
        owner,
        reserve,
        ...requested.map((m) => String(getAssociatedTokenAddressSync(new PublicKey(m), p))),
        String(getAssociatedTokenAddressSync(new PublicKey(usdc), r)),
    ];
}
export function readPortfolio(rows: any[], owner: string, reserve: string, allowAbsentAtas = false, requested: readonly string[] = liveMints) {
    if (new Set(requested).size !== requested.length || !requested.includes(usdc) ||
        rows?.length !== requested.length + 3)
        throw Error("Incomplete owned accounts");
    let native = 0n;
    for (let i = 0; i < 2; i++) {
        const a = rows[i];
        if (a === null && i === 1)
            continue;
        if (!a ||
            a.owner !== String(PublicKey.default) ||
            a.executable ||
            !uint(a.lamports) ||
            a.data?.[0] !== "")
            throw Error("Invalid native wallet");
        native += BigInt(a.lamports);
    }
    const amounts = rows.slice(2).map((a, i) => {
        if (allowAbsentAtas && a === null)
            return 0n;
        if (!a ||
            a.owner !== String(marketTokenProgram(requested[i] ?? usdc)) ||
            a.executable ||
            !uint(a.lamports) ||
            a.data?.[1] !== "base64")
            throw Error("Invalid owned SPL account");
        const data = Buffer.from(a.data[0], "base64");
        verifyMarketTokenAccount(requested[i] ?? usdc, a.owner, data);
        const t = AccountLayout.decode(data);
        if (String(t.owner) !== (i === requested.length ? reserve : owner) ||
            String(t.mint) !== (requested[i] ?? usdc) ||
            t.state !== 1 ||
            t.delegateOption ||
            t.closeAuthorityOption ||
            (requested[i] === sol) !== Boolean(t.isNativeOption))
            throw Error("Unexpected owned account role");
        if (requested[i] === sol && t.isNative + t.amount !== BigInt(a.lamports))
            throw Error("Invalid WSOL backing");
        native += BigInt(a.lamports) - (requested[i] === sol ? t.amount : 0n);
        return t.amount;
    });
    const inventory: Record<string, bigint> = Object.fromEntries(requested.map((mint, i) => [mint, amounts[i]]));
    return {
        native: native + (inventory[sol] ?? 0n),
        payer: BigInt(rows[0].lamports),
        reserveNative: BigInt(rows[1]?.lamports ?? 0),
        wsol: inventory[sol] ?? 0n,
        usdc: inventory[usdc],
        eurc: inventory[eurc] ?? 0n,
        reserveUsdc: amounts[requested.length],
        inventory,
        tradeAccountLamports: rows
            .slice(2)
            .map((a) => BigInt(a?.lamports ?? 0)) as bigint[],
    };
}
export function equitySnapshot(p: ReturnType<typeof readPortfolio>, marks: SettlementEvent["marks"], minimumFreeLamports: string, minimumEquityMicroUsd: string): EquitySnapshot {
    return {
        asOfMs: Date.now(),
        scope: "operator payer and reserve system balances, strategy ATAs and reserve USDC ATA",
        payerLamports: String(p.payer),
        holdings: [
            { mint: "SOL", units: String(p.native), decimals: 9 },
            { mint: usdc, units: String(p.usdc + p.reserveUsdc), decimals: 6 },
            ...Object.entries(p.inventory).filter(([mint]) => mint !== sol && mint !== usdc)
                .map(([mint, units]) => ({ mint, units: String(units), decimals: referenceDecimals(mint) })),
        ],
        operatorReportedMicroUsd: "0",
        marks,
        minimumFreeLamports,
        minimumEquityMicroUsd,
    };
}
function upperInventoryMicroUsd(inventory: {
    wsol: bigint;
    usdc: bigint;
    eurc: bigint;
}, marks: {
    solUpperMicroUsd: bigint;
    usdcUpperMicroUsd: bigint;
    eurcUpperMicroUsd: bigint;
}) {
    return (inventory.wsol * marks.solUpperMicroUsd + 999999999n) / 1000000000n +
        (inventory.usdc * marks.usdcUpperMicroUsd + inventory.eurc * marks.eurcUpperMicroUsd + 999999n) / 1000000n;
}
export function cleanupInventoryRisk(inventory: Parameters<typeof upperInventoryMicroUsd>[0], marks: Parameters<typeof upperInventoryMicroUsd>[1], protectedReserveMicroUsd: bigint) {
    const marked = upperInventoryMicroUsd(inventory, marks);
    return marked > protectedReserveMicroUsd ? marked - protectedReserveMicroUsd : 0n;
}
export function withinNativeDebit(start: bigint, end: bigint, allowance: bigint) {
    const debit = start - end;
    return debit >= 0n && debit <= allowance;
}
export function verifySimulatedBranch(row: any, branch: BranchAuthorization) {
    const data = row?.data?.[1] === "base64" && typeof row.data[0] === "string"
        ? Buffer.from(row.data[0], "base64") : Buffer.alloc(0);
    if (row?.owner !== "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi" ||
        row.executable !== false || !uint(row.lamports) || BigInt(row.lamports) !== branch.rentLamports ||
        data.length !== branchAccountBytes || data.subarray(0, 8).toString("hex") !== "0e3f643219081d05" ||
        data.readUInt16LE(8) !== (branch.marketId ?? 3) || data.readUInt32LE(10) !== branch.branchId)
        throw Error("Simulated branch owner, identity, layout or funding mismatch");
}
export function liquidationExposure(residual: {
    wsol: bigint;
    usdc: bigint;
    eurc: bigint;
}, marks: {
    solUpperMicroUsd: bigint;
    usdcUpperMicroUsd: bigint;
    eurcUpperMicroUsd: bigint;
}, nativeLamports: bigint) {
    if (nativeLamports < 0n ||
        Object.values(residual).some((n) => n < 0n) ||
        Object.values(marks).some((n) => n <= 0n))
        throw Error("Invalid stress input");
    const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
    const costMicroUsd = ceil(nativeLamports * marks.solUpperMicroUsd, 1000000000n);
    const inventory = upperInventoryMicroUsd(residual, marks);
    const downsideMicroUsd = costMicroUsd + ceil(inventory * 5n, 100n);
    return {
        costMicroUsd,
        downsideMicroUsd,
        reservedCostMicroUsd: ceil(costMicroUsd * 101n, 100n),
        reservedDownsideMicroUsd: ceil(downsideMicroUsd * 101n, 100n),
    };
}
