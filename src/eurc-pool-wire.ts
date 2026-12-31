import { createHash } from "node:crypto";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { rustProgramAddress } from "./address-kernel.ts";
import { marketTokenProgram } from "./market-token.ts";
import { legacyAddresses, associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
export const whirlpoolProgram = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const pools = [
    "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    "ArisQNcbjXPJD7RgPRvysatX3xcfHPTbcTkfD8kDoZ9i",
];
const mints = [
    "So11111111111111111111111111111111111111112",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
];
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const pub = (s: string) => new PublicKey(s);
type Account = {
    data: [
        string,
        string
    ];
    owner: string;
    executable: boolean;
    lamports: number | string;
};
type Capture = {
    slot: number;
    accounts: Record<string, Account | null>;
};
const bytes = (a: Account) => Buffer.from(a.data[0], "base64");
const arrayDisc = (name: string) => createHash("sha256").update("account:" + name).digest().subarray(0, 8);
const dynamicTickDisc = arrayDisc("DynamicTickArray");
const fixedTickDisc = arrayDisc("TickArray");
export function canonicalWhirlpoolTicks(input: Buffer): Buffer {
    if (!input.subarray(0, 8).equals(dynamicTickDisc))
        return input;
    if (input.length < 148 || input.length > 10004 || input.subarray(55, 60).some(v => v !== 0))
        throw Error("Invalid dynamic tick array header");
    const fixed = Buffer.alloc(9988);
    fixedTickDisc.copy(fixed);
    input.copy(fixed, 8, 8, 12);
    input.copy(fixed, 9956, 12, 44);
    let pos = 60;
    for (let i = 0; i < 88; i++) {
        const initialized = (input[44 + (i >> 3)] >> (i & 7)) & 1;
        const length = initialized ? 113 : 1;
        if (input[pos] !== initialized || pos + length > input.length)
            throw Error("Dynamic tick array bitmap and payload disagree");
        input.copy(fixed, 12 + 113 * i, pos, pos + length);
        pos += length;
    }
    if (pos !== input.length)
        throw Error("Unexpected trailing dynamic tick data");
    return fixed;
}
const whirlAddresses = new Map<string, readonly [
    string,
    number
]>();
function whirlAddress(seeds: Buffer[]): readonly [
    string,
    number
] {
    if (legacyAddresses) {
        const [address, bump] = PublicKey.findProgramAddressSync(seeds, whirlpoolProgram);
        return [address.toBase58(), bump];
    }
    const key = seeds.map(s => s.toString("hex")).join("/");
    const known = whirlAddresses.get(key);
    if (known)
        return known;
    const [address, bump] = rustProgramAddress(seeds, whirlpoolProgram);
    const result = [String(address), bump] as const;
    if (whirlAddresses.size >= 256)
        whirlAddresses.delete(whirlAddresses.keys().next().value!);
    whirlAddresses.set(key, result);
    return result;
}
const pda = (seeds: Buffer[]) => whirlAddress(seeds)[0];
export function sparseWhirlpoolTicks(address: string, pool: string, start: number) {
    if (pool !== "EbGwM46wxy7EYuwhYrLN1UQPpG15FoEamQvzdMPJLwP6" ||
        !Number.isSafeInteger(start) || start < -(2 ** 31) || start >= 2 ** 31 ||
        pda([Buffer.from("tick_array"), pub(pool).toBuffer(), Buffer.from(String(start))]) !== address)
        throw Error("Unverified sparse tick address");
    const fixed = Buffer.alloc(9988);
    fixedTickDisc.copy(fixed);
    fixed.writeInt32LE(start, 8);
    pub(pool).toBuffer().copy(fixed, 9956);
    return fixed;
}
function pathKeys(i: number, a: Account, payer: PublicKey) {
    return fixedPoolKeys(pools[i], mints[i], mints[i + 1], true, a, payer);
}
export function fixedPoolKeys(address: string, mintA: string, mintB: string, aToB: boolean, a: Account, payer: PublicKey) {
    const b = bytes(a), pool = pub(address), key = (off: number) => String(new PublicKey(b.subarray(off, off + 32)));
    const spacing = b.readUInt16LE(41);
    if (a.owner !== String(whirlpoolProgram) ||
        b.length !== 653 ||
        !b
            .subarray(0, 8)
            .equals(createHash("sha256")
            .update("account:Whirlpool")
            .digest()
            .subarray(0, 8)) ||
        !spacing ||
        b.readUInt16LE(43) !== spacing ||
        a.executable ||
        key(101) !== mintA ||
        key(181) !== mintB)
        throw Error("Pool identity mismatch");
    const [computed, bump] = whirlAddress([
        Buffer.from("whirlpool"),
        b.subarray(8, 40),
        pub(mintA).toBuffer(),
        pub(mintB).toBuffer(),
        b.subarray(43, 45),
    ]);
    if (computed !== address || bump !== b[40])
        throw Error("Pool PDA mismatch");
    const width = 88 * spacing, start = Math.floor((b.readInt32LE(81) + (aToB ? 0 : spacing)) / width) * width;
    const ticks = [0, 1, 2].map((n) => pda([
        Buffer.from("tick_array"),
        pool.toBuffer(),
        Buffer.from(String(start + (aToB ? -1 : 1) * width * n)),
    ]));
    return [
        String(marketTokenProgram(mintA)),
        String(marketTokenProgram(mintB)),
        memo,
        String(payer),
        String(pool),
        mintA,
        mintB,
        String(getAssociatedTokenAddressSync(pub(mintA), payer)),
        key(133),
        String(getAssociatedTokenAddressSync(pub(mintB), payer)),
        key(213),
        ...ticks,
        pda([Buffer.from("oracle"), pool.toBuffer()]),
    ];
}
function exactOutputSwap(current: Capture, payer: PublicKey, i: number, output: bigint, maximumInput: bigint) {
    if (![0, 1].includes(i) ||
        output <= 0n ||
        maximumInput <= 0n ||
        output >= 2n ** 64n ||
        maximumInput >= 2n ** 64n)
        throw Error("Invalid exact-output request");
    return boundedSwap(pathKeys(i, current.accounts[pools[i]]!, payer), true, false, output, maximumInput);
}
export function boundedSwap(addresses: string[], aToB: boolean, exactInput: boolean, amount: bigint, bound: bigint) {
    if (addresses.length !== 15 || amount <= 0n || bound <= 0n || amount >= 2n ** 64n || bound >= 2n ** 64n)
        throw Error("Invalid bounded Whirlpool swap");
    const keys = addresses.map((s, n) => ({
        pubkey: pub(s),
        isSigner: n === 3,
        isWritable: [4, 7, 8, 9, 10, 11, 12, 13, 14].includes(n),
    }));
    const data = Buffer.alloc(43);
    createHash("sha256").update("global:swap_v2").digest().copy(data, 0, 0, 8);
    data.writeBigUInt64LE(amount, 8);
    data.writeBigUInt64LE(bound, 16);
    if (exactInput) {
        const limit = aToB ? 4295048016n : 79226673515401279992447579055n;
        data.writeBigUInt64LE(BigInt.asUintN(64, limit), 24);
        data.writeBigUInt64LE(limit >> 64n, 32);
    }
    data[40] = Number(exactInput);
    data[41] = Number(aToB);
    return new TransactionInstruction({
        programId: whirlpoolProgram,
        keys,
        data,
    });
}
export { pools, mints, pathKeys, exactOutputSwap, bytes, pub };
export const twoHopDisc = Buffer.from([186, 143, 209, 29, 254, 2, 194, 117]);
export const twoHopWritable = [0, 1, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22];
export function boundedTwoHop(a: string[], b: string[], forwardA: boolean, forwardB: boolean, exactInput: boolean, amount: bigint, bound: bigint) {
    const x = forwardA ? 0 : 1, y = forwardB ? 0 : 1;
    if (a.length !== 15 || b.length !== 15 || a[6 - x] !== b[5 + y] || a[1 - x] !== b[y] ||
        a[3] !== b[3] || a[2] !== b[2] || a[4] === b[4] || amount <= 0n || bound <= 0n || amount >= 1n << 64n || bound >= 1n << 64n)
        throw Error("Invalid bounded two-hop swap");
    const accounts = [a[4], b[4], a[5 + x], a[6 - x], b[6 - y], a[x], a[1 - x], b[1 - y], a[7 + 2 * x], a[8 + 2 * x],
        a[10 - 2 * x], b[8 + 2 * y], b[10 - 2 * y], b[9 - 2 * y], a[3], ...a.slice(11, 14), ...b.slice(11, 14), a[14], b[14], a[2]];
    const data = Buffer.alloc(60);
    twoHopDisc.copy(data);
    data.writeBigUInt64LE(amount, 8);
    data.writeBigUInt64LE(bound, 16);
    data[24] = Number(exactInput);
    data[25] = Number(forwardA);
    data[26] = Number(forwardB);
    if (exactInput) {
        for (const [offset, forward] of [[27, forwardA], [43, forwardB]] as const) {
            const limit = forward ? 4295048016n : 79226673515401279992447579055n;
            data.writeBigUInt64LE(BigInt.asUintN(64, limit), offset);
            data.writeBigUInt64LE(limit >> 64n, offset + 8);
        }
    }
    return new TransactionInstruction({ programId: whirlpoolProgram, data, keys: accounts.map((k, i) => ({
            pubkey: pub(k), isSigner: i === 14, isWritable: twoHopWritable.includes(i)
        })) });
}
export type { Account, Capture };
