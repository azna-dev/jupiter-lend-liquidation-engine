import { PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { createTransferCheckedInstruction } from "@solana/spl-token";
import { associatedTokenAddress as ata } from "./derived-address.ts";
import { repaymentPath, debtFirstPath, repaymentSteps } from "./market-repayment.ts";
import { fixedPoolKeys, boundedSwap, boundedTwoHop, mints, type Account } from "./eurc-pool-wire.ts";
import { quoteFixedSale } from "./eurc-pools.ts";
export async function marketCleanup(connection: Connection, signer: PublicKey, reserve: PublicKey, market: {
    col: string;
    debt: string;
}, inventory: ReadonlyMap<string, bigint>, slot: number, minimumSales?: ReadonlyMap<string, bigint>) {
    if (signer.equals(reserve))
        throw Error("Reserve must be independent");
    const usdc = mints[1], path = repaymentPath(market.col, market.debt);
    const required = new Set([market.col, market.debt, usdc]);
    if (inventory.size !== required.size || [...required].some(k => !inventory.has(k) || inventory.get(k)! < 0n))
        throw Error("Incomplete cleanup inventory");
    const debtFirst = debtFirstPath(path);
    const steps = repaymentSteps(path);
    const remaining = new Map(inventory);
    let intermediateCashFloor = 0n;
    const ixs: TransactionInstruction[] = [];
    let sweep = inventory.get(usdc)!;
    const row = (a: NonNullable<Awaited<ReturnType<Connection["getAccountInfo"]>>>): Account => ({
        data: [a.data.toString("base64"), "base64"], owner: String(a.owner), executable: a.executable, lamports: a.lamports
    });
    for (const [index, step] of steps.entries()) {
        const leg = index === 0 || debtFirst ? step.leg : { ...step.leg, aToB: !step.leg.aToB };
        const first = step.via ?? leg;
        const source = first.aToB ? first.mintA : first.mintB;
        const output = leg.aToB ? leg.mintB : leg.mintA;
        const intermediate = debtFirst && index === 0;
        if (output !== (intermediate ? market.debt : usdc))
            throw Error("Invalid cleanup denomination");
        const amount = remaining.get(source)!;
        if (!amount)
            continue;
        const legs = step.via ? [first, leg] : [leg];
        const state = step.via ? await connection.getMultipleAccountsInfoAndContext(legs.map(l => new PublicKey(l.pool)), { minContextSlot: slot }) :
            await connection.getAccountInfoAndContext(new PublicKey(leg.pool), { minContextSlot: slot }).then(r => ({ ...r, value: [r.value] }));
        const keys = [...new Set(["SysvarC1ock11111111111111111111111111111111", ...legs.flatMap((l, i) => {
                    const pool = state.value[i];
                    if (!pool)
                        throw Error("Missing cleanup pool");
                    const addresses = fixedPoolKeys(l.pool, l.mintA, l.mintB, l.aToB, row(pool), signer);
                    return [4, 5, 6, 8, 10, 11, 12, 13, 14].map(k => addresses[k]);
                })])];
        const updated = await connection.getMultipleAccountsInfoAndContext(keys.map(k => new PublicKey(k)), { minContextSlot: state.context.slot });
        if (updated.context.slot < slot || updated.context.slot - slot > 32)
            throw Error("Stale cleanup price");
        const accounts = Object.fromEntries(keys.map((k, i) => [k, updated.value[i] ? row(updated.value[i]!) : null]));
        const bank = { slot: updated.context.slot, accounts };
        const bridge = step.via ? quoteFixedSale(bank, signer, first, amount, 3) : undefined;
        const { keys: verified, q } = quoteFixedSale(bank, signer, leg, bridge?.q.tokenEstOut ?? amount, 3);
        const minOut = bridge ? quoteFixedSale(bank, signer, leg, bridge.q.tokenMinOut, 3).q.tokenMinOut : q.tokenMinOut;
        const original = inventory.get(source)!;
        const originalFloor = original > 0n ? (minimumSales?.get(source) ?? 0n) : 0n;
        if (minimumSales && original > 0n && originalFloor <= 0n)
            throw Error("Missing independent cleanup valuation");
        const floor = intermediate ? 0n : originalFloor + intermediateCashFloor;
        if (q.tokenEstOut < floor)
            throw Error("Cleanup sale below independent market valuation");
        const bound = minOut > floor ? minOut : floor;
        ixs.push(bridge ? boundedTwoHop(bridge.keys, verified, first.aToB, leg.aToB, true, amount, bound) :
            boundedSwap(verified, leg.aToB, true, amount, bound));
        if (intermediate) {
            remaining.set(output, remaining.get(output)! + q.tokenEstOut);
            intermediateCashFloor = originalFloor;
        }
        else
            sweep += q.tokenEstOut;
    }
    const mint = new PublicKey(usdc);
    if (sweep > 0n)
        ixs.push(createTransferCheckedInstruction(ata(mint, signer), mint, ata(mint, reserve), signer, sweep, 6));
    return { ixs, sweep };
}
