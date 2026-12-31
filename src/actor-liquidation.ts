import { releaseDigest } from "./release-digests.ts";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AddressLookupTableAccount, AddressLookupTableProgram, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { marketTokenProgram, verifyMarketMint } from "./market-token.ts";
import { loadAddressKernel, rustProgramAddress } from "./address-kernel.ts";
import type { getLiquidateIx } from "@jup-ag/lend/borrow";
import { associatedTokenAddress } from "./derived-address.ts";
import { sameRow, type CaptureRow } from "./shadow-state.ts";
import type { ReferenceMarket } from "./market-registry.ts";
type Built = Awaited<ReturnType<typeof getLiquidateIx>>;
export type ActorLiquidation = (threshold?: number) => {
    discovery: Built;
    protected: (floor: bigint) => Promise<Built>;
};
type Read = (kind: number, id: number, index: number, dest: number, width: number) => number;
type Kernel = {
    memory: WebAssembly.Memory;
    keys_offset(): number;
    metas_offset(): number;
    fixed_metas(): number;
    initializer(id: number, kind: number, index: number): number;
    getter_input(): number;
    getter_output(): number;
    getter_instructions(count: number): number;
    getter_band(id: number): number;
    output_offset(): number;
    wire_offset(): number;
    plan(id: number, lo: bigint, hi: bigint, override: number, tick: number): number;
    encode(amount: bigint, lo: bigint, hi: bigint, groups: number): number;
};
const vault = new PublicKey("jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi"), liquidityProgram = new PublicKey("jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC");
const oracleProgram = new PublicKey("jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc");
const addresses = new Map<string, Buffer>();
function pda(program: PublicKey, seed: string, ...parts: Buffer[]) {
    const key = [String(program), seed, ...parts.map(p => p.toString("hex"))].join("/");
    let bytes = addresses.get(key);
    if (!bytes) {
        bytes = rustProgramAddress([Buffer.from(seed), ...parts], program)[0].toBuffer();
        if (addresses.size >= 512)
            addresses.delete(addresses.keys().next().value!);
        addresses.set(key, bytes);
    }
    return new PublicKey(bytes);
}
function numberSeed(value: number, width: number) {
    const b = Buffer.alloc(width);
    b.writeUIntLE(value, 0, width);
    return b;
}
const mask = (1n << 64n) - 1n;
let wasm: Kernel | undefined, reader: Read | undefined;
function kernel() {
    if (wasm)
        return wasm;
    const bytes = readFileSync(new URL("../config/actor-liquidation.wasm", import.meta.url));
    if (createHash("sha256").update(bytes).digest("hex") !== releaseDigest("liquidationWasm"))
        throw Error("Native liquidation module digest mismatch");
    wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), { vault: { read_account(...args: Parameters<Read>) {
                if (!reader)
                    throw Error("No active liquidation bank");
                return reader(...args);
            } } }).exports as unknown as Kernel;
    return wasm;
}
export function prepareLiquidationKernels() {
    loadAddressKernel();
    kernel();
}
export function actorMarketGetter(market: ReferenceMarket, oracleRow: {
    owner: string;
    executable: boolean;
    data: [
        string,
        string
    ];
}) {
    if (oracleRow.executable || oracleRow.owner !== String(oracleProgram) || oracleRow.data[1] !== "base64")
        throw Error("Unqualified actor oracle owner or encoding");
    const raw = Buffer.from(oracleRow.data[0], "base64"), n = market.sources.length;
    if (raw.length !== 279 || n < 1 || n > 4 || market.sources.some(s => !["chainlink", "stakePool"].includes(s.type) || typeof s.invert !== "boolean"))
        throw Error("Unsupported actor oracle layout");
    const k = kernel(), oracle = new PublicKey(market.oracle), col = new PublicKey(market.col), debt = new PublicKey(market.debt);
    const state = pda(vault, "vault_state", numberSeed(market.id, 2)), config = pda(vault, "vault_config", numberSeed(market.id, 2));
    const input = () => Buffer.from(k.memory.buffer, k.getter_input(), 640);
    const out = (width: number) => Buffer.from(new Uint8Array(k.memory.buffer, k.getter_output(), width));
    const scratch = input();
    raw.copy(scratch);
    for (const [i, source] of market.sources.entries()) {
        const offset = 279 + 33 * i;
        new PublicKey(source.address).toBuffer().copy(scratch, offset);
        scratch[offset + 32] = Number(source.invert);
        scratch[571 + i] = source.type === "stakePool" ? 1 : 4;
    }
    const fixed = [oracle, state, config, pda(liquidityProgram, "reserve", col.toBuffer()), pda(liquidityProgram, "reserve", debt.toBuffer())];
    for (const [i, key] of fixed.entries())
        key.toBuffer().copy(scratch, 411 + 32 * i);
    const width = k.getter_instructions(n);
    if (width !== 32 * (n + 1) + 146)
        throw Error("Native oracle source or getter layout mismatch");
    const encoded = out(width);
    let at = 0;
    const instruction = (programId: PublicKey, count: number, size: number) => {
        const keys = Array.from({ length: count }, () => {
            const key = new PublicKey(encoded.subarray(at, at + 32));
            at += 32;
            return { pubkey: key, isSigner: false, isWritable: false };
        });
        const data = encoded.subarray(at, at + size);
        at += size;
        return new TransactionInstruction({ programId, keys, data });
    };
    const instructions = [instruction(oracleProgram, n + 1, 10), instruction(vault, 4, 8)];
    channel("jupiter.actor.native-getter").publish(market.id);
    function valuation(rate: Buffer, prices: Buffer, vaultState: Buffer, vaultConfig: Buffer) {
        if (rate.length !== 16 || prices.length !== 64 || vaultState.length !== 127 || vaultConfig.length !== 219)
            throw Error("Unexpected native getter output width");
        const b = input();
        rate.copy(b);
        prices.copy(b, 16);
        vaultState.copy(b, 80);
        vaultConfig.copy(b, 207);
        oracle.toBuffer().copy(b, 426);
        col.toBuffer().copy(b, 458);
        debt.toBuffer().copy(b, 490);
        if (k.getter_band(market.id) !== 12)
            throw Error("Unsupported native getter valuation");
        const bands = out(12);
        return { topTick: bands.readInt32LE(), liquidationTick: bands.readInt32LE(4), maxTick: bands.readInt32LE(8) };
    }
    return { instructions, valuation };
}
export type LayoutPrediction = {
    market: number;
    rate: string;
    override?: number;
    plan: number[];
    reads: Record<string, CaptureRow | null>;
};
export function matchingLayout(p: LayoutPrediction | undefined, market: number, rate: string, override: number | undefined, rows: Readonly<Record<string, CaptureRow | null>>) {
    return p && p.market === market && p.rate === rate && p.override === override &&
        Object.entries(p.reads).every(([key, row]) => Object.hasOwn(rows, key) && sameRow(row, rows[key]) && row?.space === rows[key]?.space) ? p.plan : undefined;
}
export function actorLiquidation(rows: Readonly<Record<string, CaptureRow | null>>, market: ReferenceMarket, payer: PublicKey, principal: bigint, qualifiedRate: string, missing: (address: string) => void, prediction?: LayoutPrediction, record?: (p: LayoutPrediction) => void): ActorLiquidation {
    const id = market.id, rate = BigInt(qualifiedRate);
    if (rate <= 0n || rate > 10n ** 24n || principal <= 0n || principal > mask)
        throw Error("Invalid native liquidation terms");
    const cached = new Map<string, {
        owner: string;
        bytes: Buffer;
    } | null>();
    function account(key: PublicKey) {
        const address = String(key);
        if (!cached.has(address)) {
            if (!Object.hasOwn(rows, address)) {
                missing(address);
                throw Error("Uncaptured liquidation dependency " + address);
            }
            const row = rows[address];
            if (row && (row.executable || row.data[1] !== "base64"))
                throw Error("Unsupported liquidation account " + address);
            cached.set(address, row ? { owner: row.owner, bytes: Buffer.from(row.data[0], "base64") } : null);
        }
        return cached.get(address)!;
    }
    const vaultConfig = pda(vault, "vault_config", numberSeed(id, 2)), vaultState = pda(vault, "vault_state", numberSeed(id, 2));
    const derive = (kind: number, index: number) => {
        switch (kind) {
            case 0: return vaultState;
            case 1: return vaultConfig;
            case 2: return pda(vault, "branch", numberSeed(id, 2), numberSeed(index >>> 0, 4));
            case 3: return pda(vault, "tick", numberSeed(id, 2), numberSeed((index | 0) + 16383, 4));
            case 4: return pda(vault, "tick_has_debt", numberSeed(id, 2), numberSeed(index, 1));
            default: throw Error("Unknown native account kind");
        }
    };
    let observed: Record<string, CaptureRow | null> | undefined;
    const read = (k: Kernel, kind: number, requested: number, index: number, dest: number, width: number) => {
        if (requested !== id)
            throw Error("Native vault scope changed");
        const key = derive(kind, index), row = account(key);
        if (observed)
            observed[String(key)] = rows[String(key)];
        if (!row)
            return 0;
        if (row.owner !== String(vault) || row.bytes.length !== width)
            throw Error("Unsupported native liquidation account");
        new Uint8Array(k.memory.buffer, dest, width).set(row.bytes);
        return width;
    };
    return override => {
        if (reader || override !== undefined && (!Number.isSafeInteger(override) || Math.abs(override) > 16383))
            throw Error("Invalid native layout invocation");
        const k = kernel();
        let out = matchingLayout(prediction, id, qualifiedRate, override, rows);
        if (!out) {
            let failure: {
                error: unknown;
            } | undefined;
            reader = (...args) => {
                try {
                    return read(k, ...args);
                }
                catch (error) {
                    failure ??= { error };
                    return -1;
                }
            };
            observed = record ? {} : undefined;
            let n: number, reads: typeof observed;
            try {
                n = k.plan(id, rate & mask, rate >> 64n, Number(override !== undefined), override ?? 0);
                reads = observed;
            }
            catch (error) {
                wasm = undefined;
                throw error;
            }
            finally {
                reader = undefined;
                observed = undefined;
            }
            if (failure)
                throw failure.error;
            if (n < 9 || n > 160)
                throw Error("Unqualified native liquidation layout");
            out = Array.from(new Uint32Array(k.memory.buffer, k.output_offset(), n));
            if (reads)
                record!({ market: id, rate: qualifiedRate, override, plan: out, reads });
        }
        const n = out.length;
        const [rawTop, selected, , , initBranch, initTick, nb, nt, na] = out, top = rawTop | 0;
        if (n !== 9 + nb + nt + na)
            throw Error("Invalid native liquidation group boundaries");
        const config = account(vaultConfig)!.bytes;
        const oracle = new PublicKey(config.subarray(26, 58)), supplyToken = new PublicKey(config.subarray(154, 186)), borrowToken = new PublicKey(config.subarray(186, 218));
        if (String(oracle) !== market.oracle || String(supplyToken) !== market.col || String(borrowToken) !== market.debt ||
            !config.subarray(90, 122).equals(liquidityProgram.toBuffer()) || !config.subarray(122, 154).equals(oracleProgram.toBuffer()))
            throw Error("Unqualified vault configuration");
        for (const mint of [supplyToken, borrowToken]) {
            const row = account(mint);
            if (!row)
                throw Error("Missing liquidation mint");
            verifyMarketMint(String(mint), row.owner, row.bytes);
        }
        const metadata = account(pda(vault, "vault_metadata", numberSeed(id, 2)));
        if (!metadata || metadata.owner !== String(vault) || metadata.bytes.length !== 44 ||
            metadata.bytes.subarray(0, 8).toString("hex") !== "f8b1f45d43137539" || metadata.bytes.readUInt16LE(8) !== id)
            throw Error("Invalid liquidation vault metadata");
        const lut = new PublicKey(metadata.bytes.subarray(10, 42)), table = account(lut);
        if (table && table.owner !== String(AddressLookupTableProgram.programId))
            throw Error("Invalid liquidation LUT owner");
        const addressLookupTableAccounts = table ? [new AddressLookupTableAccount({ key: lut, state: AddressLookupTableAccount.deserialize(table.bytes) })] : [];
        const liquidity = pda(liquidityProgram, "liquidity");
        const sources = market.sources.map(s => ({ pubkey: new PublicKey(s.address), isSigner: false, isWritable: false }));
        const remainingAccounts = [...sources];
        for (const [i, value] of out.slice(9).entries()) {
            const kind = i < nb ? 2 : i < nb + nt ? 3 : 4;
            remainingAccounts.push({ pubkey: derive(kind, value), isSigner: false, isWritable: true });
        }
        const counts = [sources.length, nb, nt, na];
        if (!sources.length || sources.length > 255)
            throw Error("Unsupported oracle source count");
        const groups = Buffer.from(counts).readUInt32LE();
        const common = {
            signer: payer, signerTokenAccount: associatedTokenAddress(borrowToken, payer), vaultAdmin: pda(vault, "vault_admin"),
            vaultConfig, vaultState, supplyToken, borrowToken, oracle, tickHasDebt: derive(4, Math.floor((top + 16383) / 2048)),
            newBranch: derive(2, selected), supplyTokenReservesLiquidity: pda(liquidityProgram, "reserve", supplyToken.toBuffer()),
            borrowTokenReservesLiquidity: pda(liquidityProgram, "reserve", borrowToken.toBuffer()),
            vaultSupplyPositionOnLiquidity: pda(liquidityProgram, "user_supply_position", supplyToken.toBuffer(), vaultConfig.toBuffer()),
            vaultBorrowPositionOnLiquidity: pda(liquidityProgram, "user_borrow_position", borrowToken.toBuffer(), vaultConfig.toBuffer()),
            supplyRateModel: pda(liquidityProgram, "rate_model", supplyToken.toBuffer()), borrowRateModel: pda(liquidityProgram, "rate_model", borrowToken.toBuffer()),
            supplyTokenClaimAccount: pda(liquidityProgram, "user_claim", vaultConfig.toBuffer(), supplyToken.toBuffer()),
            borrowTokenClaimAccount: pda(liquidityProgram, "user_claim", vaultConfig.toBuffer(), borrowToken.toBuffer()), liquidity, liquidityProgram,
            vaultSupplyTokenAccount: associatedTokenAddress(supplyToken, liquidity, true),
            vaultBorrowTokenAccount: associatedTokenAddress(borrowToken, liquidity, true), oracleProgram,
            supplyTokenProgram: marketTokenProgram(supplyToken), borrowTokenProgram: marketTokenProgram(borrowToken), systemProgram: SystemProgram.programId,
        };
        const initializers: TransactionInstruction[] = [];
        for (const kind of ["branch", "tick"] as const) {
            if (!(kind === "branch" ? initBranch : initTick))
                continue;
            const branch = kind === "branch";
            if (k.initializer(id, branch ? 0 : 1, branch ? selected : top) !== 18)
                throw Error("Native initializer refused");
            const wire = Buffer.from(new Uint8Array(k.memory.buffer, k.wire_offset(), 18));
            const target = branch ? common.newBranch : derive(3, top);
            initializers.push(new TransactionInstruction({ programId: vault, data: wire.subarray(0, 14),
                keys: [payer, vaultConfig, target, SystemProgram.programId].map((pubkey, i) => ({
                    pubkey, isSigner: !!(wire[14 + i] & 2), isWritable: !!(wire[14 + i] & 1)
                })) }));
        }
        function build(to: PublicKey, floor: bigint): Built {
            if (floor < 0n || floor >= 1n << 128n || k.encode(principal, floor & mask, floor >> 64n, groups) !== 69)
                throw Error("Native liquidation payload refused");
            const wire = Buffer.from(new Uint8Array(k.memory.buffer, k.wire_offset(), 69));
            const a = { ...common, to, toTokenAccount: associatedTokenAddress(supplyToken, to) };
            const slots = [payer, to, a.signerTokenAccount, a.toTokenAccount, vaultConfig, vaultState, oracle, a.newBranch,
                supplyToken, borrowToken, a.supplyTokenReservesLiquidity, a.borrowTokenReservesLiquidity,
                a.vaultSupplyPositionOnLiquidity, a.vaultBorrowPositionOnLiquidity, a.supplyRateModel, a.borrowRateModel,
                a.supplyTokenClaimAccount, liquidity, a.vaultSupplyTokenAccount, a.vaultBorrowTokenAccount,
                a.supplyTokenProgram, liquidityProgram, SystemProgram.programId, ASSOCIATED_TOKEN_PROGRAM_ID, oracleProgram, a.borrowTokenProgram];
            const input = Buffer.from(k.memory.buffer, k.keys_offset(), slots.length * 32);
            for (const [i, key] of slots.entries())
                key.toBuffer().copy(input, i * 32);
            if (k.fixed_metas() !== 26)
                throw Error("Native fixed account layout refused");
            const metas = Buffer.from(new Uint8Array(k.memory.buffer, k.metas_offset(), 26 * 33));
            const keys = Array.from({ length: 26 }, (_, i) => {
                const at = i * 33, role = metas[at + 32];
                return { pubkey: new PublicKey(metas.subarray(at, at + 32)), isSigner: !!(role & 2), isWritable: !!(role & 1) };
            }).concat(remainingAccounts);
            return { accounts: a, remainingAccounts, remainingAccountsIndices: counts, addressLookupTableAddresses: [lut],
                addressLookupTableAccounts, ixs: [...initializers, new TransactionInstruction({ programId: vault, keys, data: wire.subarray(0, 43) })] };
        }
        channel("jupiter.actor.native-liquidation").publish({ market: id, thresholdOverride: override !== undefined });
        let used = false;
        return { discovery: build(PublicKey.default, 0n), protected: async (floor) => {
                if (used || floor <= 0n)
                    throw Error("Expired native layout or invalid collateral floor");
                used = true;
                return build(payer, floor);
            } };
    };
}
