import { borrowPda } from "@jup-ag/lend";
import type { Connection, PublicKey } from "@solana/web3.js";
import { validationVaultAddress } from "./vault-validation-address.ts";
import { liquidationBand } from "./paper-health.ts";
import { decodeVaultAccount, type VaultAccountName } from "./vault-account-decoder.ts";
const minTick = -16383, maxTick = 16383, bitsPerArray = 2048;
const vaultProgram = borrowPda.getVaultsProgramId("main");
export type ActorLayout = {
    selected: string;
    branches: string[];
    ticks: string[];
    bitmaps: string[];
};
export async function requiredActorLayout(connection: Connection, id: number, bankSlot: number, oracleRate: string, deployedThreshold?: number): Promise<ActorLayout> {
    async function accounts(keys: PublicKey[]) {
        const batch = await connection.getMultipleAccountsInfoAndContext(keys, { commitment: "confirmed", minContextSlot: bankSlot });
        if (batch.context.slot !== bankSlot || batch.value.length !== keys.length)
            throw Error("Actor layout bank moved");
        return batch.value;
    }
    function decode(row: Awaited<ReturnType<typeof accounts>>[number], type: VaultAccountName) {
        if (!row || row.executable || !row.owner.equals(vaultProgram))
            throw Error("Missing or wrong owner for " + type);
        const value = decodeVaultAccount(type, row.data);
        if (value.vaultId !== id)
            throw Error("Actor layout vault identity changed");
        return value;
    }
    const [row, configRow] = await accounts([validationVaultAddress("state", id), borrowPda.getVaultConfig(id, "main")]);
    const config = decode(configRow, "vaultConfig");
    const threshold = deployedThreshold ?? liquidationBand(BigInt(oracleRate), 1n, 1n, config.liquidationThreshold, config.liquidationMaxLimit).liquidationTick;
    const state = decode(row, "vaultState"), top = state.topmostTick;
    if (!Number.isInteger(top) || top < minTick || top > maxTick || !Number.isInteger(threshold) ||
        threshold < minTick || threshold > maxTick || ![0, 1].includes(state.branchLiquidated))
        throw Error("Invalid vault liquidation interval");
    const selectedBranch = state.branchLiquidated === 1 ? state.totalBranchId + 1 : state.currentBranchId;
    const selectedKey = validationVaultAddress("branch", id, selectedBranch);
    const selected = String(selectedKey);
    const branches: string[] = [], seen = new Set<number>();
    let branch = state.currentBranchId;
    while (!seen.has(branch)) {
        if (branches.length >= 64)
            throw Error("Actor branch chain exceeds message capacity");
        const key = branch === selectedBranch ? selectedKey : validationVaultAddress("branch", id, branch);
        const [row] = await accounts([key]);
        const decoded = decode(row, "branch");
        if (decoded.branchId !== branch)
            throw Error("Wrong linked branch identity");
        seen.add(branch);
        branches.push(String(key));
        branch = seen.has(decoded.connectedBranchId) && !seen.has(0) ? 0 : decoded.connectedBranchId;
    }
    if (!seen.has(0))
        throw Error("Missing root branch");
    const topIndex = Math.floor((top - minTick) / bitsPerArray);
    const ticks: number[] = [], bitmaps: string[] = [];
    if (top > threshold)
        ticks.push(top);
    let reachedBoundary = false;
    for (let index = topIndex; index >= 0 && !reachedBoundary; index--) {
        const bitmapKey = validationVaultAddress("bitmap", id, index);
        const [bitmap] = await accounts([bitmapKey]);
        if (!bitmap)
            continue;
        const arr = decode(bitmap, "tickHasDebtArray");
        if (arr.index !== index || arr.tickHasDebt.length !== 8)
            throw Error("Wrong debt bitmap index or size");
        bitmaps.push(String(bitmapKey));
        const first = minTick + index * bitsPerArray;
        const bytes = Buffer.concat(arr.tickHasDebt.map((child: {
            childrenBits: number[];
        }) => {
            if (child.childrenBits.length !== 32)
                throw Error("Wrong debt bitmap child width");
            return Buffer.from(child.childrenBits);
        }));
        for (let bit = Math.min(top - first - 1, bitsPerArray - 1); bit >= 0; bit--) {
            if (!(bytes[bit >> 3] & (1 << (bit & 7))))
                continue;
            if (first + bit <= threshold) {
                reachedBoundary = true;
                break;
            }
            ticks.push(first + bit);
            if (ticks.length > 64)
                throw Error("Actor tick set exceeds message capacity");
        }
    }
    const keys = ticks.map(t => validationVaultAddress("tick", id, t)), required: string[] = [];
    if (keys.length) {
        const rows = await accounts(keys);
        for (const [i, key] of keys.entries()) {
            if (!rows[i] && i === 0 && ticks[i] === top && state.branchLiquidated === 1)
                continue;
            if (decode(rows[i], "tick").tick !== ticks[i])
                throw Error("Wrong debt tick identity");
            required.push(String(key));
        }
    }
    return { selected, branches, ticks: required, bitmaps };
}
export function verifyActorLayout(layout: ActorLayout, accounts: readonly string[], data: Buffer, sourceCount: number) {
    const groups = [sourceCount, layout.branches.length, layout.ticks.length, layout.bitmaps.length];
    const expected = [...layout.branches, ...layout.ticks, ...layout.bitmaps];
    if (data.length !== 43 || data.subarray(39).join() !== groups.join() || accounts[9] !== layout.selected ||
        accounts.slice(26 + sourceCount).join() !== expected.join())
        throw Error("Incomplete or substituted actor liquidation account groups");
}
