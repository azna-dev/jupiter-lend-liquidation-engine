import { releaseDigest } from "./release-digests.ts";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { referenceMarkets } from "./market-registry.ts";
import { marketTokens } from "./market-composite.ts";
import { maxBranchRentLamports } from "./eurc-branch.ts";
const digest = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export function marketQualification(fixture: string, root = "reports/execution/reference-markets") {
    const principals: Record<number, readonly string[]> = {}, seals = [];
    for (const m of referenceMarkets.filter(m => m.id !== 3)) {
        const dual = m.id === 1 && fixture === releaseDigest("extendedFixture");
        const hashes = new Set<string>(), sizes: string[] = [];
        for (const name of dual ? ["1.json", "1-155.json"] : [m.id + ".json"]) {
            const file = root + "/" + name;
            if (!existsSync(file))
                return null;
            const bytes = readFileSync(file), d = JSON.parse(bytes.toString());
            const bank = "fixtures/reference-markets/" + m.id + "/bank.json.gz";
            if (!existsSync(bank) || digest(readFileSync(bank)) !== d.bankSha256)
                return null;
            if (d.market !== m.name || d.marketId !== m.id || d.liveSubmitted !== false || d.deploymentSeal !== fixture ||
                !/^[a-f0-9]{64}$/.test(d.bankSha256) || d.provenance !== "synthetic price scenario, fixed historical DEX state" ||
                !Array.isArray(d.cycles) || d.cycles.length !== 3 || d.scenario?.classification !== "inside-liquidation-band")
                return null;
            const amount = d.cycles[0]?.principal;
            if (typeof amount !== "string" || !/^[1-9]\d{0,18}$/.test(amount))
                return null;
            let reserve = "0", native = d.cycles[0].nativeBefore;
            for (const c of d.cycles) {
                if (c.status !== "cashCycleSimulationSettled" || c.market !== m.name || c.slot !== d.slot || c.principal !== amount ||
                    c.reserveBefore !== reserve || c.nativeBefore !== native || BigInt(c.reserveUsdcBaseUnits) <= 0n ||
                    BigInt(c.reserveAfter) - BigInt(reserve) !== BigInt(c.finalReserveUsdcBaseUnits) ||
                    BigInt(c.finalReserveUsdcBaseUnits) < BigInt(c.reserveUsdcBaseUnits) ||
                    BigInt(c.branchExpenseLamports) < 0n || BigInt(c.branchExpenseLamports) > maxBranchRentLamports ||
                    BigInt(c.transactionFeeLamports) <= 0n || BigInt(c.cleanupFeeLamports) <= 0n ||
                    BigInt(native) - BigInt(c.nativeAfter) !== BigInt(c.transactionFeeLamports) + BigInt(c.cleanupFeeLamports) + BigInt(c.branchExpenseLamports) ||
                    marketTokens(m).some(k => c.traderResiduals?.[String(k)] !== "0"))
                    return null;
                for (const h of [c.wireHash, c.cleanupHash]) {
                    if (!/^[a-f0-9]{64}$/.test(h) || hashes.has(h))
                        return null;
                    hashes.add(h);
                }
                reserve = c.reserveAfter;
                native = c.nativeAfter;
            }
            if (dual && amount !== (sizes.length === 0 ? "100000000" : "155000000"))
                return null;
            seals.push(digest(bytes));
            sizes.push(amount);
        }
        principals[m.id] = Object.freeze(sizes);
    }
    return { principals, evidence: digest(JSON.stringify(seals)) };
}
