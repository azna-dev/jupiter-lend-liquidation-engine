import { readFileSync } from "node:fs";
export type Product = "helius" | "sender" | "jupiter" | "triton";
type Entry = {
    quotaScope: string;
    spacingMs: number;
    monthlyUnits: number;
    methodUnits: Record<string, number>;
    verifiedAt: string;
    expiresAt: string;
    verificationRef: string;
};
let loaded: {
    path: string;
    entries: Record<Product, Entry>;
} | undefined;
export function capacity(product: Product, method: string, fallbackSpacing: number, now = Date.now()) {
    const path = process.env.JUPITER_PROVIDER_CAPACITY_FILE;
    if (!path)
        return { bucket: product === "sender" ? "helius" : product, spacing: fallbackSpacing };
    if (loaded?.path !== path) {
        const file = JSON.parse(readFileSync(path, "utf8"));
        if (file.schema !== 1 || !file.products)
            throw Error("Invalid provider capacity file");
        loaded = { path, entries: file.products };
    }
    const e = loaded.entries[product], units = e?.methodUnits?.[method] ?? e?.methodUnits?.["*"];
    if (!e || !/^[a-z0-9_-]{1,64}$/.test(e.quotaScope) || !e.verificationRef ||
        !(Date.parse(e.verifiedAt) <= now && now < Date.parse(e.expiresAt)) ||
        !Number.isSafeInteger(e.spacingMs) || e.spacingMs < 1 || e.spacingMs > 60000 ||
        !Number.isSafeInteger(e.monthlyUnits) || e.monthlyUnits < 0 ||
        !Number.isSafeInteger(units) || units < 0)
        throw Error("Unverified or expired provider capacity");
    return { bucket: e.quotaScope, spacing: e.spacingMs, billing: { units, limit: e.monthlyUnits } };
}
