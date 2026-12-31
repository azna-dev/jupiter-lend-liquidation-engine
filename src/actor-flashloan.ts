import { releaseDigest } from "./release-digests.ts";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import BN from "bn.js";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { marketTokenProgram, verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { associatedTokenAddress } from "./derived-address.ts";
import { monitoredMarket } from "./market-registry.ts";
import type { CaptureRow } from "./shadow-state.ts";
const program = new PublicKey("jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS");
const adminAddress = "ALXWtv2P4GqH1B7Lq731joag52yRBRqmHV4naiXPTYWL";
type Kernel = {
    memory: WebAssembly.Memory;
    buffer_offset(): number;
    build_flash(market: number): number;
};
export type ActorFlashloan = (mint: PublicKey, amount: bigint) => ReturnType<typeof buildActorFlashloan>;
let kernel: Kernel | undefined;
const flashProfileByMint = new Map([1, 3, 51, 37, 6, 28, 57].map(id => [monitoredMarket(id).debt, id]));
function load() {
    if (kernel)
        return kernel;
    const bytes = readFileSync(new URL("../config/actor-flash.wasm", import.meta.url));
    if (createHash("sha256").update(bytes).digest("hex") !== releaseDigest("flashWasm"))
        throw Error("Native flash module digest mismatch");
    kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Kernel;
    return kernel;
}
export function prepareFlashKernel() {
    load();
}
export function buildActorFlashloan(rows: Readonly<Record<string, CaptureRow | null>>, market: number, payer: PublicKey, mint: PublicKey, amount: bigint) {
    if (!Number.isSafeInteger(market) || market < 1 || market > 255 || amount <= 0n || amount >= 1n << 64n)
        throw Error("Invalid native flash market or principal");
    const debt = monitoredMarket(market).debt;
    const profile = flashProfileByMint.get(debt);
    if (profile === undefined || debt !== mint.toBase58())
        throw Error("Unsupported native flash market or debt mint");
    const ata = associatedTokenAddress(mint, payer);
    const read = (key: string, owner: string, length?: number) => {
        const row = rows[key];
        if (!row || row.executable || row.owner !== owner || row.data[1] !== "base64")
            throw Error("Unqualified native flash account " + key);
        const b = Buffer.from(row.data[0], "base64");
        if (length !== undefined && b.length !== length)
            throw Error("Unsupported native flash account layout " + key);
        return b;
    };
    const admin = read(adminAddress, String(program), 93);
    const tokenProgram = marketTokenProgram(mint), owner = String(tokenProgram);
    verifyMarketMint(debt, owner, read(debt, owner));
    const holder = read(String(ata), owner);
    verifyMarketTokenAccount(debt, owner, holder);
    if (!holder.subarray(32, 64).equals(payer.toBuffer()))
        throw Error("Invalid native flash actor account");
    const wasm = load(), buf = Buffer.from(wasm.memory.buffer, wasm.buffer_offset(), 768);
    payer.toBuffer().copy(buf, 0);
    ata.toBuffer().copy(buf, 32);
    mint.toBuffer().copy(buf, 64);
    tokenProgram.toBuffer().copy(buf, 96);
    admin.copy(buf, 128);
    buf.writeBigUInt64LE(amount, 221);
    if (wasm.build_flash(profile) !== 502)
        throw Error("Unsupported native flash market, admin state or amount");
    const keys = Array.from({ length: 14 }, (_, i) => {
        const at = 40 + 33 * i, role = buf[at + 32];
        return { pubkey: new PublicKey(buf.subarray(at, at + 32)), isSigner: Boolean(role & 2), isWritable: Boolean(role & 1) };
    });
    const instruction = (index: number) => new TransactionInstruction({
        programId: program, keys: keys.map(k => ({ ...k })), data: Buffer.from(buf.subarray(index, index + 16)),
    });
    const completed = channel("jupiter.actor.native-flash");
    if (completed.hasSubscribers)
        completed.publish({ market, principal: String(amount) });
    return { borrowIx: instruction(8), paybackIx: instruction(24), feeAmount: new BN(buf.readBigUInt64LE().toString()),
        setupIxs: [] as TransactionInstruction[], cleanupIxs: [] as TransactionInstruction[] };
}
