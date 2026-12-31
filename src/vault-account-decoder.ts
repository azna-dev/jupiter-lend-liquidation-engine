import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { getOracleProgramId, type getOracleSources, type getVaultsProgram } from "@jup-ag/lend/borrow";
import type { Connection, PublicKey } from "@solana/web3.js";
type VaultProgram = ReturnType<typeof getVaultsProgram>;
const sdkRequire = createRequire(import.meta.resolve("@jup-ag/lend"));
const { BorshAccountsCoder } = sdkRequire("@coral-xyz/anchor") as {
    BorshAccountsCoder: new (idl: VaultProgram["idl"]) => Pick<VaultProgram["coder"]["accounts"], "decode">;
};
const layouts: VaultProgram["idl"] = JSON.parse(readFileSync(new URL("../config/vault-account-layouts.json", import.meta.url), "utf8"));
const coder = new BorshAccountsCoder(layouts);
export type VaultAccountName = "branch" | "tick" | "tickHasDebtArray" | "vaultConfig" | "vaultState";
export function decodeVaultAccount(name: VaultAccountName, bytes: Buffer) {
    return coder.decode(name, bytes);
}
export async function readOracleSources(connection: Connection, oracle: PublicKey, minContextSlot: number): Promise<Awaited<ReturnType<typeof getOracleSources>>> {
    const { context, value } = await connection.getAccountInfoAndContext(oracle, { commitment: "confirmed", minContextSlot });
    if (!Number.isSafeInteger(context.slot) || context.slot < minContextSlot || !value || value.executable ||
        !value.owner.equals(getOracleProgramId()))
        throw Error("Invalid oracle configuration account");
    return coder.decode("oracle", value.data).sources;
}
