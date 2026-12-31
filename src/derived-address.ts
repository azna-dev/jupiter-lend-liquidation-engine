import { PublicKey } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, TokenOwnerOffCurveError } from "@solana/spl-token";
import { rustProgramAddress } from "./address-kernel.ts";
import { marketTokenProgram } from "./market-token.ts";
export const legacyAddresses = process.env.JUPITER_ADDRESS_ENGINE === "web3";
const tokens = new Map<string, Buffer>();
export function associatedTokenAddress(mint: PublicKey, owner: PublicKey, allowOffCurve = false, tokenProgram = marketTokenProgram(mint), associatedProgram = ASSOCIATED_TOKEN_PROGRAM_ID) {
    if (legacyAddresses)
        return getAssociatedTokenAddressSync(mint, owner, allowOffCurve, tokenProgram, associatedProgram);
    const key = [mint, owner, tokenProgram, associatedProgram].map(k => k.toBuffer().toString("hex")).join("/") +
        (allowOffCurve ? "/1" : "/0");
    let address = tokens.get(key);
    if (!address) {
        if (!allowOffCurve && !PublicKey.isOnCurve(owner.toBytes()))
            throw new TokenOwnerOffCurveError();
        address = rustProgramAddress([owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()], associatedProgram)[0].toBuffer();
        if (tokens.size >= 256)
            tokens.delete(tokens.keys().next().value!);
        tokens.set(key, address);
    }
    return new PublicKey(address);
}
