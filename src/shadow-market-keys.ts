import { PublicKey } from "@solana/web3.js";
import { borrowPda } from "@jup-ag/lend";
import { READONLY_SIGNER } from "@jup-ag/lend/borrow";
type Market = {
    id: number;
    col: string;
    debt: string;
    oracle: string;
    sources: {
        address: string;
    }[];
};
const programKeys = new Map<number, {
    config: string;
    state: string;
}>();
const reserves = new Map<string, string>();
function reserve(mint: string) {
    let key = reserves.get(mint);
    if (!key) {
        key = String(borrowPda.getLiquidityReserve(new PublicKey(mint), "main"));
        reserves.set(mint, key);
    }
    return key;
}
export function marketKeys(v: Market) {
    let vault = programKeys.get(v.id);
    if (!vault) {
        vault = { config: String(borrowPda.getVaultConfig(v.id, "main")), state: String(borrowPda.getVaultState(v.id, "main")) };
        programKeys.set(v.id, vault);
    }
    return [vault.config, vault.state, v.oracle, ...v.sources.map(s => s.address), reserve(v.col), reserve(v.debt),
        "SysvarC1ock11111111111111111111111111111111", String(READONLY_SIGNER)];
}
