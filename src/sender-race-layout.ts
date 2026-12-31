import { TransactionInstruction, type PublicKey } from "@solana/web3.js";
const vaultProgram = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const economicAccounts = 26;
const recentBlockhashes = "SysvarRecentB1ockHashes11111111111111111111111111";
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export function fitSenderRaceLayout(ixs: readonly TransactionInstruction[], payer: PublicKey, nonce: string, recipients: readonly string[], maxAccounts: number) {
    if (!Number.isSafeInteger(maxAccounts) || maxAccounts < 1 || maxAccounts > 64)
        throw Error("Invalid sender race account budget");
    const uses = new Map<string, number>();
    function include(key: string) { uses.set(key, (uses.get(key) ?? 0) + 1); }
    for (const key of [payer.toBase58(), nonce, ...recipients, recentBlockhashes, memo,
        "11111111111111111111111111111111"])
        include(key);
    for (const ix of ixs) {
        include(ix.programId.toBase58());
        for (const meta of ix.keys)
            include(meta.pubkey.toBase58());
    }
    if (uses.size <= maxAccounts)
        return [...ixs];
    const liquidations = ixs.filter(ix => ix.programId.toBase58() === vaultProgram &&
        ix.data.subarray(0, 8).toString("hex") === "dfb3e27d302e274a");
    if (liquidations.length !== 1)
        throw Error("Expected one reconstructed Jupiter liquidation");
    const ix = liquidations[0];
    const [oracles, branches, ticks, bitmaps] = ix.data.subarray(39);
    if (ix.data.length !== 43 || ix.data.readUInt32LE(35) !== 4 ||
        ix.keys.length !== economicAccounts + oracles + branches + ticks + bitmaps)
        throw Error("Unsupported liquidation account grouping");
    const start = economicAccounts + oracles + branches;
    let retained = ticks;
    while (uses.size > maxAccounts && retained > 2) {
        const meta = ix.keys[start + retained - 1];
        if (!meta.isWritable || meta.isSigner)
            throw Error("Unexpected liquidation tick privileges");
        const key = meta.pubkey.toBase58(), count = uses.get(key)!;
        if (count === 1)
            uses.delete(key);
        else
            uses.set(key, count - 1);
        retained--;
    }
    const fitted = [...ixs];
    if (retained !== ticks) {
        const data = Buffer.from(ix.data);
        data[41] = retained;
        fitted[fitted.indexOf(ix)] = new TransactionInstruction({ programId: ix.programId, data, keys: [
                ...ix.keys.slice(0, start + retained), ...ix.keys.slice(start + ticks),
            ] });
    }
    for (const [index, swap] of fitted.entries()) {
        if (uses.size <= maxAccounts)
            break;
        if (swap.programId.toBase58() !== "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc")
            continue;
        const discriminator = swap.data.subarray(0, 8).toString("hex");
        const starts = discriminator === "ba8fd11dfe02c275" && swap.keys.length === 24 && swap.data.length === 60
            ? [15, 18] : discriminator === "2b04ed0b1ac91e62" && swap.keys.length === 15 && swap.data.length === 43 ? [11] : [];
        if (!starts.length)
            continue;
        const keys = [...swap.keys];
        for (const offset of [2, 1])
            for (const first of starts) {
                if (uses.size <= maxAccounts)
                    break;
                const old = keys[first + offset], nearest = keys[first];
                if (!old.isWritable || old.isSigner || !nearest.isWritable || nearest.isSigner)
                    throw Error("Unexpected Whirlpool tick-array privileges");
                const key = old.pubkey.toBase58();
                if (old.pubkey.equals(nearest.pubkey))
                    continue;
                const count = uses.get(key)!;
                if (count === 1)
                    uses.delete(key);
                else
                    uses.set(key, count - 1);
                include(nearest.pubkey.toBase58());
                keys[first + offset] = nearest;
            }
        fitted[index] = new TransactionInstruction({ programId: swap.programId, data: swap.data, keys });
    }
    if (uses.size > maxAccounts)
        throw Error("Required liquidation accounts exceed sender race budget");
    return fitted;
}
