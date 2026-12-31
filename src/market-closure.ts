import { fixedPoolKeys, type Account } from "./eurc-pool-wire.ts";
import { fixturePublicActor } from "./fixture-borrower-plan.ts";
import { repaymentPath } from "./market-repayment.ts";
import { borrowPda } from "@jup-ag/lend";
import { decodeVaultAccount } from "./vault-account-decoder.ts";
import { validationVaultAddress } from "./vault-validation-address.ts";
const vaultProgram = String(borrowPda.getVaultsProgramId("main"));
export function nextDebtTicks(id: number, top: number) {
    if (!Number.isInteger(top) || top < -16383 || top > 16383)
        return [];
    const depth = id === 1 || id === 13 ? 2 : [3, 14, 21].includes(id) ? 1 : 0;
    return Array.from({ length: Math.min(depth, top + 16383) }, (_, i) => String(validationVaultAddress("tick", id, top - 1 - i)));
}
export function vaultNeighborhood(id: number, rows: Readonly<Record<string, Account | null>>, includeBitmap = true) {
    const decode = (name: "vaultState" | "tickHasDebtArray", key: string) => {
        const row = rows[key];
        if (!row || row.executable || row.owner !== vaultProgram)
            return;
        const value = decodeVaultAccount(name, Buffer.from(row.data[0], "base64"));
        if (value.vaultId === id)
            return value;
    };
    try {
        const vault = decode("vaultState", String(validationVaultAddress("state", id)));
        if (!vault)
            return [];
        const top = Number(vault.topmostTick);
        if (!Number.isInteger(top) || top < -16383 || top > 16383)
            return [];
        const keys = new Set([String(validationVaultAddress("tick", id, top)),
            String(validationVaultAddress("branch", id, vault.currentBranchId)),
            String(validationVaultAddress("branch", id, vault.totalBranchId + 1))]);
        if (!includeBitmap)
            return [...keys];
        for (const key of nextDebtTicks(id, top))
            keys.add(key);
        let last = -1, bitmap;
        for (let tick = top; tick >= Math.max(-16383, top - 160) && keys.size < 9; tick--) {
            const index = (tick + 16383) >> 11, bit = (tick + 16383) & 2047;
            if (index !== last) {
                bitmap = decode("tickHasDebtArray", String(validationVaultAddress("bitmap", id, index)));
                last = index;
            }
            if (bitmap?.index === index && (bitmap.tickHasDebt[bit >> 8].childrenBits[(bit >> 3) & 31] & (1 << (bit & 7))))
                keys.add(String(validationVaultAddress("tick", id, tick)));
        }
        return [...keys];
    }
    catch {
        return [];
    }
}
export class SimulationReads {
    private readonly byMarket = new Map<number, {
        generation: string;
        slot: number;
        keys: string[];
    }>();
    remember(id: number, generation: string, slot: number, keys: readonly string[]) {
        const prior = this.names(id, generation, slot);
        if (!keys.length)
            return;
        this.byMarket.set(id, { generation, slot, keys: [...new Set([...keys, ...prior])].slice(0, 16) });
    }
    names(id: number, generation: string, slot: number) {
        const entry = this.byMarket.get(id);
        return entry && entry.generation === generation && slot >= entry.slot && slot - entry.slot <= 32
            ? entry.keys.slice() : [];
    }
}
export function relatedVaultKeys(id: number, rows: Readonly<Record<string, Account | null>>, missing: readonly string[]) {
    const keys = vaultNeighborhood(id, rows);
    return missing.some(k => keys.includes(k)) ? keys : [];
}
type Market = {
    id: number;
    col: string;
    debt: string;
};
const simulationOwner = fixturePublicActor.payer;
export function healthPoolKeys(markets: readonly Market[], health: readonly string[], cap = 100) {
    const required = new Set(health);
    const planned = new Set(required);
    for (const market of markets) {
        if (market.id === 3)
            continue;
        for (const leg of repaymentPath(market.col, market.debt))
            planned.add(leg.pool);
    }
    return [...(planned.size <= cap ? planned : required)];
}
export function causalCandidateKeys(market: Market, required: readonly string[], rows: Readonly<Record<string, Account | null>>, immutable: ReadonlySet<string>, cap = 100, owner = simulationOwner) {
    const base = new Set(required);
    if (market.id === 3)
        return [...base];
    const planned = new Set(base);
    for (const leg of repaymentPath(market.col, market.debt)) {
        const pool = rows[leg.pool];
        if (!pool)
            return [...base];
        try {
            for (const key of fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, pool, owner)) {
                if (!immutable.has(key))
                    planned.add(key);
            }
        }
        catch {
            return [...base];
        }
    }
    return [...(planned.size <= cap ? planned : base)];
}
export function nativeCandidateKeys(market: Market, required: readonly string[], rows: Readonly<Record<string, Account | null>>, immutable: ReadonlySet<string>, owner = simulationOwner) {
    const selected = new Set(required);
    for (const key of vaultNeighborhood(market.id, rows, false))
        if (!immutable.has(key))
            selected.add(key);
    for (const leg of repaymentPath(market.col, market.debt)) {
        const pool = rows[leg.pool];
        if (!pool)
            continue;
        try {
            const keys = fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, pool, owner);
            for (const index of [4, 5, 6, 8, 10, 11, 12, 13, 14])
                if (!immutable.has(keys[index]))
                    selected.add(keys[index]);
        }
        catch { }
    }
    return [...selected];
}
export function previewCandidateRows<T extends Account>(market: Market, required: readonly string[], profile: readonly string[], health: Readonly<Record<string, T | null>>, immutable: ReadonlySet<string>, preview: (keys: readonly string[]) => Record<string, T | null> | undefined, owner = simulationOwner) {
    const seed = preview([...new Set([...required, ...profile])]);
    if (!seed)
        return;
    const keys = nativeCandidateKeys(market, required, { ...seed, ...health }, immutable, owner);
    const selected = [...new Set([...keys, ...profile])];
    const expanded = preview(selected);
    if (!expanded)
        return;
    const rows = { ...expanded, ...health };
    return Object.fromEntries(selected.filter(key => Object.hasOwn(rows, key)).map(key => [key, rows[key]]));
}
