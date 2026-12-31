import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, unpackMint, createTransferCheckedInstruction, unpackAccount } from "@solana/spl-token";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { swapQuoteByInputToken } from "@orca-so/whirlpools-core";
import { decodeFixedPool, decodeTicks } from "./eurc-pools.ts";
import { verifyDeployments } from "./eurc-composite.ts";
import { pathKeys, pools, mints, type Account } from "./eurc-pool-wire.ts";
export const cleanupMints = mints.map((m) => new PublicKey(m));
const whirlpool = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const discr = createHash("sha256")
    .update("global:swap_v2")
    .digest()
    .subarray(0, 8);
export const cleanupAta = (i: number, owner: PublicKey) => getAssociatedTokenAddressSync(cleanupMints[i], owner);
export async function getEurcInventory(connection: Connection, owner: PublicKey, reserve: PublicKey, minSlot: number) {
    assert(!owner.equals(reserve));
    const owners = [owner, owner, owner, reserve];
    const mintIndices = [0, 1, 2, 1];
    const keys = owners.map((k, i) => cleanupAta(mintIndices[i], k));
    const accounts = await connection.getMultipleAccountsInfoAndContext(keys, {
        minContextSlot: minSlot,
        commitment: "confirmed",
    });
    assert(accounts.context.slot >= minSlot);
    let backing = 0n;
    const amounts = accounts.value.map((v, i) => {
        const a = unpackAccount(keys[i], v, TOKEN_PROGRAM_ID);
        assert(a.isInitialized &&
            !a.isFrozen &&
            !a.delegate &&
            !a.closeAuthority &&
            a.mint.equals(cleanupMints[mintIndices[i]]) &&
            a.owner.equals(owners[i]), "Invalid treasury ATA");
        assert(v &&
            !v.executable &&
            v.data.length === 165 &&
            Number.isSafeInteger(v.lamports));
        if (i === 0)
            assert(a.isNative &&
                a.rentExemptReserve !== null &&
                a.rentExemptReserve + a.amount === BigInt(v.lamports), "Unexplained WSOL backing");
        backing += BigInt(v.lamports) - (i === 0 ? a.amount : 0n);
        return a.amount;
    });
    return {
        wsol: amounts[0],
        usdc: amounts[1],
        eurc: amounts[2],
        reserveUsdc: amounts[3],
        backing,
        slot: accounts.context.slot,
    };
}
export async function cleanupSwap(connection: Connection, signer: PublicKey, leg: "wsol" | "eurc", amount: bigint, minOut: bigint, minSlot: number) {
    assert(amount > 0n && minOut > 0n);
    const i = leg === "wsol" ? 0 : 1;
    const pool = new PublicKey(pools[i]);
    const rr = await connection.getAccountInfoAndContext(pool, {
        minContextSlot: minSlot,
        commitment: "confirmed",
    });
    const a = rr.value;
    assert(rr.context.slot >= minSlot &&
        a &&
        !a.executable &&
        a.owner.equals(whirlpool), "Wrong cleanup pool owner");
    const keys = pathKeys(i, {
        data: [a.data.toString("base64"), "base64"],
        lamports: a.lamports,
        owner: String(a.owner),
        executable: false,
    }, signer);
    const spacing = a.data.readUInt16LE(41), tick = a.data.readInt32LE(81);
    if (leg === "eurc") {
        const width = spacing * 88, start = Math.floor((tick + spacing) / width) * width;
        for (let n = 0; n < 3; n++)
            keys[11 + n] = String(PublicKey.findProgramAddressSync([
                Buffer.from("tick_array"),
                pool.toBuffer(),
                Buffer.from(String(start + width * n)),
            ], whirlpool)[0]);
    }
    const data = Buffer.alloc(43);
    discr.copy(data);
    data.writeBigUInt64LE(amount, 8);
    data.writeBigUInt64LE(minOut, 16);
    const limit = leg === "wsol" ? 4295048016n : 79226673515401279992447579055n;
    data.writeBigUInt64LE(limit & 0xffffffffffffffffn, 24);
    data.writeBigUInt64LE(limit >> 64n, 32);
    data[40] = 1;
    data[41] = leg === "wsol" ? 1 : 0;
    return new TransactionInstruction({
        programId: whirlpool,
        keys: keys.map((k, n) => ({
            pubkey: new PublicKey(k),
            isSigner: n === 3,
            isWritable: [4, 7, 8, 9, 10, 11, 12, 13, 14].includes(n),
        })),
        data,
    });
}
export async function quoteCleanupSale(connection: Connection, signer: PublicKey, leg: "wsol" | "eurc", amount: bigint, floor: bigint, minSlot: number) {
    const ix = await cleanupSwap(connection, signer, leg, amount, floor, minSlot);
    const clock = new PublicKey("SysvarC1ock11111111111111111111111111111111");
    const selected = [4, 5, 6, 8, 10, 11, 12, 13, 14].map((i) => ix.keys[i].pubkey);
    const response = await connection.getMultipleAccountsInfoAndContext([...selected, clock], { minContextSlot: minSlot, commitment: "confirmed" });
    assert(response.context.slot >= minSlot && response.context.slot - minSlot <= 32, "Stale cleanup quote context");
    const [pool, mintA, mintB, vaultA, vaultB, ...rest] = response.value;
    assert(pool && pool.owner.equals(whirlpool) && !pool.executable);
    const asRow = (a: NonNullable<typeof pool>): Account => ({
        owner: String(a.owner),
        data: [a.data.toString("base64"), "base64"],
        executable: a.executable,
        lamports: a.lamports,
    });
    const i = leg === "wsol" ? 0 : 1;
    const derived = pathKeys(i, asRow(pool), signer);
    assert.equal(derived[8], String(selected[3]));
    assert.equal(derived[10], String(selected[4]));
    const facade = decodeFixedPool(pool.data);
    assert(facade.liquidity > 0n &&
        facade.feeRate <= 10000 &&
        facade.protocolFeeRate <= 2500);
    const width = 88 * facade.tickSpacing;
    const start = Math.floor((facade.tickCurrentIndex + (leg === "eurc" ? facade.tickSpacing : 0)) /
        width) * width;
    const arrays = [0, 1, 2].map((n) => {
        const from = start + (leg === "eurc" ? n : -n) * width;
        assert.equal(String(selected[n + 5]), String(PublicKey.findProgramAddressSync([
            Buffer.from("tick_array"),
            selected[0].toBuffer(),
            Buffer.from(String(from)),
        ], whirlpool)[0]), "Tick array drifted before cleanup");
        return decodeTicks(rest[n] ? asRow(rest[n]!) : null, String(selected[0]), from);
    });
    for (const [j, row] of [mintA, mintB].entries()) {
        assert(row && !row.executable && row.data.length === 82);
        const m = unpackMint(selected[1 + j], row, TOKEN_PROGRAM_ID);
        assert(m.isInitialized && m.decimals === (i + j === 0 ? 9 : 6));
    }
    for (const [j, row] of [vaultA, vaultB].entries()) {
        assert(row && !row.executable && row.data.length === 165);
        const v = unpackAccount(selected[3 + j], row, TOKEN_PROGRAM_ID);
        assert(v.isInitialized &&
            !v.isFrozen &&
            !v.delegate &&
            !v.closeAuthority &&
            v.owner.equals(selected[0]) &&
            v.mint.equals(selected[1 + j]));
    }
    assert(rest[3] === null &&
        rest[4]?.owner.toString() ===
            "Sysvar1111111111111111111111111111111111111" &&
        rest[4].data.length === 40 &&
        rest[4].data.readBigUInt64LE(0) === BigInt(response.context.slot), "Unreviewed cleanup oracle or Clock");
    const q = swapQuoteByInputToken(amount, leg === "wsol", 0, facade, null, arrays, rest[4].data.readBigInt64LE(32));
    assert(q.tokenIn === amount && q.tokenEstOut >= floor, "Sale falls below cleanup floor");
    return {
        ix,
        estimated: q.tokenEstOut,
        fee: q.tradeFee,
        slot: response.context.slot,
    };
}
export type CleanupQuote = {
    wsol: bigint;
    eurc: bigint;
};
export async function buildEurcCleanup(connection: Connection, args: {
    signer: PublicKey;
    reserve: PublicKey;
    minSlot: number;
    expectedStarting: {
        wsol: bigint;
        usdc: bigint;
        eurc: bigint;
    };
    expectedSaleUsdc: CleanupQuote;
    minSaleUsdc: CleanupQuote;
}) {
    const { signer, reserve, expectedStarting, expectedSaleUsdc, minSaleUsdc, minSlot, } = args;
    await verifyDeployments(connection, minSlot);
    const current = await getEurcInventory(connection, signer, reserve, minSlot);
    for (const name of ["wsol", "usdc", "eurc"] as const)
        assert.equal(current[name], expectedStarting[name], "Residual inventory changed: " + name);
    const ixs: TransactionInstruction[] = [];
    for (const [name, i] of [
        ["wsol", 0],
        ["eurc", 2],
    ] as const) {
        if (current[name] === 0n) {
            assert(expectedSaleUsdc[name] === 0n && minSaleUsdc[name] === 0n);
            ixs.push(createTransferCheckedInstruction(cleanupAta(i, signer), cleanupMints[i], cleanupAta(i, signer), signer, 0n, i === 0 ? 9 : 6));
        }
        else {
            assert(expectedSaleUsdc[name] >= minSaleUsdc[name] && minSaleUsdc[name] > 0n, "Invalid cleanup floor");
            const quote = await quoteCleanupSale(connection, signer, name, current[name], minSaleUsdc[name], minSlot);
            assert.equal(expectedSaleUsdc[name], quote.estimated, "Cleanup expected sale differs from tick traversal");
            ixs.push(quote.ix);
        }
    }
    const sweep = current.usdc + expectedSaleUsdc.wsol + expectedSaleUsdc.eurc;
    assert(sweep > 0n, "Empty cleanup");
    ixs.push(createTransferCheckedInstruction(cleanupAta(1, signer), cleanupMints[1], cleanupAta(1, reserve), signer, sweep, 6));
    return { ixs, sweep, current };
}
