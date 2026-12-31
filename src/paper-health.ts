import { createHash } from "node:crypto";
import BN from "bn.js";
import { decodeVaultAccount } from "./vault-account-decoder.ts";
import type { actorMarketGetter } from "./actor-liquidation.ts";
import { withRequestPurpose } from "./execution-latency.ts";
import { getTickAtRatio, READONLY_SIGNER, getOracleProgramId, getVaultsProgram, } from "@jup-ag/lend/borrow";
import { borrowPda } from "@jup-ag/lend";
import { Connection, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, } from "@solana/web3.js";
const healthPrograms = new WeakMap<Connection, ReturnType<typeof getVaultsProgram>>();
export function healthVaultProgram(connection: Connection) {
    let program = healthPrograms.get(connection);
    if (!program) {
        program = getVaultsProgram({ connection, signer: READONLY_SIGNER, market: "main" });
        healthPrograms.set(connection, program);
    }
    return program;
}
export function liquidationBand(rate: bigint, supply: bigint, borrow: bigint, threshold: number, maxLimit: number) {
    if (rate <= 0n ||
        rate > 10n ** 24n ||
        supply <= 0n ||
        borrow <= 0n ||
        !Number.isInteger(threshold) ||
        !Number.isInteger(maxLimit) ||
        threshold <= 0 ||
        maxLimit < threshold ||
        maxLimit > 1000)
        throw Error("Invalid valuation for liquidation band");
    let debtPerCol = (rate * supply) / borrow;
    if (debtPerCol > 10n ** 26n)
        debtPerCol = 10n ** 26n;
    const ratio = (debtPerCol * (1n << 48n)) / 10n ** 15n;
    const tick = (factor: number) => getTickAtRatio(new BN(String((ratio * BigInt(factor)) / 1000n)));
    return { liquidationTick: tick(threshold), maxTick: tick(maxLimit) };
}
const selector = (label: string) => createHash("sha256").update(label).digest().subarray(0, 8);
export function feedPublication(owner: PublicKey, data: Buffer) {
    if (String(owner) !== "HEvSKofvBgfaexv23kMabbYqxasxU3mQ4ibBMEmJWHny" ||
        data.length !== 248 ||
        !data.subarray(0, 8).equals(selector("account:Transmissions")) ||
        data[8] !== 2 ||
        data.readUInt32LE(148) !== 1 ||
        data.readUInt32LE(152) !== 0)
        return null;
    return {
        layout: "chainlink-store-v2",
        publishedSlot: String(data.readBigUInt64LE(200)),
        publishedUnixSeconds: data.readUInt32LE(208),
    };
}
export async function readLiquidationBand(connection: Connection, id: number, mints: {
    col: string;
    debt: string;
}, oracle: PublicKey, data: Buffer, sources: PublicKey[], minContextSlot: number, spansMs?: Record<string, number>, validatedBlockhash?: string, actorGetter?: ReturnType<typeof actorMarketGetter>) {
    let measured = performance.now();
    const stage = (key: string) => {
        if (!spansMs)
            return;
        const now = performance.now();
        spansMs[key] = now - measured;
        measured = now;
    };
    if (!data.subarray(0, 8).equals(selector("account:Oracle")) ||
        data.length < 10)
        throw Error("Unknown oracle layout");
    const oracleProgram = getOracleProgramId();
    const vault = borrowPda.getVaultsProgramId("main");
    const state = actorGetter?.instructions[1].keys[0].pubkey ?? borrowPda.getVaultState(id, "main");
    const config = actorGetter?.instructions[1].keys[1].pubkey ?? borrowPda.getVaultConfig(id, "main");
    function getter(programId: PublicKey, keys: PublicKey[], data: Buffer) {
        return new TransactionInstruction({
            programId,
            keys: keys.map((pubkey) => ({
                pubkey,
                isWritable: false,
                isSigner: false,
            })),
            data,
        });
    }
    stage("getterPdas");
    const blockhash = validatedBlockhash ?? (await connection.getLatestBlockhash({
        commitment: "confirmed",
        minContextSlot,
    })).blockhash;
    stage("bankBlockhash");
    const message = new TransactionMessage({
        payerKey: READONLY_SIGNER,
        recentBlockhash: blockhash,
        instructions: actorGetter?.instructions ?? [
            getter(oracleProgram, [oracle, ...sources], Buffer.concat([
                selector("global:get_exchange_rate_liquidate"),
                data.subarray(8, 10),
            ])),
            getter(vault, [
                state,
                config,
                borrowPda.getLiquidityReserve(new PublicKey(mints.col), "main"),
                borrowPda.getLiquidityReserve(new PublicKey(mints.debt), "main"),
            ], selector("global:get_exchange_prices")),
        ],
    }).compileToV0Message();
    stage("getterCompile");
    const { context, value: result } = await withRequestPurpose("healthGetters", () => connection.simulateTransaction(new VersionedTransaction(message), {
        commitment: "confirmed",
        sigVerify: false,
        minContextSlot,
        accounts: { encoding: "base64", addresses: [state, config].map(String) },
    }));
    stage("getterSimulation");
    if (result.err)
        throw Error("Valuation views failed " +
            JSON.stringify(result.err) +
            " " +
            String(result.logs?.at(-2)).slice(0, 160));
    function returned(program: PublicKey, expected: number) {
        const prefix = "Program return: " + program + " ";
        const lines = result.logs?.filter((line) => line.startsWith(prefix)) ?? [];
        if (lines.length !== 1)
            throw Error("Missing or ambiguous getter result for " + program);
        const bytes = Buffer.from(lines[0].slice(prefix.length), "base64");
        if (bytes.length !== expected)
            throw Error("Unexpected getter return width: " + bytes.length + " for " + program);
        return bytes;
    }
    const uint128 = (b: Buffer, i = 0) => b.readBigUInt64LE(i) + (b.readBigUInt64LE(i + 8) << 64n);
    const rateBytes = returned(oracleProgram, 16);
    const rate = uint128(rateBytes);
    const values = returned(vault, 64);
    const supply = uint128(values, 32), borrow = uint128(values, 48);
    function post(i: number) {
        const a = result.accounts?.[i];
        if (!a || a.executable || a.owner !== String(vault) || a.data?.[1] !== "base64")
            throw Error("Missing getter bank snapshot");
        return Buffer.from(a.data[0], "base64");
    }
    function referenceValuation() {
        const s = decodeVaultAccount("vaultState", post(0)), c = decodeVaultAccount("vaultConfig", post(1));
        if (c.vaultId !== id || s.vaultId !== id || String(c.oracle) !== String(oracle) ||
            String(c.supplyToken) !== mints.col || String(c.borrowToken) !== mints.debt || !Number.isInteger(s.topmostTick))
            throw Error("Valuation view context changed");
        return { topTick: s.topmostTick as number, ...liquidationBand(rate, supply, borrow, c.liquidationThreshold, c.liquidationMaxLimit) };
    }
    if (actorGetter && (context.slot !== minContextSlot || result.returnData?.programId !== String(vault) ||
        result.returnData.data[1] !== "base64" || result.returnData.data[0] !== values.toString("base64")))
        throw Error("Native getter bank or return authority changed");
    const { topTick, ...band } = actorGetter ? actorGetter.valuation(rateBytes, values, post(0), post(1)) : referenceValuation();
    stage("getterValidation");
    return {
        slot: context.slot,
        viewFeePayer: String(READONLY_SIGNER),
        rate: String(rate),
        supplyExchangePrice: String(supply),
        borrowExchangePrice: String(borrow),
        topTick,
        ...band,
        distanceToThresholdTicks: band.liquidationTick - topTick,
        classification: topTick <= band.liquidationTick
            ? "below-or-at-threshold"
            : topTick <= band.maxTick
                ? "inside-liquidation-band"
                : "above-absorption-limit",
        sources: sources.map(String),
        compute: result.unitsConsumed,
    };
}
