import { reviewedTip } from "./tip-recipients.ts";
import * as kit from "@solana/kit";
import type { SenderRoute } from "./sender-race.ts";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { fitSenderRaceLayout } from "./sender-race-layout.ts";
export type SenderBid = {
    route: SenderRoute;
    recipient?: kit.Address;
    lamports: bigint;
};
export const raceTipLamports: Readonly<Record<SenderRoute, bigint>> = Object.freeze({
    jet: 0n, jito: 1000n, helius: 5000n, astralane: 1000000n
});
export const senderTipExposure = (routes: readonly SenderRoute[]) => routes.includes("astralane") ? 1000000 as const : 6000 as const;
export const senderVariantTip = (route: SenderRoute) => route === "astralane" ? 1000000 : 6000;
export function buildFittedEqualTipRace(base: kit.Transaction, account: kit.Address, nonce: kit.Nonce, helius: kit.Address, jito: kit.Address, maxAccounts: number, includeAstralane = false) {
    const compiled = kit.getCompiledTransactionMessageDecoder().decode(base.messageBytes);
    if (compiled.version !== 1 || compiled.header.numSignerAccounts !== 1 ||
        Object.values(base.signatures).some(s => s !== null))
        throw Error("Expected unsigned v1 liquidation");
    const message = kit.decompileTransactionMessage(compiled);
    const ixs = message.instructions.map(ix => new TransactionInstruction({ programId: new PublicKey(ix.programAddress),
        data: Buffer.from(ix.data ?? []), keys: (ix.accounts ?? []).map(meta => ({ pubkey: new PublicKey(meta.address),
            isSigner: kit.isSignerRole(meta.role), isWritable: kit.isWritableRole(meta.role) })) }));
    const fitted = fitSenderRaceLayout(ixs, new PublicKey(message.feePayer.address), account, [helius, jito], maxAccounts);
    const instructions = fitted.map((ix, i) => ix === ixs[i] ? message.instructions[i] : {
        programAddress: kit.address(ix.programId.toBase58()), data: ix.data,
        accounts: ix.keys.map(k => ({ address: kit.address(k.pubkey.toBase58()),
            role: (Number(k.isWritable) + 2 * Number(k.isSigner)) as kit.AccountRole }))
    });
    const economic = fitted.every((ix, i) => ix === ixs[i]) ? base : kit.compileTransaction({ ...message, instructions });
    return buildSenderVariants(economic, account, nonce, helius, jito, includeAstralane);
}
export function buildSenderVariants(base: kit.Transaction, account: kit.Address, nonce: kit.Nonce, helius: kit.Address, jito: kit.Address, includeAstralane: boolean) {
    const common = buildEqualTipRace(base, account, nonce, helius, jito);
    if (!includeAstralane)
        return common;
    const [iris] = buildNonceVariants(base, account, nonce, [{ route: "astralane", recipient: reviewedTip("astralane"), lamports: 1000000n }], new Map([["astralane", new Set([reviewedTip("astralane")])]]), 1000000n);
    const message = kit.decompileTransactionMessage(kit.getCompiledTransactionMessageDecoder().decode(iris.transaction.messageBytes));
    const memo = { programAddress: kit.address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), data: Uint8Array.of(68) };
    return [...common, { route: "astralane" as const, transaction: kit.compileTransaction(kit.appendTransactionMessageInstruction(memo, message)) }];
}
export function buildEqualTipRace(base: kit.Transaction, account: kit.Address, nonce: kit.Nonce, recipient: kit.Address, jitoRecipient: kit.Address) {
    const helius: SenderBid = { route: "helius", recipient, lamports: 5000n };
    const [tipped] = buildNonceVariants(base, account, nonce, [helius], new Map([["helius", new Set([recipient])]]), 5000n);
    const common = kit.decompileTransactionMessage(kit.getCompiledTransactionMessageDecoder().decode(tipped.transaction.messageBytes));
    const keys = kit.getCompiledTransactionMessageDecoder().decode(tipped.transaction.messageBytes).staticAccounts;
    if (keys.includes(jitoRecipient))
        throw Error("Jito recipient overlaps an existing account");
    const amount = Buffer.alloc(12);
    amount.writeUInt32LE(2);
    amount.writeBigUInt64LE(1000n, 4);
    const jitoTip = { programAddress: kit.address("11111111111111111111111111111111"), accounts: [
            { address: common.feePayer.address, role: kit.AccountRole.WRITABLE_SIGNER },
            { address: jitoRecipient, role: kit.AccountRole.WRITABLE }
        ], data: amount };
    const bothTips = kit.appendTransactionMessageInstruction(jitoTip, common);
    return (["jet", "helius", "jito"] as const).map((route, index) => {
        const memo = { programAddress: kit.address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), data: Uint8Array.of(65 + index) };
        return { route, transaction: kit.compileTransaction(kit.appendTransactionMessageInstruction(memo, bothTips)) };
    });
}
export function buildNonceVariants(base: kit.Transaction, account: kit.Address, nonce: kit.Nonce, bids: readonly SenderBid[], permitted: ReadonlyMap<SenderRoute, ReadonlySet<kit.Address>>, cap: bigint) {
    if (Object.values(base.signatures).some(signature => signature !== null))
        throw Error("Expected unsigned economic transaction");
    const compiled = kit.getCompiledTransactionMessageDecoder().decode(base.messageBytes);
    if (compiled.version !== 1 || compiled.header.numSignerAccounts !== 1)
        throw Error("Unexpected financial message format");
    const economic = kit.decompileTransactionMessage(compiled);
    const owner = economic.feePayer.address;
    if (account === owner || compiled.staticAccounts.includes(account))
        throw Error("Nonce account overlaps economic transaction");
    const common = kit.setTransactionMessageLifetimeUsingDurableNonce({ nonce, nonceAccountAddress: account, nonceAuthorityAddress: owner }, economic);
    if (!bids.length || new Set(bids.map(b => b.route)).size !== bids.length)
        throw Error("Duplicate or absent sender");
    return bids.map(bid => {
        if (bid.lamports !== raceTipLamports[bid.route])
            throw Error("Tip differs from approved route bid");
        if (bid.route === "jet") {
            if (bid.lamports !== 0n || bid.recipient)
                throw Error("Unexpected Jet tip");
            return { route: bid.route, transaction: kit.compileTransaction(common) };
        }
        const to = bid.recipient;
        if (!to || !permitted.get(bid.route)?.has(to) || compiled.staticAccounts.includes(to) || to === account ||
            bid.lamports <= 0n || (bid.route !== "astralane" && bid.lamports > cap))
            throw Error("Unapproved route tip");
        const data = Buffer.alloc(12);
        data.writeUInt32LE(2);
        data.writeBigUInt64LE(bid.lamports, 4);
        const tip = { programAddress: kit.address("11111111111111111111111111111111"), accounts: [
                { address: owner, role: kit.AccountRole.WRITABLE_SIGNER }, { address: to, role: kit.AccountRole.WRITABLE }
            ], data };
        return { route: bid.route, transaction: kit.compileTransaction(kit.appendTransactionMessageInstruction(tip, common)) };
    });
}
