import type { CompositePolicy } from "./composite-policy.ts";
import type { LiveMark, readPortfolio } from "./live-valuation.ts";
import { referenceDecimals, referenceMarket, referenceMints } from "./market-registry.ts";
type Portfolio = ReturnType<typeof readPortfolio>;
export function actorFunds(portfolio: Portfolio, mints: readonly string[], minimumFreeLamports: string) {
    return { payerLamports: String(portfolio.payer), reserveLamports: String(portfolio.reserveNative),
        reserveUsdc: String(portfolio.reserveUsdc), minimumFreeLamports,
        atas: Object.fromEntries(mints.map((mint, i) => [mint, { units: String(portfolio.inventory[mint]), rentLamports: String(portfolio.tradeAccountLamports[i]) }])),
        reserveAtaLamports: String(portfolio.tradeAccountLamports[mints.length]) };
}
export type ActorFunds = ReturnType<typeof actorFunds>;
type Terms = {
    principal: string;
    debtUsed: string;
    minimumSeized: string;
    collateralPerDebt: string;
    maximumCollateralIn: string;
    reserveUsdcFloor: string;
    flashFee: string;
    branch: {
        rentLamports: string;
    } | null;
};
type Limits = {
    spendMicroUsd: string;
    downsideMicroUsd: string;
};
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
function inventoryRoom(downside: bigint, cost: bigint) {
    const room = downside * 100n / 101n - cost;
    if (room < 0n)
        throw Error("No downside headroom for actor costs");
    return room * 100n / 5n;
}
export function maxUnspentUsdc(downside: bigint, upperMicroUsd: bigint) {
    if (upperMicroUsd <= 0n)
        throw Error("Unpriced actor residual");
    return inventoryRoom(downside, 0n) * 1000000n / upperMicroUsd;
}
export function solUsdcInventoryFloor(terms: Pick<Terms, "minimumSeized" | "maximumCollateralIn">, unused: bigint, solUpper: bigint, usdcUpper: bigint) {
    const remaining = BigInt(terms.minimumSeized) - BigInt(terms.maximumCollateralIn);
    if (remaining < 0n || unused < 0n || solUpper <= 0n || usdcUpper <= 0n)
        throw Error("Invalid SOL/USDC inventory bound");
    return ceil(remaining * solUpper, 1000000000n) + ceil(unused * usdcUpper, 1000000n);
}
export function actorEconomics(id: number, terms: Terms, approved: readonly string[], source: ActorFunds, owner: ActorFunds, policy: CompositePolicy, marks: LiveMark, limits: Limits, tip: number) {
    const market = referenceMarket(id), [sol, usdc] = referenceMints;
    if (!approved.includes(terms.principal) || source.payerLamports !== owner.payerLamports ||
        source.reserveLamports !== owner.reserveLamports || source.reserveUsdc !== owner.reserveUsdc ||
        source.reserveAtaLamports !== owner.reserveAtaLamports)
        throw Error("Actor portfolio differs from owner observation");
    for (const [mint, a] of Object.entries(owner.atas)) {
        const b = source.atas[mint];
        if (!b || b.units !== a.units || b.rentLamports !== a.rentLamports || a.units !== "0")
            throw Error("Unqualified actor ATA");
    }
    const tokens = [...new Set([market.col, market.debt, usdc])];
    if (!tokens.every(mint => owner.atas[mint]))
        throw Error("Missing qualified trading ATA");
    const principal = BigInt(terms.principal), debt = BigInt(terms.debtUsed), seized = BigInt(terms.minimumSeized);
    if (debt <= 0n || debt > principal || seized <= 0n || BigInt(terms.maximumCollateralIn) > seized ||
        BigInt(terms.collateralPerDebt) !== seized * 10n ** 15n / debt)
        throw Error("Invalid actor partial liquidation protection");
    const rent = BigInt(terms.branch?.rentLamports ?? 0), fee = BigInt(policy.nativeCostAllowanceLamports), total = fee + rent;
    if (fee !== 5000n + BigInt(policy.priorityFeeLamports) + BigInt(tip) || BigInt(source.payerLamports) - total < BigInt(owner.minimumFreeLamports) ||
        BigInt(source.payerLamports) - total < BigInt(source.minimumFreeLamports))
        throw Error("Insufficient actor fee or maintenance float");
    const cost = ceil(total * BigInt(marks.upperPrices.SOL), 1000000000n);
    const atomic = BigInt(terms.reserveUsdcFloor) * BigInt(marks.prices[usdc]) / 1000000n;
    if (atomic < cost + BigInt(policy.minNetMicroUsd + policy.sweepAllowanceMicroUsd) ||
        ceil(cost * 101n, 100n) > BigInt(limits.spendMicroUsd))
        throw Error("Actor reserve floor or spend headroom insufficient");
    const inventoryLimit = inventoryRoom(BigInt(limits.downsideMicroUsd), cost);
    const residualUnits = Object.fromEntries(tokens.map(mint => {
        const price = BigInt(marks.upperPrices[mint === sol ? "SOL" : mint]);
        if (price <= 0n)
            throw Error("Unpriced actor residual");
        return [mint, String(inventoryLimit * 10n ** BigInt(referenceDecimals(mint)) / price)];
    }));
    return { ownerFunds: owner, eligiblePrincipals: [...approved], baseFeeLamports: "5000", priorityFeeLamports: String(policy.priorityFeeLamports),
        tipLamports: String(tip), maintenanceRentLamports: String(rent), totalNativeLamports: String(total), costMicroUsd: String(cost),
        protectedReserveMicroUsd: String(atomic), debtUsed: String(debt), unusedPrincipal: String(principal - debt), flashFee: terms.flashFee,
        residualValueCapMicroUsd: String(inventoryLimit), residualUnits };
}
export function verifyActorResiduals(economics: ReturnType<typeof actorEconomics>, portfolio: Portfolio, marks: LiveMark) {
    let value = 0n;
    for (const [mint, units] of Object.entries(portfolio.inventory)) {
        if (units === 0n)
            continue;
        const max = economics.residualUnits[mint];
        if (max === undefined || units < 0n || units > BigInt(max))
            throw Error("Actor residual units exceed the issued bound");
        const price = BigInt(marks.upperPrices[mint === referenceMints[0] ? "SOL" : mint]);
        if (price <= 0n)
            throw Error("Invalid residual valuation");
        value += ceil(units * price, 10n ** BigInt(referenceDecimals(mint)));
    }
    if (value > BigInt(economics.residualValueCapMicroUsd))
        throw Error("Aggregate residual value exceeds the issued bound");
}
