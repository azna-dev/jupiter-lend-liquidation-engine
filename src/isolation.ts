import { PublicKey } from "@solana/web3.js";
import { marketTokenProgram } from "./market-token.ts";
import { createCloseAccountInstruction, createAssociatedTokenAccountInstruction, getAssociatedTokenAddressSync, } from "@solana/spl-token";
export function resetTradingAccounts(payer: PublicKey, mints: PublicKey[]) {
    return [...new Set(mints.map(String))].flatMap((address) => {
        const mint = new PublicKey(address);
        const program = marketTokenProgram(mint);
        const ata = getAssociatedTokenAddressSync(mint, payer, false, program);
        return [
            createCloseAccountInstruction(ata, payer, payer, [], program),
            createAssociatedTokenAccountInstruction(payer, ata, payer, mint, program),
        ];
    });
}
