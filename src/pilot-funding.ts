import { genesis, verifyMessage } from "./pilot-preflight.ts";
import type { DatabaseSync } from "node:sqlite";
export type FundingQuote = {
    state: "READY_FOR_FUNDING";
    at: string;
    host: {
        grantSha256: string;
    };
    code: string;
    qualification: string;
    policySha256: string;
    trader: string;
    reserve: string;
    deploymentCheckSlot: number;
    fundingLamports: number;
    capital: {
        slot: number;
        minimumFreeLamports: number;
        balanceLamports: number;
    };
};
export function fundingMessage(q: FundingQuote) {
    return Buffer.from("LIQUIDATION ENGINE FUNDING QUOTE v2\n" + JSON.stringify([
        genesis, q.at, q.host.grantSha256, q.code, q.qualification, q.policySha256,
        q.trader, q.reserve, q.deploymentCheckSlot, q.fundingLamports,
        q.capital.slot, q.capital.minimumFreeLamports, q.capital.balanceLamports,
    ]));
}
export function matchesFundingQuote(q: FundingQuote & {
    signature: string;
}, scope: {
    code: string;
    qualification: string | null;
    trader: string;
    reserve: string;
    grantSha256: string;
    policySha256: string;
}) {
    try {
        return q.state === "READY_FOR_FUNDING" && q.code === scope.code &&
            q.qualification === scope.qualification && q.host.grantSha256 === scope.grantSha256 &&
            q.policySha256 === scope.policySha256 && q.trader === scope.trader && q.reserve === scope.reserve &&
            [q.fundingLamports, q.capital.minimumFreeLamports, q.capital.balanceLamports,
                q.capital.slot, q.deploymentCheckSlot].every(n => Number.isSafeInteger(n) && n >= 0) &&
            q.capital.slot > 0 && q.deploymentCheckSlot >= q.capital.slot &&
            q.fundingLamports === Math.max(0, q.capital.minimumFreeLamports - q.capital.balanceLamports) &&
            verifyMessage(q.trader, fundingMessage(q), q.signature);
    }
    catch {
        return false;
    }
}
export function fundingTransfer(receipt: any, signature: string, q: FundingQuote) {
    if (!receipt || !Number.isSafeInteger(receipt.slot) ||
        receipt.slot <= Math.max(q.capital.slot, q.deploymentCheckSlot) ||
        receipt.meta?.err !== null || receipt.transaction?.signatures?.[0] !== signature)
        throw Error("Missing finalized funding transfer for this quote");
    const payerIndex = receipt.transaction.message.accountKeys.findIndex((k: any) => k.pubkey === q.trader);
    const pre = receipt.meta.preBalances[payerIndex], post = receipt.meta.postBalances[payerIndex];
    if (![pre, post].every(n => Number.isSafeInteger(n) && n >= 0) || post <= pre)
        throw Error("Funding transfer did not increase the enrolled trader balance");
    const instructions = [...receipt.transaction.message.instructions,
        ...(receipt.meta.innerInstructions ?? []).flatMap((g: any) => g.instructions)];
    const incoming = instructions.filter(ix => ix.programId === "11111111111111111111111111111111" &&
        ix.parsed?.type === "transfer" && ix.parsed.info.destination === q.trader &&
        ix.parsed.info.source !== q.trader).map(ix => ix.parsed.info.lamports);
    if (!incoming.length || !incoming.every(n => Number.isSafeInteger(n) && n > 0))
        throw Error("Missing native SOL transfer to enrolled trader");
    const parsed = incoming.reduce((sum: bigint, n: number) => sum + BigInt(n), 0n);
    const delta = BigInt(post - pre);
    return { signature, slot: receipt.slot as number, creditedLamports: String(parsed < delta ? parsed : delta) };
}
export function recordFundingTransfers(db: DatabaseSync, quote: string, trader: string, transfers: ReturnType<typeof fundingTransfer>[]) {
    db.exec(`CREATE TABLE IF NOT EXISTS pilot_funding_transfers(
    signature TEXT PRIMARY KEY, quote TEXT NOT NULL, trader TEXT NOT NULL, slot INTEGER NOT NULL,
    lamports TEXT NOT NULL)`);
    for (const t of transfers) {
        db.prepare("INSERT OR IGNORE INTO pilot_funding_transfers VALUES (?,?,?,?,?)")
            .run(t.signature, quote, trader, t.slot, t.creditedLamports);
        const row = db.prepare("SELECT * FROM pilot_funding_transfers WHERE signature=?").get(t.signature)!;
        if (row.trader !== trader || row.slot !== t.slot || row.lamports !== t.creditedLamports || row.quote !== quote)
            throw Error("Funding receipt already recorded with different terms");
    }
    return db.prepare("SELECT signature,slot,lamports AS creditedLamports FROM pilot_funding_transfers WHERE quote=? AND trader=? ORDER BY slot,signature")
        .all(quote, trader) as {
        signature: string;
        slot: number;
        creditedLamports: string;
    }[];
}
