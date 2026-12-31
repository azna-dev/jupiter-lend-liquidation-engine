import { createHash } from "node:crypto";
import { Keypair } from "@solana/web3.js";
export function fixtureIdentities() {
    const key = (role: string) => Keypair.fromSeed(createHash("sha256")
        .update("jupiter-lend controlled-sol-usdc public test key v1/" + role)
        .digest());
    return {
        payer: key("liquidator"),
        borrower: key("borrower"),
        reserve: key("reserve"),
    };
}
export const fixturePublicActor = (() => {
    const { payer, borrower, reserve } = fixtureIdentities();
    return { payer: payer.publicKey, borrower: borrower.publicKey, reserve: reserve.publicKey };
})();
