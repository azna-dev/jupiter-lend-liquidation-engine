import "./providers.ts";
import { rpc } from "./rpc.ts";
import { borrowPda } from "@jup-ag/lend";
import { maxBranchRentLamports } from "./eurc-branch.ts";
type Token = {
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: {
        amount: string;
        decimals: number;
    };
};
export type Receipt = {
    blockTime?: number | null;
    slot: number;
    version: number | "legacy";
    transaction: {
        signatures: string[];
        message: {
            accountKeys: {
                pubkey: string;
            }[];
            instructions?: {
                programId?: string;
                parsed?: {
                    type?: string;
                    info?: Record<string, unknown>;
                };
            }[];
        };
    };
    meta: {
        err: unknown;
        fee: number;
        preBalances: number[];
        postBalances: number[];
        preTokenBalances: Token[];
        postTokenBalances: Token[];
    };
};
const nativeMint = "So11111111111111111111111111111111111111112";
function units(n: number) {
    if (!Number.isSafeInteger(n) || n < 0)
        throw Error("Incomplete or imprecise RPC balance");
    return BigInt(n);
}
export type BranchInitialization = {
    marketId?: number;
    address: string;
    program: string;
    branchId: number;
    lamports: string;
};
export function branchReceiptExpense(receipt: Receipt, expected: BranchInitialization, committedTip: bigint) {
    const { meta, transaction } = receipt;
    const keys = transaction.message.accountKeys.map(k => k.pubkey);
    if (expected.program !== "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi" ||
        !Number.isSafeInteger(expected.branchId) || expected.branchId < 1 ||
        expected.branchId > 0xffffffff ||
        expected.address !== String(borrowPda.getBranch(expected.marketId ?? 3, expected.branchId, "main")) ||
        !/^\d{1,7}$/.test(expected.lamports))
        throw Error("Invalid signed branch identity or rent");
    const rent = BigInt(expected.lamports);
    const i = keys.indexOf(expected.address);
    if (rent <= 0n || rent > maxBranchRentLamports || i <= 0 ||
        keys.lastIndexOf(expected.address) !== i || !keys.includes(expected.program) ||
        meta.preBalances.length !== keys.length || meta.postBalances.length !== keys.length ||
        [...meta.preTokenBalances, ...meta.postTokenBalances].some(t => t.accountIndex === i))
        throw Error("Incomplete signed branch balance evidence");
    const before = units(meta.preBalances[i]), after = units(meta.postBalances[i]);
    const payerDebit = units(meta.preBalances[0]) - units(meta.postBalances[0]);
    const fee = units(meta.fee);
    if (!("err" in meta) || committedTip < 0n)
        throw Error("Incomplete branch receipt");
    if (meta.err !== null) {
        const tokenState = (rows: Token[]) => rows.map(t => [
            t.accountIndex, t.owner, t.mint, t.uiTokenAmount.amount, t.uiTokenAmount.decimals,
        ] as const).sort((a, b) => a[0] - b[0]);
        if (after !== before || committedTip !== 0n || payerDebit !== fee ||
            meta.preBalances.some((value, index) => index !== 0 && units(value) !== units(meta.postBalances[index])) ||
            JSON.stringify(tokenState(meta.preTokenBalances)) !== JSON.stringify(tokenState(meta.postTokenBalances)))
            throw Error("Failed branch transaction does not prove fee-only rollback");
        return 0n;
    }
    if (before !== 0n || after !== rent || payerDebit !== fee + committedTip + rent)
        throw Error("Branch initialization funding or payer debit mismatch");
    return rent;
}
export function reconcile(receipt: Receipt, owner: string, allowTokenOnlyOwner = false) {
    const keys = receipt.transaction.message.accountKeys;
    const index = keys.findIndex((key) => key.pubkey === owner);
    if (index < 0 && !allowTokenOnlyOwner)
        throw Error("Owner missing from receipt");
    const meta = receipt.meta;
    if (!meta || !("err" in meta))
        throw Error("Missing transaction metadata");
    const tokens = new Map<string, {
        decimals: number;
        units: bigint;
    }>();
    let rent = 0n;
    function side(balances: number[], rows: Token[], sign: bigint) {
        if (balances.length !== keys.length || !Array.isArray(rows))
            throw Error("Incomplete receipt");
        const seen = new Set<number>();
        for (const row of rows) {
            if (!row.owner || seen.has(row.accountIndex) || !keys[row.accountIndex])
                throw Error("Incomplete token metadata");
            seen.add(row.accountIndex);
            if (row.owner !== owner)
                continue;
            const { amount, decimals } = row.uiTokenAmount;
            if (!/^\d+$/.test(amount) ||
                !Number.isInteger(decimals) ||
                decimals < 0 ||
                decimals > 255)
                throw Error("Invalid token balance");
            const prior = tokens.get(row.mint) ?? { decimals, units: 0n };
            if (decimals !== prior.decimals)
                throw Error("Mint decimals changed");
            const value = BigInt(amount);
            prior.units += sign * value;
            tokens.set(row.mint, prior);
            const backing = units(balances[row.accountIndex]) -
                (row.mint === nativeMint ? value : 0n);
            if (backing < 0n)
                throw Error("Invalid token account lamports");
            rent += sign * backing;
        }
        return index < 0 ? 0n : sign * units(balances[index]);
    }
    const native = side(meta.preBalances, meta.preTokenBalances, -1n) +
        side(meta.postBalances, meta.postTokenBalances, 1n);
    return {
        signature: receipt.transaction.signatures[0],
        slot: receipt.slot,
        version: receipt.version,
        owner,
        succeeded: meta.err === null,
        ownerFeeLamports: (index === 0 ? units(meta.fee) : 0n).toString(),
        walletDeltaLamportsAfterFee: String(native),
        tokenAccountBackingDeltaLamports: String(rent),
        tokenDeltas: Object.fromEntries(Array.from(tokens, ([mint, value]) => [
            mint,
            { decimals: value.decimals, units: String(value.units) },
        ])),
    };
}
if (import.meta.main) {
    const [signature, owner] = process.argv.slice(2);
    if (!signature || !owner || !process.env.HELIUS_RPC_URL)
        throw Error("Expected signature, owner and configured RPC");
    const receipt: Receipt = await rpc(process.env.HELIUS_RPC_URL, "getTransaction", [
        signature,
        {
            commitment: "finalized",
            encoding: "jsonParsed",
            maxSupportedTransactionVersion: 1,
        },
    ]);
    if (receipt.transaction.signatures[0] !== signature)
        throw Error("RPC returned a different signature");
    console.log(JSON.stringify({ source: "finalized getTransaction", ...reconcile(receipt, owner) }, null, 2));
}
