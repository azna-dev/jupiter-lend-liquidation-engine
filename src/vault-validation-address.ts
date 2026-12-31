import { PublicKey } from "@solana/web3.js";
import { borrowPda } from "@jup-ag/lend";
import { rustProgramAddress } from "./address-kernel.ts";
import { legacyAddresses } from "./derived-address.ts";
const program = borrowPda.getVaultsProgramId("main");
const prefixes = { state: "vault_state", branch: "branch", tick: "tick", bitmap: "tick_has_debt" } as const;
type Kind = keyof typeof prefixes;
function unsigned(value: number, bytes: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (bytes * 8))
        throw Error("Invalid vault PDA seed width");
    const encoded = Buffer.alloc(bytes);
    encoded.writeUIntLE(value, 0, bytes);
    return encoded;
}
export function validationVaultAddress(kind: Kind, vaultId: number, index?: number): PublicKey {
    if (!Object.hasOwn(prefixes, kind) || (kind === "state" ? index !== undefined : !Number.isSafeInteger(index)))
        throw Error("Invalid vault PDA seed kind or index");
    const seeds = [Buffer.from(prefixes[kind]), unsigned(vaultId, 2)];
    if (kind !== "state")
        seeds.push(unsigned(index! + (kind === "tick" ? 16383 : 0), kind === "bitmap" ? 1 : 4));
    return (legacyAddresses ? PublicKey.findProgramAddressSync(seeds, program) : rustProgramAddress(seeds, program))[0];
}
