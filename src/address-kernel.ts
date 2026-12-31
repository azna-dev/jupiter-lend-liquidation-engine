import { releaseDigest } from "./release-digests.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
type AddressKernel = {
    memory: WebAssembly.Memory;
    buffer_offset(): number;
    find_bump(seedBytes: number): number;
};
let kernel: AddressKernel | undefined;
export function loadAddressKernel() {
    if (kernel)
        return kernel;
    const bytes = readFileSync(new URL("../config/address-kernel.wasm", import.meta.url));
    if (createHash("sha256").update(bytes).digest("hex") !== releaseDigest("addressWasm"))
        throw Error("Address kernel digest mismatch");
    kernel = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as AddressKernel;
    return kernel;
}
export function rustProgramAddress(seeds: readonly Uint8Array[], program: PublicKey): [
    PublicKey,
    number
] {
    if (seeds.length > 15)
        return PublicKey.findProgramAddressSync([...seeds], program);
    const wasm = loadAddressKernel();
    const buffer = new Uint8Array(wasm.memory.buffer, wasm.buffer_offset(), 512);
    buffer.set(program.toBytes());
    let end = 32;
    for (const seed of seeds) {
        if (seed.length > 32)
            throw new TypeError("Max seed length exceeded");
        buffer.set(seed, end);
        end += seed.length;
    }
    const bump = wasm.find_bump(end - 32);
    if (bump < 0)
        throw Error("Unable to find a viable program address nonce");
    return [new PublicKey(buffer.slice(0, 32)), bump];
}
