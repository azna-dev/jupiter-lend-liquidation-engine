import type { PriceBatch } from "./prepared-marks.ts";
const cash = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const sol = "So11111111111111111111111111111111111111112";
const units = new Map([
    [cash, 1000000n],
    ["HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", 1000000n],
    [sol, 1000000000n],
    ["2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", 1000000n],
    ["jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", 1000000000n],
]);
type Read = (url: URL) => Promise<Response>;
async function quote(read: Read, input: string, output: string, amount: bigint, slot: number) {
    const url = new URL("https://api.jup.ag/swap/v1/quote");
    url.search = new URLSearchParams({ inputMint: input, outputMint: output, amount: String(amount),
        swapMode: "ExactIn", slippageBps: "10" }).toString();
    const res = await read(url);
    const pair = input + "/" + output;
    if (!res.ok)
        throw Error("Jupiter quote HTTP " + res.status + " for " + pair);
    const q = await res.json();
    if (!Number.isSafeInteger(q.contextSlot) || q.contextSlot <= 0)
        throw Error("Missing quote context slot for " + pair);
    if (Math.abs(q.contextSlot - slot) > 48)
        throw Error("Quote outside 48 slots for " + pair +
            " quote=" + q.contextSlot + " candidate=" + slot + " lag=" + (slot - q.contextSlot));
    if (q.inputMint !== input || q.outputMint !== output || q.inAmount !== String(amount) ||
        q.swapMode !== "ExactIn" || q.slippageBps !== 10 || !Array.isArray(q.routePlan) || !q.routePlan.length ||
        typeof q.otherAmountThreshold !== "string" || typeof q.outAmount !== "string" ||
        !/^[1-9]\d{0,19}$/.test(q.otherAmountThreshold) || !/^[1-9]\d{0,19}$/.test(q.outAmount) ||
        BigInt(q.otherAmountThreshold) > BigInt(q.outAmount))
        throw Error("Invalid Jupiter valuation quote for " + input + "/" + output);
    return { minimum: BigInt(q.otherAmountThreshold), slot: q.contextSlot as number };
}
export async function completeQuoteBounds(bounds: PriceBatch["bounds"], tokens: readonly string[], slot: number, read: Read) {
    const base = bounds.has(cash) ? cash : sol;
    const scale = units.get(base)!;
    const anchor = bounds.get(base);
    if (anchor?.latestSlot !== undefined)
        return;
    if (!anchor || !Number.isSafeInteger(anchor.slot) || Math.abs(anchor.slot - slot) > 48 ||
        Math.abs((anchor.latestSlot ?? anchor.slot) - slot) > 48)
        return;
    const missing = [...new Set(tokens)].filter(m => units.has(m) && !bounds.has(m));
    const replacements = await Promise.all(missing.map(async (mint) => {
        const unit = units.get(mint)!;
        const [bid, ask] = await Promise.all([quote(read, mint, base, unit, slot), quote(read, base, mint, scale, slot)]);
        const lower = bid.minimum * BigInt(anchor.lower) / scale;
        const upper = (unit * BigInt(anchor.upper) + ask.minimum - 1n) / ask.minimum;
        if (lower <= 0n || upper < lower || upper * 100n > lower * 103n)
            throw Error("Unusable two-sided Jupiter quote for " + mint);
        return { mint, value: { lower: String(lower), upper: String(upper), slot: Math.min(anchor.slot, bid.slot, ask.slot),
                latestSlot: Math.max(anchor.slot, bid.slot, ask.slot) } };
    }));
    for (const { mint, value } of replacements)
        bounds.set(mint, value);
}
