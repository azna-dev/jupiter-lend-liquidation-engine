import { PublicKey } from "@solana/web3.js";
import { ACCOUNT_SIZE, ExtensionType, getAccountLen, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
export const usdgMint = "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH";
const usdKey = new PublicKey(usdgMint);
const usdgAtaBytes = getAccountLen([ExtensionType.TransferFeeAmount, ExtensionType.TransferHookAccount, ExtensionType.ImmutableOwner]);
export const marketAtaBytes = (mint: string) => mint === usdgMint ? usdgAtaBytes : ACCOUNT_SIZE;
export function marketTokenProgram(mint: PublicKey | string) {
    return (typeof mint === "string" ? mint === usdgMint : mint.equals(usdKey)) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
}
function extensions(raw: Buffer, kind: 1 | 2) {
    if (raw.length < 166 || raw[165] !== kind || kind === 1 && raw.subarray(82, 165).some(x => x !== 0))
        throw Error("Invalid USDG Token-2022 base layout");
    const fields = new Map<number, Buffer>();
    for (let pos = 166; pos < raw.length;) {
        if (raw.length - pos < 4)
            throw Error("Truncated USDG extension");
        const id = raw.readUInt16LE(pos), size = raw.readUInt16LE(pos + 2);
        pos += 4;
        if (!id || fields.has(id) || pos + size > raw.length)
            throw Error("Invalid USDG extension");
        fields.set(id, raw.subarray(pos, pos + size));
        pos += size;
    }
    return fields;
}
export function verifyMarketMint(mint: string, owner: string, raw: Buffer) {
    if (owner !== String(marketTokenProgram(mint)) || raw[45] !== 1)
        throw Error("Invalid market mint owner or state");
    if (mint !== usdgMint) {
        if (raw.length !== 82)
            throw Error("Unknown SPL mint layout");
        return;
    }
    const fields = extensions(raw, 1);
    const widths = [[1, 108], [3, 32], [4, 65], [12, 32], [14, 64], [16, 129], [18, 64]];
    if (raw[44] !== 6 || fields.size !== 8 || !fields.get(19)?.length ||
        widths.some(([id, size]) => fields.get(id)?.length !== size))
        throw Error("Unreviewed USDG mint extensions");
    const fees = fields.get(1)!, hook = fields.get(14)!;
    if (fees.readUInt16LE(88) !== 0 || fees.readUInt16LE(106) !== 0 || hook.subarray(32).some(x => x !== 0))
        throw Error("USDG requires fee or transfer hook requalification");
}
export function verifyMarketTokenAccount(mint: string, owner: string, raw: Buffer) {
    if (owner !== String(marketTokenProgram(mint)) || raw.length < 165 || raw[108] !== 1 ||
        !new PublicKey(mint).toBuffer().equals(raw.subarray(0, 32)))
        throw Error("Invalid market token account");
    if (mint !== usdgMint) {
        if (raw.length !== 165)
            throw Error("Unknown SPL account layout");
        return;
    }
    const fields = extensions(raw, 2);
    if (fields.get(2)?.length !== 8 || fields.get(2)!.readBigUInt64LE() !== 0n ||
        fields.get(15)?.length !== 1 || fields.get(15)![0] !== 0 ||
        [...fields].some(([id, b]) => ![2, 7, 15].includes(id) || id === 7 && b.length !== 0))
        throw Error("Unsupported USDG public token account extensions or withheld fees");
}
