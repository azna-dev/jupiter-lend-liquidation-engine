import { getBase58Encoder } from "@solana/kit";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { usdgMint } from "./market-token.ts";
import { twoHopDisc } from "./eurc-pool-wire.ts";
import { DLMM, MANIFEST } from "./repayment-venues.ts";
import type { buildEurcComposite } from "./eurc-composite.ts";
import type { buildMarketAtomic } from "./market-composite.ts";
type Trade = Awaited<ReturnType<typeof buildEurcComposite>>;
export function tokenMovements(groups: any[], keys: readonly string[], usdgAccounts: ReadonlySet<string> = new Set()) {
    const spans = new Map<number, {
        src: string;
        dst: string;
        amount: bigint;
    }[]>();
    for (const g of groups) {
        if (!Number.isSafeInteger(g.index) ||
            spans.has(g.index) ||
            !Array.isArray(g.instructions))
            throw Error("Invalid CPI trace group");
        const rows = [];
        for (const x of g.instructions) {
            const program = String(x.programId ?? keys[x.programIdIndex]);
            const extended = program === String(TOKEN_2022_PROGRAM_ID);
            if (program !== String(TOKEN_PROGRAM_ID) && !(extended && usdgAccounts.size))
                continue;
            const relevant = (src: string, dst: string) => extended ? (usdgAccounts.has(src) || usdgAccounts.has(dst)) :
                !(usdgAccounts.has(src) || usdgAccounts.has(dst));
            if (x.parsed) {
                if (!["transfer", "transferChecked"].includes(x.parsed.type))
                    continue;
                const a = x.parsed.info, amt = a.tokenAmount?.amount ?? a.amount;
                if (extended && (x.parsed.type !== "transferChecked" || a.mint !== usdgMint || a.tokenAmount?.decimals !== 6))
                    continue;
                if (!/^\d+$/.test(amt) ||
                    typeof a.source !== "string" ||
                    typeof a.destination !== "string")
                    throw Error("Incomplete parsed token movement");
                if (relevant(a.source, a.destination))
                    rows.push({ src: a.source, dst: a.destination, amount: BigInt(amt) });
                continue;
            }
            const d = Buffer.from(getBase58Encoder().encode(x.data));
            if (d[0] !== 3 && d[0] !== 12)
                continue;
            if (extended && (d[0] !== 12 || keys[x.accounts[1]] !== usdgMint || d[9] !== 6))
                continue;
            const src = keys[x.accounts[0]], dst = keys[x.accounts[d[0] === 3 ? 1 : 2]];
            if (!src || !dst || src === dst || d.length !== (d[0] === 3 ? 9 : 10))
                throw Error("Malformed CPI token movement");
            if (relevant(src, dst))
                rows.push({ src, dst, amount: d.readBigUInt64LE(1) });
        }
        spans.set(g.index, rows);
    }
    return (i: number, side: "src" | "dst", ata: string, peer?: string) => (spans.get(i) ?? [])
        .filter((x) => x[side] === ata && (peer === undefined || x[side === "src" ? "dst" : "src"] === peer))
        .reduce((n, x) => n + x.amount, 0n);
}
export function marketSwapFlow(sum: ReturnType<typeof tokenMovements>, index: number, accounts: string[], data: Buffer) {
    if (data.subarray(0, 8).equals(twoHopDisc)) {
        const middle = sum(index, "src", accounts[10], accounts[11]);
        if (middle <= 0n || sum(index, "src", accounts[10]) !== middle || sum(index, "dst", accounts[11]) !== middle)
            throw Error("Unreconciled vault-to-vault SOL movement");
        const debit = sum(index, "src", accounts[8], accounts[9]), credit = sum(index, "dst", accounts[13], accounts[12]);
        if (debit !== sum(index, "src", accounts[8]) || credit !== sum(index, "dst", accounts[13]))
            throw Error("Unexpected two-hop wallet movements");
        return { debit, credit };
    }
    const forward = data[41] === 1;
    return { debit: sum(index, "src", accounts[forward ? 7 : 9]), credit: sum(index, "dst", accounts[forward ? 9 : 7]) };
}
export function verifyEurcSimulationTrace(groups: any[], keys: readonly string[], t: Trade, postEurc: bigint) {
    const sum = tokenMovements(groups, keys);
    const [w, u, e] = t.accounts.map(String), s = t.stages;
    const paid = sum(s.liquidate, "src", e), seized = sum(s.liquidate, "dst", w), sold = sum(s.swapSol, "src", w), spent = sum(s.swapEurc, "src", u);
    if (sum(s.borrow, "dst", e) !== t.principal ||
        sum(s.repay, "src", e) !== t.principal + t.loanFee ||
        paid !== t.bounds.observedDebt ||
        paid <= 0n ||
        seized < sold ||
        sold <= 0n ||
        sold > t.bounds.maximumSol ||
        spent <= 0n ||
        spent > t.bounds.maximumUsdc ||
        sum(s.swapSol, "dst", u) !== t.bounds.bridgeUsdc ||
        sum(s.swapEurc, "dst", e) !== t.bounds.eurcOutput ||
        postEurc !== t.principal - paid)
        throw Error("Simulated atomic token provenance or bounded repayment mismatch");
}
export function verifyMarketTrace(groups: any[], keys: readonly string[], trade: Extract<Awaited<ReturnType<typeof buildMarketAtomic>>, {
    status: "built";
}>) {
    const b = trade.borrowIndex, liq = b + 1, repay = trade.ixs.length - 2;
    const debt = String(trade.ixs[liq].keys[1].pubkey), collateral = String(trade.ixs[liq].keys[3].pubkey);
    const sum = tokenMovements(groups, keys, trade.ixs[liq].keys[22].pubkey.equals(TOKEN_2022_PROGRAM_ID) ? new Set([debt]) : undefined);
    if (sum(b, "dst", debt) !== trade.principal || sum(repay, "src", debt) !== trade.principal + trade.fee ||
        sum(liq, "src", debt) !== trade.debt || (trade.usedProposal ? sum(liq, "dst", collateral) !== trade.collateral : sum(liq, "dst", collateral) < trade.minimumSeized))
        throw Error("Unreconciled flash loan or liquidation movements");
    for (const [i, swap] of trade.repayment.swaps.entries()) {
        const ix = swap.instruction;
        const accounts = ix.keys.map(k => String(k.pubkey)), pid = String(ix.programId), index = liq + 1 + i;
        const manifest = pid === MANIFEST, dlmm = pid === DLMM;
        const baseIn = ix.data[17] === 1;
        const flow = manifest || dlmm ? {
            debit: sum(index, "src", accounts[dlmm ? 4 : baseIn ? 3 : 4]),
            credit: sum(index, "dst", accounts[dlmm ? 5 : baseIn ? 4 : 3]),
        } : marketSwapFlow(sum, index, accounts, ix.data);
        if (flow.debit <= 0n || flow.debit > swap.quote.tokenMaxIn || (manifest ? flow.credit < swap.quote.tokenOut : flow.credit !== swap.quote.tokenOut))
            throw Error("Unreconciled market swap bounds or token movement");
    }
}
