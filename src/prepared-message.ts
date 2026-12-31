import * as kit from "@solana/kit";
import { twoHopDisc } from "./eurc-pool-wire.ts";
const decoder = kit.getCompiledTransactionMessageDecoder();
const vault = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi";
const whirlpool = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
function demand(ok: unknown, message: string): asserts ok { if (!ok)
    throw Error(message); }
function decode(bytes: Uint8Array) {
    demand(bytes.length <= 4032, "Message exceeds scoped v1 capacity");
    const [m, end] = decoder.read(bytes, 0);
    demand(end === bytes.length && m.version === 1 && m.header.numSignerAccounts === 1 &&
        m.header.numReadonlySignerAccounts === 0 && m.configMask === 15, "Unsupported message envelope");
    return m;
}
export type PreparedTerms = {
    blockhash: string;
    collateralPerDebt: bigint | null;
    swaps: readonly {
        amount: bigint;
        threshold: bigint;
    }[];
    reserveUnits: bigint;
};
export function prepareMessageChecker(reviewed: Uint8Array) {
    const template = Buffer.from(reviewed);
    const baseline = decode(template);
    const lifetime = 8;
    const hashEncoder = kit.getBase58Encoder();
    demand(template.subarray(lifetime, lifetime + 32).equals(Buffer.from(hashEncoder.encode(baseline.lifetimeToken!))), "Unexpected v1 lifetime position");
    const structural = Buffer.from(template);
    structural.fill(0, lifetime, lifetime + 32);
    const swaps: number[] = [];
    let floor: number | undefined, reserve: number | undefined;
    let cursor = template.length;
    for (let i = baseline.instructionPayloads.length - 1; i >= 0; i--) {
        const ix = baseline.instructionPayloads[i], header = baseline.instructionHeaders[i];
        const program = baseline.staticAccounts[header.programAccountIndex];
        const data = Buffer.from(ix.instructionData);
        cursor -= data.length;
        demand(template.subarray(cursor, cursor + data.length).equals(data), "Unexpected v1 payload position");
        const disc = data.toString("hex", 0, 8);
        if (i === baseline.numInstructions - 1) {
            demand(program === token && data.length === 10 && data[0] === 12 && data[9] === 6, "Missing final reserve transfer");
            reserve = cursor + 1;
            structural.fill(0, reserve, reserve + 8);
        }
        else if (program === vault && disc === "dfb3e27d302e274a" && data.length === 43) {
            demand(floor === undefined, "Duplicate collateral floor");
            floor = cursor + 16;
            structural.fill(0, floor, floor + 16);
        }
        else if (program === whirlpool && (disc === "2b04ed0b1ac91e62" && data.length === 43 || data.subarray(0, 8).equals(twoHopDisc))) {
            if (data.subarray(0, 8).equals(twoHopDisc)) {
                const indices = ix.instructionAccountIndices;
                demand(indices.length === 24 && data.length === 60 && data[24] <= 1 && data[25] === 0 && data[26] === 1 && data[59] === 0 &&
                    baseline.staticAccounts[indices[0]] === "DtYKbQELgMZ3ihFUrCcCs9gy4djcUuhwgR7UpxVpP2Tg" &&
                    baseline.staticAccounts[indices[1]] === "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", "Unreviewed two-hop layout");
            }
            swaps.push(cursor + 8);
            structural.fill(0, cursor + 8, cursor + 24);
        }
        cursor -= ix.instructionAccountIndices.length;
    }
    demand(reserve !== undefined && cursor >= lifetime + 32, "Incomplete protected v1 message");
    swaps.reverse();
    const reserveOffset = reserve;
    const check = (bytes: Uint8Array, terms: PreparedTerms) => {
        demand(bytes.length === template.length, "Changed message length");
        const expected = Buffer.from(template);
        const hash = hashEncoder.encode(terms.blockhash);
        demand(hash.length === 32, "Invalid blockhash");
        expected.set(hash, lifetime);
        demand((floor === undefined) === (terms.collateralPerDebt === null) && swaps.length === terms.swaps.length, "Missing economic term");
        if (floor !== undefined) {
            const value = terms.collateralPerDebt!;
            demand(value > 0n && value < 1n << 128n, "Invalid collateral floor");
            expected.writeBigUInt64LE(BigInt.asUintN(64, value), floor);
            expected.writeBigUInt64LE(value >> 64n, floor + 8);
        }
        for (const [i, offset] of swaps.entries()) {
            const leg = terms.swaps[i];
            demand(leg.amount > 0n && leg.threshold > 0n, "Invalid pool quote bounds");
            expected.writeBigUInt64LE(leg.amount, offset);
            expected.writeBigUInt64LE(leg.threshold, offset + 8);
        }
        demand(terms.reserveUnits > 0n, "Invalid reserve sweep");
        expected.writeBigUInt64LE(terms.reserveUnits, reserveOffset);
        demand(expected.equals(bytes), "Compiled wire differs from reviewed message and issued terms");
    };
    return Object.assign(check, { structuralBytes: () => Buffer.from(structural),
        resources: kit.decompileTransactionConfig(baseline.configMask, baseline.configValues) });
}
