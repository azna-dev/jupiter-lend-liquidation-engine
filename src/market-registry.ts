import { readFileSync } from "node:fs";
import { mints } from "./eurc-pool-wire.ts";
import { repaymentPath } from "./market-repayment.ts";
export type ReferenceMarket = {
    id: number;
    name: string;
    col: string;
    debt: string;
    oracle: string;
    sources: {
        address: string;
        type: string;
        invert: boolean;
    }[];
};
export const referenceMarkets: readonly ReferenceMarket[] = Object.freeze(JSON.parse(readFileSync(new URL("../config/shadow-markets.json", import.meta.url), "utf8")));
export type MonitoredMarket = ReferenceMarket & {
    vaultConfig: string;
    vaultState: string;
    debtDecimals: number;
    collateralDecimals: number;
    fixedAccounts: string[];
    repaymentWatchAccounts: string[];
    flashAccounts: string[];
    vaultMetadata: string;
    lookupTable: string;
    tokenPrograms: string[];
};
const coverage = JSON.parse(readFileSync(new URL("../config/primary-market-coverage.json", import.meta.url), "utf8"));
export const monitoredMarkets: readonly MonitoredMarket[] = Object.freeze(coverage.markets.map((m: MonitoredMarket) => ({
    ...m, repaymentWatchAccounts: [...new Set<string>([...m.repaymentWatchAccounts, ...(coverage.routeAccountSeeds?.[m.id]?.accounts ?? [])])],
})));
const monitoringById = new Map(monitoredMarkets.map(m => [m.id, m]));
if (coverage.schema !== 1 || monitoringById.size !== monitoredMarkets.length ||
    !referenceMarkets.every(m => {
        const watched = monitoringById.get(m.id);
        return watched && watched.col === m.col && watched.debt === m.debt && watched.oracle === m.oracle &&
            JSON.stringify(watched.sources) === JSON.stringify(m.sources);
    }))
    throw Error("Monitoring and execution market identities disagree");
export function monitoredMarket(id: number) {
    const market = monitoringById.get(id);
    if (!market)
        throw Error("Unknown monitored market");
    return market;
}
export function monitoredDecimals(mint: string) {
    for (const market of monitoredMarkets) {
        if (mint === market.col)
            return market.collateralDecimals;
        if (mint === market.debt)
            return market.debtDecimals;
    }
    throw Error("Unknown monitored mint");
}
export function referenceMarket(id: number) {
    const market = referenceMarkets.find(m => m.id === id);
    if (!market)
        throw Error("Unknown reference market");
    return market;
}
export const referenceMints = Object.freeze([...new Set([...mints, ...referenceMarkets.flatMap(m => [m.col, m.debt])])]);
export type MarketScope = "reference-markets";
export function scopeMints(scope?: MarketScope): readonly string[] {
    if (scope === undefined)
        return mints;
    if (scope !== "reference-markets")
        throw Error("Unknown market scope");
    return referenceMints;
}
export function referenceDecimals(mint: string) {
    for (const m of referenceMarkets) {
        for (const leg of repaymentPath(m.col, m.debt)) {
            if (leg.mintA === mint)
                return leg.decimalsA;
            if (leg.mintB === mint)
                return leg.decimalsB;
        }
    }
    throw Error("Unknown reference mint");
}
