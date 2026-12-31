import { borrowPda } from "@jup-ag/lend";
import { getVaultsProgram, loadRelevantTicksForLiquidate, loadRelevantTicksHasDebtArraysLiquidate, type getLiquidateIx } from "@jup-ag/lend/borrow";
import type { Connection, PublicKey } from "@solana/web3.js";
export async function bindMarketTicks(built: Awaited<ReturnType<typeof getLiquidateIx>>, connection: Connection, signer: PublicKey, id: number, threshold: number) {
    if (!Number.isSafeInteger(threshold))
        throw Error("Missing liquidation threshold tick");
    const program = getVaultsProgram({ connection, signer, market: "main" });
    const state = await program.account.vaultState.fetch(borrowPda.getVaultState(id, "main"));
    if (state.vaultId !== id)
        throw Error("Vault state mismatch");
    const { ticks, nextTick } = await loadRelevantTicksForLiquidate(id, state, threshold, program, "main");
    const bitmaps = await loadRelevantTicksHasDebtArraysLiquidate(id, state.topmostTick, nextTick, program, "main");
    const ix = built.ixs.at(-1)!;
    const indices = built.remainingAccountsIndices;
    if (ix.data.length !== 43 || ix.data.subarray(0, 8).toString("hex") !== "dfb3e27d302e274a" ||
        ix.data.readUInt32LE(35) !== 4 || indices.length !== 4 || !ix.data.subarray(39).equals(Buffer.from(indices)) ||
        ix.keys.length !== 26 + indices.reduce((sum, n) => sum + n, 0) || !ix.programId.equals(program.programId))
        throw Error("Unsupported liquidation account grouping");
    const counts = [indices[0], indices[1], ticks.length, bitmaps.length];
    if (counts.some(n => n > 255) || state.branchLiquidated !== 1 && state.topmostTick > threshold && !ticks.some(t => t.tick === state.topmostTick))
        throw Error("Incomplete liquidation tick accounts");
    if (state.branchLiquidated === 1 && state.topmostTick > threshold && !ticks.some(t => t.tick === state.topmostTick)) {
        const tip = await connection.getAccountInfo(borrowPda.getTick(id, state.topmostTick, "main"), "confirmed");
        if (tip !== null)
            throw Error("Unverified existing branch-tip tick");
    }
    const retained = built.remainingAccounts.slice(0, counts[0] + counts[1]);
    const dynamic = [...ticks.map(t => borrowPda.getTick(id, t.tick, "main")),
        ...bitmaps.map(t => borrowPda.getTickHasDebt(id, t.index, "main"))].map(pubkey => ({ pubkey, isSigner: false, isWritable: true }));
    const remaining = [...retained, ...dynamic];
    const data = Buffer.from(ix.data);
    Buffer.from(counts).copy(data, 39);
    ix.data = data;
    ix.keys = [...ix.keys.slice(0, 26), ...remaining];
    return { ...built, remainingAccounts: remaining, remainingAccountsIndices: counts };
}
