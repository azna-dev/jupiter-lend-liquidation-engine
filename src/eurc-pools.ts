import type { NativeQuote } from "./actor-quote.ts";
import { createHash } from "node:crypto";
import { startExecutionSpan } from "./execution-latency.ts";
import { type Connection, PublicKey } from "@solana/web3.js";
import { AccountLayout, MintLayout } from "@solana/spl-token";
import { verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { swapQuoteByOutputToken, swapQuoteByInputToken, type TickArrayFacade, type WhirlpoolFacade, } from "@orca-so/whirlpools-core";
import { pools, mints, pathKeys, bytes, pub, whirlpoolProgram, fixedPoolKeys, canonicalWhirlpoolTicks, sparseWhirlpoolTicks, type Account, type Capture, } from "./eurc-pool-wire.ts";
const tickDisc = createHash("sha256")
    .update("account:TickArray")
    .digest()
    .subarray(0, 8);
const clock = "SysvarC1ock11111111111111111111111111111111";
const disc = (b: Buffer, o: number) => b.readBigUInt64LE(o) + (b.readBigUInt64LE(o + 8) << 64n);
export function decodeFixedPool(b: Buffer): WhirlpoolFacade {
    return {
        feeTierIndexSeed: Uint8Array.from(b.subarray(43, 45)),
        tickSpacing: b.readUInt16LE(41),
        feeRate: b.readUInt16LE(45),
        protocolFeeRate: b.readUInt16LE(47),
        liquidity: disc(b, 49),
        sqrtPrice: disc(b, 65),
        tickCurrentIndex: b.readInt32LE(81),
        feeGrowthGlobalA: disc(b, 165),
        feeGrowthGlobalB: disc(b, 245),
        rewardLastUpdatedTimestamp: b.readBigUInt64LE(261),
        rewardInfos: [0, 1, 2].map((i) => ({
            emissionsPerSecondX64: disc(b, 269 + 128 * i + 96),
            growthGlobalX64: disc(b, 269 + 128 * i + 112),
        })),
    };
}
export function decodeTicks(a: Account | null | undefined, pool: string, start: number, address?: string): TickArrayFacade {
    if (a === undefined || (a === null ? !address : a.executable || a.owner !== String(whirlpoolProgram)))
        throw Error("Missing reviewed tick array");
    const b = a ? canonicalWhirlpoolTicks(bytes(a)) : sparseWhirlpoolTicks(address!, pool, start);
    if (b.length !== 9988 ||
        !b.subarray(0, 8).equals(tickDisc) ||
        b.readInt32LE(8) !== start ||
        String(new PublicKey(b.subarray(-32))) !== pool)
        throw Error("Unknown tick array identity or layout");
    const ticks = Array.from({ length: 88 }, (_, i) => {
        const o = 12 + 113 * i;
        if (b[o] > 1)
            throw Error("Invalid tick initialization");
        return {
            initialized: !!b[o],
            liquidityNet: BigInt.asIntN(128, disc(b, o + 1)),
            liquidityGross: disc(b, o + 17),
            feeGrowthOutsideA: disc(b, o + 33),
            feeGrowthOutsideB: disc(b, o + 49),
            rewardGrowthsOutside: [65, 81, 97].map((n) => disc(b, o + n)),
        };
    });
    return { startTickIndex: start, ticks };
}
const decodedTicks = new Map<string, {
    pool: string;
    start: number;
    encoded: string;
    facade: TickArrayFacade;
}>();
function quoteTicks(key: string, account: Account | null | undefined, pool: string, start: number) {
    const prior = decodedTicks.get(key);
    if (account && !account.executable && account.owner === String(whirlpoolProgram) &&
        account.data[1] === "base64" && prior?.pool === pool && prior.start === start &&
        prior.encoded === account.data[0]) {
        startExecutionSpan("quote.tickDecodeHit")();
        return prior.facade;
    }
    const timed = startExecutionSpan("quote.tickDecodeMiss");
    const facade = decodeTicks(account, pool, start, key);
    timed();
    if (decodedTicks.size >= 64 && !decodedTicks.has(key))
        decodedTicks.delete(decodedTicks.keys().next().value!);
    if (account)
        decodedTicks.set(key, { pool, start, encoded: account.data[0], facade });
    return facade;
}
export function quotePool(snapshot: Capture, signer: PublicKey, leg: 0 | 1, output: bigint, bps: number, nativeQuote?: NativeQuote) {
    const fixed = { pool: pools[leg], mintA: mints[leg], mintB: mints[leg + 1], decimalsA: leg === 0 ? 9 : 6, decimalsB: 6, aToB: true };
    return nativeQuote ? nativeQuote(snapshot, signer, fixed, output, bps).quote : quoteFixedLeg(snapshot, signer, fixed, output, bps);
}
export type FixedLeg = {
    pool: string;
    mintA: string;
    mintB: string;
    decimalsA: number;
    decimalsB: number;
    aToB: boolean;
};
function fixedQuoteState(snapshot: Capture, signer: PublicKey, leg: FixedLeg, amount: bigint, bps: number) {
    if (amount <= 0n ||
        amount >= 2n ** 64n ||
        !Number.isSafeInteger(bps) ||
        bps < 0 ||
        bps > 30)
        throw Error("Invalid quote amount or slippage");
    const pool = leg.pool, a = snapshot.accounts[pool];
    if (!a)
        throw Error("Missing reviewed pool");
    const keys = fixedPoolKeys(pool, leg.mintA, leg.mintB, leg.aToB, a, signer), whirl = decodeFixedPool(bytes(a));
    if (!whirl.liquidity || whirl.feeRate > 10000 || whirl.protocolFeeRate > 2500)
        throw Error("Unreviewed pool terms");
    let outputAvailable = 0n;
    for (const [token, vault, decimals] of [
        [5, 8, leg.decimalsA],
        [6, 10, leg.decimalsB],
    ]) {
        const m = snapshot.accounts[keys[token]], v = snapshot.accounts[keys[vault]];
        if (!m ||
            m.executable ||
            !v ||
            v.executable)
            throw Error("Unexpected pool token program/layout");
        const mintBytes = bytes(m), vaultBytes = bytes(v);
        verifyMarketMint(keys[token], m.owner, mintBytes);
        verifyMarketTokenAccount(keys[token], v.owner, vaultBytes);
        const mint = MintLayout.decode(mintBytes), ata = AccountLayout.decode(vaultBytes);
        if (!mint.isInitialized ||
            mint.decimals !== decimals ||
            String(ata.mint) !== keys[token] ||
            String(ata.owner) !== pool ||
            ata.state !== 1 ||
            ata.delegateOption ||
            ata.closeAuthorityOption)
            throw Error("Unexpected mint or pool token vault");
        if (token === (leg.aToB ? 6 : 5))
            outputAvailable = ata.amount;
    }
    if (!(keys[14] in snapshot.accounts) || snapshot.accounts[keys[14]] !== null)
        throw Error("Unreviewed oracle layout for fixed-fee pool");
    const width = 88 * whirl.tickSpacing, start = Math.floor((whirl.tickCurrentIndex + (leg.aToB ? 0 : whirl.tickSpacing)) / width) * width;
    const arrays = [0, 1, 2].map((i) => quoteTicks(keys[11 + i], snapshot.accounts[keys[11 + i]], pool, start + (leg.aToB ? -1 : 1) * width * i));
    const clk = snapshot.accounts[clock];
    if (!clk ||
        clk.owner !== "Sysvar1111111111111111111111111111111111111" ||
        bytes(clk).length !== 40 ||
        bytes(clk).readBigUInt64LE() !== BigInt(snapshot.slot))
        throw Error("Incoherent quote Clock");
    return { whirl, arrays, timestamp: bytes(clk).readBigInt64LE(32), outputAvailable, keys };
}
export function quoteFixedLeg(snapshot: Capture, signer: PublicKey, leg: FixedLeg, output: bigint, bps: number) {
    const finish = startExecutionSpan("exactOutputQuote." + leg.pool);
    const { whirl, arrays, timestamp, outputAvailable } = fixedQuoteState(snapshot, signer, leg, output, bps);
    if (output > outputAvailable)
        throw Error(`Pool output vault cannot cover amount (pool ${leg.pool}, required ${output}, available ${outputAvailable} base units)`);
    const q = swapQuoteByOutputToken(output, !leg.aToB, bps, whirl, null, arrays, timestamp);
    if (q.tokenOut !== output ||
        q.tokenEstIn <= 0n ||
        q.tokenMaxIn < q.tokenEstIn)
        throw Error("Incomplete exact-output quote");
    finish();
    return q;
}
export function quoteFixedSale(snapshot: Capture, signer: PublicKey, leg: FixedLeg, input: bigint, bps: number) {
    const { whirl, arrays, timestamp, outputAvailable, keys } = fixedQuoteState(snapshot, signer, leg, input, bps);
    const q = swapQuoteByInputToken(input, leg.aToB, bps, whirl, null, arrays, timestamp);
    if (q.tokenIn !== input || q.tokenMinOut <= 0n || q.tokenEstOut < q.tokenMinOut || q.tokenEstOut > outputAvailable)
        throw Error("Incomplete exact-input cleanup quote");
    return { q, keys };
}
export async function readPools(connection: Connection, signer: PublicKey, minContextSlot: number) {
    const first = await connection.getMultipleAccountsInfoAndContext(pools.map(pub), { minContextSlot });
    const convert = (a: NonNullable<(typeof first.value)[number]>): Account => ({
        owner: String(a.owner),
        executable: a.executable,
        lamports: a.lamports,
        data: [a.data.toString("base64"), "base64"],
    });
    const keys = [
        ...new Set([
            clock,
            ...mints,
            ...pools.flatMap((_, i) => {
                const a = first.value[i];
                if (!a)
                    throw Error("Missing Whirlpool state");
                const k = pathKeys(i, convert(a), signer);
                return [4, 8, 10, 11, 12, 13, 14].map((n) => k[n]);
            }),
        ]),
    ];
    const r = await connection.getMultipleAccountsInfoAndContext(keys.map(pub), {
        minContextSlot: first.context.slot,
    });
    const capture: Capture = {
        slot: r.context.slot,
        accounts: Object.fromEntries(keys.map((k, i) => [k, r.value[i] ? convert(r.value[i]!) : null])),
    };
    if (!Number.isSafeInteger(capture.slot) || capture.slot < minContextSlot)
        throw Error("Stale pool state");
    return capture;
}
