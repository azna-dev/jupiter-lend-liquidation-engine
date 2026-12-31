import { NonceAccount, NONCE_ACCOUNT_LENGTH, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
const seed = "liquidation-nonce-v1";
export const senderNonceAddress = (payer: PublicKey) => PublicKey.createWithSeed(payer, seed, SystemProgram.programId);
export async function senderNonceSetup(payer: PublicKey, blockhash: string, rent: number) {
    if (!Number.isSafeInteger(rent) || rent <= 0)
        throw Error("Invalid nonce rent");
    const account = await senderNonceAddress(payer);
    return new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(SystemProgram.createAccountWithSeed({ fromPubkey: payer, basePubkey: payer, seed,
        newAccountPubkey: account, lamports: rent, space: NONCE_ACCOUNT_LENGTH, programId: SystemProgram.programId }), SystemProgram.nonceInitialize({ noncePubkey: account, authorizedPubkey: payer }));
}
export function senderNonceValue(payer: PublicKey, row: {
    owner: string;
    executable: boolean;
    data: Uint8Array;
}) {
    const data = Buffer.from(row.data);
    if (row.executable || row.owner !== SystemProgram.programId.toBase58() || data.length !== NONCE_ACCOUNT_LENGTH ||
        data.readUInt32LE(0) !== 1 || data.readUInt32LE(4) !== 1)
        throw Error("Invalid initialized sender nonce");
    const state = NonceAccount.fromAccountData(data);
    if (!state.authorizedPubkey.equals(payer))
        throw Error("Unexpected sender nonce authority");
    return state.nonce;
}
