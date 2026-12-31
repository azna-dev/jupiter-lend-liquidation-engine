import { createHash } from "node:crypto";
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { associatedTokenAddress } from "./derived-address.ts";
import { marketTokenProgram, usdgMint, verifyMarketMint, verifyMarketTokenAccount } from "./market-token.ts";
import { boundedSwap, fixedPoolKeys, whirlpoolProgram, type Capture } from "./eurc-pool-wire.ts";
export const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const MANIFEST = "MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms";
export const ORCA = String(whirlpoolProgram);
export const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const U64_MAX = (1n << 64n) - 1n;
const key = (value: string) => new PublicKey(value);
const at = (b: Buffer, i: number) => String(new PublicKey(b.subarray(i, i + 32)));
const disc = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8);
function pda(program: string, ...seeds: Buffer[]) {
    return String(PublicKey.findProgramAddressSync(seeds, key(program))[0]);
}
const bytes = (s: string) => key(s).toBuffer();
const meta = (address: string, isWritable = false, isSigner = false): AccountMeta => ({ pubkey: key(address), isSigner, isWritable });
export type VenuePool = {
    address: string;
    program: string;
    mintA: string;
    mintB: string;
};
export type RepaymentTemplate = {
    pool: VenuePool;
    sourceMint: string;
    destinationMint: string;
    slot: number;
    requestedOutOffset: number;
    maximumInOffset: number;
    instruction: TransactionInstruction;
};
export function requireAmount(amount: bigint) {
    if (amount <= 0n || amount > U64_MAX)
        throw Error("Swap quantity exceeds positive u64");
}
function get(bank: Capture, address: string, owner: string) {
    const row = bank.accounts[address];
    if (!row || row.executable || row.owner !== owner || row.data[1] !== "base64")
        throw Error("Missing or wrong-owner venue account " + address);
    return Buffer.from(row.data[0], "base64");
}
function checkDisc(b: Buffer, name: string) {
    if (!b.subarray(0, 8).equals(disc("account:" + name)))
        throw Error("Invalid venue account " + name);
}
export function venueClock(bank: Capture) {
    const b = get(bank, CLOCK, "Sysvar1111111111111111111111111111111111111");
    if (b.length !== 40 || !Number.isSafeInteger(bank.slot) || bank.slot <= 0 || b.readBigUInt64LE() !== BigInt(bank.slot))
        throw Error("Venue snapshot Clock differs from its bank");
    return b;
}
export function discoverVenuePools(bank: Capture, allowedMints: ReadonlySet<string>): VenuePool[] {
    const pools: VenuePool[] = [];
    for (const [address, row] of Object.entries(bank.accounts)) {
        if (!row || row.executable || ![ORCA, MANIFEST, DLMM].includes(row.owner))
            continue;
        const b = get(bank, address, row.owner);
        let mintA: string, mintB: string;
        if (row.owner === MANIFEST && b.length >= 256 && b.readBigUInt64LE() === 4859840929024028656n) {
            if (b[8] !== 0 || b.readUInt32LE(152) + 256 !== b.length || (b.length - 256) % 80 !== 0)
                continue;
            mintA = at(b, 16);
            mintB = at(b, 48);
        }
        else if (row.owner === DLMM && b.length === 904 && b.subarray(0, 8).equals(disc("account:LbPair"))) {
            if (b[82] !== 0 || !b.readUInt16LE(80))
                continue;
            mintA = at(b, 88);
            mintB = at(b, 120);
        }
        else if (row.owner === ORCA && b.length === 653 && b.subarray(0, 8).equals(disc("account:Whirlpool"))) {
            mintA = at(b, 101);
            mintB = at(b, 181);
        }
        else
            continue;
        if (mintA !== mintB && allowedMints.has(mintA) && allowedMints.has(mintB))
            pools.push({ address, program: row.owner, mintA, mintB });
    }
    return pools.sort((a, b) => a.address.localeCompare(b.address));
}
function checkTokens(bank: Capture, pool: VenuePool, vaultA: string, vaultB: string, selfOwned: boolean) {
    for (const [mint, vault] of [[pool.mintA, vaultA], [pool.mintB, vaultB]]) {
        const token = String(marketTokenProgram(mint));
        verifyMarketMint(mint, token, get(bank, mint, token));
        const b = get(bank, vault, token);
        verifyMarketTokenAccount(mint, token, b);
        if (at(b, 32) !== (selfOwned ? vault : pool.address) || b.readUInt32LE(72) !== 0 || b.readUInt32LE(129) !== 0)
            throw Error("Unexpected venue vault authority");
    }
}
export function binKey(pool: string, index: number) {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(BigInt(index));
    return pda(DLMM, Buffer.from("bin_array"), bytes(pool), b);
}
export function venueDependencies(pool: VenuePool, b: Buffer, signer: PublicKey, aToB: boolean): string[] {
    if (pool.program === DLMM) {
        const index = Math.floor(b.readInt32LE(76) / 70);
        return [at(b, 152), at(b, 184), at(b, 552), pda(DLMM, Buffer.from("bitmap"), bytes(pool.address)),
            ...[0, 1, 2].map(n => binKey(pool.address, index + (aToB ? -n : n)))];
    }
    if (pool.program === MANIFEST) {
        const output = aToB ? pool.mintB : pool.mintA;
        return [at(b, 80), at(b, 112), pda(MANIFEST, Buffer.from("global"), bytes(output)),
            pda(MANIFEST, Buffer.from("global-vault"), bytes(output))];
    }
    if (pool.program !== ORCA)
        throw Error("Unknown venue");
    const keys = fixedPoolKeys(pool.address, pool.mintA, pool.mintB, aToB, { owner: ORCA, executable: false, lamports: 1, data: [b.toString("base64"), "base64"] }, signer);
    return [keys[8], keys[10], ...keys.slice(11)];
}
function dlmmMetas(bank: Capture, p: VenuePool, signer: PublicKey, aToB: boolean, b: Buffer) {
    const [x, y, oracle, bitmap, ...bins] = venueDependencies(p, b, signer, aToB);
    if (b.length !== 904 || b[82] !== 0 || at(b, 88) !== p.mintA || at(b, 120) !== p.mintB ||
        x !== pda(DLMM, bytes(p.address), bytes(p.mintA)) || y !== pda(DLMM, bytes(p.address), bytes(p.mintB)) ||
        oracle !== pda(DLMM, Buffer.from("oracle"), bytes(p.address)))
        throw Error("DLMM pair identity");
    checkDisc(b, "LbPair");
    checkDisc(get(bank, oracle, DLMM), "Oracle");
    const mintSeeds = [bytes(p.mintA), bytes(p.mintB)].sort(Buffer.compare);
    const seeds: Buffer[][] = [];
    if (b[75] === 0)
        seeds.push([...mintSeeds, b.subarray(73, 75), ...(b[83] === 1 ? [b.subarray(84, 86)] : [])]);
    if (b[75] === 2)
        seeds.push([bytes("MFGQxwAmB91SwuYX36okv2Qmdc9aMuHTwWGUrp4AtB1"), ...mintSeeds]);
    if (b[75] === 3) {
        for (const index of [0, 49]) {
            const seed = Buffer.alloc(2);
            seed.writeUInt16LE(index);
            seeds.push([bytes(pda(DLMM, Buffer.from("preset_parameter2"), seed)), ...mintSeeds]);
        }
    }
    if (b[83] > 1 || b.readUInt16LE(73) !== b.readUInt16LE(80) || !seeds.some(s => {
        const [address, bump] = PublicKey.findProgramAddressSync(s, key(DLMM));
        return String(address) === p.address && bump === b[72];
    }))
        throw Error("Unreviewed DLMM pair seeds");
    checkTokens(bank, p, x, y, false);
    if (!(bitmap in bank.accounts))
        throw Error("Unknown DLMM bitmap");
    if (bank.accounts[bitmap]) {
        const ext = get(bank, bitmap, DLMM);
        checkDisc(ext, "BinArrayBitmapExtension");
        if (at(ext, 8) !== p.address)
            throw Error("DLMM bitmap belongs to another pool");
    }
    const available = bins.filter((address, n) => {
        if (!(address in bank.accounts))
            throw Error("Missing captured DLMM range");
        if (bank.accounts[address] === null)
            return false;
        const bin = get(bank, address, DLMM);
        checkDisc(bin, "BinArray");
        const index = Math.floor(b.readInt32LE(76) / 70) + (aToB ? -n : n);
        if (bin.length !== 10136 || bin.readBigInt64LE(8) !== BigInt(index) || at(bin, 24) !== p.address)
            throw Error("DLMM bin identity");
        return true;
    });
    if (!available.length)
        throw Error("No captured DLMM bin arrays");
    const wallet = (m: string) => String(associatedTokenAddress(key(m), signer));
    return [meta(p.address, true), bank.accounts[bitmap] ? meta(bitmap, true) : meta(DLMM),
        meta(x, true), meta(y, true), meta(wallet(aToB ? p.mintA : p.mintB), true), meta(wallet(aToB ? p.mintB : p.mintA), true),
        meta(p.mintA), meta(p.mintB), meta(oracle, true), meta(DLMM), meta(String(signer), false, true),
        meta(String(marketTokenProgram(p.mintA))), meta(String(marketTokenProgram(p.mintB))), meta(MEMO),
        meta(pda(DLMM, Buffer.from("__event_authority"))), meta(DLMM), ...available.map(a => meta(a, true))];
}
function manifestMetas(bank: Capture, p: VenuePool, signer: PublicKey, aToB: boolean, b: Buffer) {
    const [x, y, global, vault] = venueDependencies(p, b, signer, aToB);
    if (b.length < 256 || b.readBigUInt64LE() !== 4859840929024028656n || b[8] !== 0 ||
        b.readUInt32LE(152) + 256 !== b.length || (b.length - 256) % 80 !== 0 || at(b, 16) !== p.mintA || at(b, 48) !== p.mintB ||
        x !== pda(MANIFEST, Buffer.from("vault"), bytes(p.address), bytes(p.mintA)) ||
        y !== pda(MANIFEST, Buffer.from("vault"), bytes(p.address), bytes(p.mintB)))
        throw Error("Manifest market identity");
    checkTokens(bank, p, x, y, true);
    const keys = [meta(String(signer), true, true), meta(p.address, true), meta(String(SystemProgram.programId)),
        meta(String(associatedTokenAddress(key(p.mintA), signer)), true), meta(String(associatedTokenAddress(key(p.mintB), signer)), true),
        meta(x, true), meta(y, true), meta(String(marketTokenProgram(p.mintA))), meta(p.mintA),
        meta(String(marketTokenProgram(p.mintB))), meta(p.mintB)];
    if (!(global in bank.accounts) || !(vault in bank.accounts))
        throw Error("Unknown Manifest global liquidity");
    if (bank.accounts[global] || bank.accounts[vault]) {
        const mint = aToB ? p.mintB : p.mintA, token = String(marketTokenProgram(mint));
        const g = get(bank, global, MANIFEST), v = get(bank, vault, token);
        if (g.readBigUInt64LE() !== 10787423733276977665n || at(g, 8) !== mint || at(g, 40) !== vault || at(v, 32) !== vault)
            throw Error("Manifest global vault identity");
        verifyMarketTokenAccount(mint, token, v);
        keys.push(meta(global, true), meta(vault, true));
    }
    return keys;
}
export function venueTemplate(bank: Capture, pool: VenuePool, signer: PublicKey, sourceMint: string): RepaymentTemplate {
    venueClock(bank);
    const aToB = sourceMint === pool.mintA, destinationMint = aToB ? pool.mintB : pool.mintA;
    if ((!aToB && sourceMint !== pool.mintB) || pool.mintA === pool.mintB)
        throw Error("Invalid venue direction");
    const b = get(bank, pool.address, pool.program);
    let instruction: TransactionInstruction, maximumInOffset: number, requestedOutOffset: number;
    if (pool.program === ORCA) {
        const keys = fixedPoolKeys(pool.address, pool.mintA, pool.mintB, aToB, bank.accounts[pool.address]!, signer);
        checkTokens(bank, pool, keys[8], keys[10], false);
        instruction = boundedSwap(keys, aToB, false, 1n, 1n);
        requestedOutOffset = 8;
        maximumInOffset = 16;
    }
    else if (pool.program === DLMM) {
        const extended = pool.mintA === usdgMint || pool.mintB === usdgMint;
        const data = Buffer.alloc(extended ? 32 : 28);
        disc("global:swap_exact_out2").copy(data);
        if (extended) {
            data.writeUInt32LE(2, 24);
            data[30] = 1;
        }
        instruction = new TransactionInstruction({ programId: key(DLMM), keys: dlmmMetas(bank, pool, signer, aToB, b), data });
        maximumInOffset = 8;
        requestedOutOffset = 16;
    }
    else if (pool.program === MANIFEST) {
        const data = Buffer.alloc(19);
        data[0] = 4;
        data[17] = Number(aToB);
        instruction = new TransactionInstruction({ programId: key(MANIFEST), keys: manifestMetas(bank, pool, signer, aToB, b), data });
        maximumInOffset = 1;
        requestedOutOffset = 9;
    }
    else
        throw Error("Unreviewed venue program");
    return { pool, slot: bank.slot, sourceMint, destinationMint, requestedOutOffset, maximumInOffset, instruction };
}
export function boundedVenueSwap(t: RepaymentTemplate, out: bigint, maxIn: bigint) {
    requireAmount(out);
    requireAmount(maxIn);
    const data = Buffer.from(t.instruction.data);
    data.writeBigUInt64LE(out, t.requestedOutOffset);
    data.writeBigUInt64LE(maxIn, t.maximumInOffset);
    return new TransactionInstruction({ programId: t.instruction.programId, keys: t.instruction.keys.map(k => ({ ...k })), data });
}
