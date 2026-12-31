import { borrowPda } from "@jup-ag/lend";
import { decodeVaultAccount } from "./vault-account-decoder.ts";
import { PublicKey, SystemProgram, type Connection, type TransactionInstruction } from "@solana/web3.js";
export const branchProfileId = "sol-eurc-A-300-branch-v1" as const;
export const referenceBranchProfile = "reference-markets-branch-v1" as const;
export const branchAccountBytes = 47;
export const maxBranchRentLamports = 889000n;
export const branchPrincipal = 300000000n;
const vaultId = 3;
const vault = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const discriminator = "a25b3917e45d6f15";
export type BranchAuthorization = {
    profile: typeof branchProfileId | typeof referenceBranchProfile;
    marketId?: number;
    branchId: number;
    address: string;
    rentLamports: bigint;
    slot: number;
};
export function verifyBranchInstruction(ix: {
    program: string;
    accounts: string[];
    roles: number[];
    data: Buffer;
}, signer: string, branch: BranchAuthorization, principal: bigint, marketId?: number) {
    const selected = marketId ?? vaultId;
    if ((marketId === undefined ? principal !== branchPrincipal || branch.profile !== branchProfileId || branch.marketId !== undefined :
        branch.profile !== referenceBranchProfile || branch.marketId !== marketId || !Number.isSafeInteger(marketId) ||
            marketId < 1 || marketId > 65535 || principal <= 0n || principal >= 2n ** 64n) ||
        !Number.isSafeInteger(branch.branchId) || branch.branchId < 1 || branch.branchId > 4294967295 ||
        !Number.isSafeInteger(branch.slot) || branch.slot <= 0 ||
        branch.rentLamports <= 0n || branch.rentLamports > maxBranchRentLamports)
        throw Error("Branch initialization outside approved scope");
    const pda = String(borrowPda.getBranch(selected, branch.branchId, "main"));
    const config = String(borrowPda.getVaultConfig(selected, "main"));
    if (ix.program !== vault || pda !== branch.address || ix.data.length !== 14 ||
        ix.data.subarray(0, 8).toString("hex") !== discriminator ||
        ix.data.readUInt16LE(8) !== selected || ix.data.readUInt32LE(10) !== branch.branchId ||
        ix.roles.join(",") !== "3,0,1,0" ||
        ix.accounts.join(",") !== [signer, config, pda, String(SystemProgram.programId)].join(","))
        throw Error("Unrecognized vault branch initializer");
}
export function verifySdkBranch(ix: TransactionInstruction, signer: PublicKey, branch: BranchAuthorization, principal: bigint, marketId?: number) {
    verifyBranchInstruction({
        program: String(ix.programId), data: ix.data, accounts: ix.keys.map(k => String(k.pubkey)),
        roles: ix.keys.map(k => Number(k.isSigner) * 2 + Number(k.isWritable)),
    }, String(signer), branch, principal, marketId);
}
export async function certifyMissingBranch(connection: Connection, ix: TransactionInstruction, liquidate: TransactionInstruction, signer: PublicKey, principal: bigint, minContextSlot: number, marketId?: number) {
    if (ix.keys.length !== 4 || ix.data.length !== 14)
        throw Error("Unexpected SDK lending setup");
    const branchId = ix.data.readUInt32LE(10);
    const selected = marketId ?? vaultId;
    const state = borrowPda.getVaultState(selected, "main");
    const pda = borrowPda.getBranch(selected, branchId, "main");
    if (!liquidate.keys[5]?.pubkey.equals(state) || !liquidate.keys[9]?.pubkey.equals(pda))
        throw Error("Liquidation branch differs from initializer");
    const [snapshot, rent] = await Promise.all([
        connection.getMultipleAccountsInfoAndContext([state, pda], { commitment: "confirmed", minContextSlot }),
        connection.getMinimumBalanceForRentExemption(branchAccountBytes, "confirmed"),
    ]);
    const [vaultState, existing] = snapshot.value;
    if (snapshot.context.slot < minContextSlot || !vaultState || String(vaultState.owner) !== vault ||
        vaultState.executable || existing !== null || !Number.isSafeInteger(rent))
        throw Error("Missing coherent branch absence or rent proof");
    const decoded = decodeVaultAccount("vaultState", vaultState.data);
    if (decoded.vaultId !== selected || decoded.branchLiquidated !== 1 ||
        !Number.isSafeInteger(decoded.totalBranchId) || decoded.totalBranchId + 1 !== branchId)
        throw Error("Branch is not the next new branch of the liquidated vault");
    const branch: BranchAuthorization = { ...(marketId === undefined ? { profile: branchProfileId } : { profile: referenceBranchProfile, marketId }), branchId, address: String(pda), rentLamports: BigInt(rent), slot: snapshot.context.slot };
    verifySdkBranch(ix, signer, branch, principal, marketId);
    return branch;
}
