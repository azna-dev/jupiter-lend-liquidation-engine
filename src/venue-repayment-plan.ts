import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Capture } from "./eurc-pool-wire.ts";
import { boundedVenueSwap, requireAmount, venueTemplate, type VenuePool, type RepaymentTemplate } from "./repayment-venues.ts";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export type SwapFill = {
    template: RepaymentTemplate;
    out: bigint;
    maxIn: bigint;
};
export type SwapEffects = {
    slot: number;
    delta: ReadonlyMap<string, bigint>;
    nativeCost: bigint;
    units: number;
    fees: {
        mint: string;
        amount: bigint;
        pool: string;
    }[];
};
export type VenueEvaluator = {
    bank: Capture;
    signer: PublicKey;
    pools: readonly VenuePool[];
    evaluate: (fills: readonly SwapFill[], inventory: ReadonlyMap<string, bigint>) => SwapEffects;
    quoteCaps: ReadonlyMap<string, bigint>;
    nativeToCollateral: (lamports: bigint) => bigint;
};
export type VenueRepayment = {
    swaps: {
        instruction: TransactionInstruction;
        quote: {
            tokenOut: bigint;
            tokenMaxIn: bigint;
        };
    }[];
    maximumCollateralIn: bigint;
    protectedUsdc: bigint;
    actualCollateralIn: bigint;
    expectedTotalCost: bigint;
    maximumTotalCost: bigint;
    fills: SwapFill[];
    effects: SwapEffects;
};
export type VenueComparison = {
    routes: VenueRepayment[];
    rejections: {
        path: string[];
        reason: string;
    }[];
};
function balance(e: SwapEffects, mint: string) { return e.delta.get(mint) ?? 0n; }
function checkEffects(ctx: VenueEvaluator, effects: SwapEffects) {
    if (effects.slot !== ctx.bank.slot || effects.nativeCost < 0n || !Number.isSafeInteger(effects.units) || effects.units <= 0)
        throw Error("Incomplete or stale swap simulation");
}
export function compareVenueRepayments(ctx: VenueEvaluator, collateral: string, debt: string, debtNeeded: bigint, protectedUsdc: bigint, minimumSeized: bigint, slippageBps: number): VenueComparison {
    [debtNeeded, protectedUsdc, minimumSeized].forEach(requireAmount);
    if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > 30 || collateral === debt || collateral === USDC)
        throw Error("Invalid collateral or swap terms");
    const routes: VenueRepayment[] = [], rejections: VenueComparison["rejections"] = [];
    const templates = new Map<string, RepaymentTemplate>();
    const quoteCache = new Map<string, SwapFill>();
    function quote(p: VenuePool, from: string, out: bigint, cap: bigint) {
        const key = p.address + "/" + from;
        let template = templates.get(key);
        if (!template) {
            template = venueTemplate(ctx.bank, p, ctx.signer, from);
            templates.set(key, template);
        }
        const cacheKey = [key, out, cap].join("/");
        const cached = quoteCache.get(cacheKey);
        if (cached)
            return cached;
        requireAmount(cap);
        requireAmount(out);
        const effects = ctx.evaluate([{ template, out, maxIn: cap }], new Map([[from, cap]]));
        checkEffects(ctx, effects);
        const spent = -balance(effects, from);
        if (spent <= 0n || spent > cap || balance(effects, template.destinationMint) < out ||
            [...effects.delta].some(([mint, delta]) => mint !== from && delta < 0n))
            throw Error("Incomplete venue fill");
        const slipped = (spent * (10000n + BigInt(slippageBps)) + 9999n) / 10000n;
        const maxIn = slipped < cap ? slipped : cap;
        const fill = { template, out, maxIn };
        quoteCache.set(cacheKey, fill);
        return fill;
    }
    for (const first of ctx.pools) {
        const mid = first.mintA === collateral ? first.mintB : first.mintB === collateral ? first.mintA : undefined;
        if (!mid)
            continue;
        const candidates: {
            second?: VenuePool;
            end: string;
        }[] = [];
        if (debt === USDC && mid === USDC)
            candidates.push({ end: mid });
        for (const second of ctx.pools) {
            if (second.address === first.address)
                continue;
            const end = second.mintA === mid ? second.mintB : second.mintB === mid ? second.mintA : undefined;
            if (end && end !== collateral && (debt === USDC ? end === USDC :
                mid === USDC && end === debt || mid === debt && end === USDC))
                candidates.push({ second, end });
        }
        for (const { second, end } of candidates) {
            try {
                const endAmount = debt === USDC ? debtNeeded + protectedUsdc : end === USDC ? protectedUsdc : debtNeeded;
                const last = second ? quote(second, mid, endAmount, ctx.quoteCaps.get(mid) ?? 0n) : undefined;
                const retained = debt === USDC ? 0n : mid === USDC ? protectedUsdc : debtNeeded;
                const lead = quote(first, collateral, last ? last.maxIn + retained : endAmount, minimumSeized);
                const fills = last ? [lead, last] : [lead];
                const effects = ctx.evaluate(fills, new Map([[collateral, minimumSeized]]));
                checkEffects(ctx, effects);
                const actual = -balance(effects, collateral);
                if (actual <= 0n || actual > lead.maxIn || lead.maxIn > minimumSeized ||
                    balance(effects, debt) < (debt === USDC ? debtNeeded + protectedUsdc : debtNeeded) ||
                    balance(effects, USDC) < protectedUsdc || [...effects.delta].some(([m, d]) => m !== collateral && d < 0n))
                    throw Error("Atomic route fails repayment or protected cash floor");
                const cost = ctx.nativeToCollateral(effects.nativeCost);
                if (cost < 0n || effects.nativeCost > 0n && cost === 0n)
                    throw Error("Missing native cost valuation");
                const swaps = fills.map(f => ({ instruction: boundedVenueSwap(f.template, f.out, f.maxIn), quote: { tokenOut: f.out, tokenMaxIn: f.maxIn } }));
                routes.push({ swaps, fills, protectedUsdc, maximumCollateralIn: lead.maxIn, actualCollateralIn: actual,
                    expectedTotalCost: actual + cost, maximumTotalCost: lead.maxIn + cost, effects });
            }
            catch (error) {
                rejections.push({ path: second ? [first.address, second.address] : [first.address], reason: String(error instanceof Error ? error.message : error) });
            }
        }
    }
    routes.sort((a, b) => a.expectedTotalCost < b.expectedTotalCost ? -1 : a.expectedTotalCost > b.expectedTotalCost ? 1 :
        a.maximumTotalCost < b.maximumTotalCost ? -1 : a.maximumTotalCost > b.maximumTotalCost ? 1 :
            a.effects.units - b.effects.units || a.fills.map(f => f.template.pool.address).join().localeCompare(b.fills.map(f => f.template.pool.address).join()));
    return { routes, rejections };
}
