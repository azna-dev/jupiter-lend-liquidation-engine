import { createHash } from "node:crypto";
import { PublicKey, TransactionInstruction, type Connection, } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, } from "@solana/spl-token";
const aggregator = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const whirlpool = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const eventAuthority = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], aggregator)[0];
export const reviewedPool = new PublicKey("FpCMFDFGYotvufJ7HrFHsWEiiQCGbkLCtwHiDnh7o28Q");
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export type WireInstruction = {
    programId: string;
    data: string;
    accounts: {
        pubkey: string;
        isSigner: boolean;
        isWritable: boolean;
    }[];
};
export type RouteBuild = {
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
    otherAmountThreshold: string;
    slippageBps: number;
    swapMode: string;
    transactionVersion: number;
    routePlan: {
        percent: number;
        bps: number;
        swapInfo: {
            ammKey: string;
            label: string;
            inputMint: string;
            outputMint: string;
            inAmount: string;
            outAmount: string;
        };
    }[];
    swapInstruction: WireInstruction;
    setupInstructions: WireInstruction[];
    cleanupInstruction: WireInstruction | null;
    tipInstruction: WireInstruction | null;
    otherInstructions: WireInstruction[];
    computeBudgetInstructions: WireInstruction[];
};
export type RouteContext = {
    signer: PublicKey;
    input: PublicKey;
    output: PublicKey;
    amount: bigint;
    slippageBps: number;
    minContextSlot: number;
};
const routeV2Discriminator = Buffer.from("bb64facc31c4af14", "hex");
const whirlpoolDiscriminator = createHash("sha256")
    .update("account:Whirlpool")
    .digest()
    .subarray(0, 8);
export function decodeWhirlpoolRouteV2(data: Buffer) {
    if (data.length !== 40 || !data.subarray(0, 8).equals(routeV2Discriminator))
        throw Error("Unsupported Jupiter instruction variant");
    const amount = data.readBigUInt64LE(8);
    const quotedOutput = data.readBigUInt64LE(16);
    const slippageBps = data.readUInt16LE(24);
    if (!amount ||
        !quotedOutput ||
        slippageBps >= 10000 ||
        data.readUInt16LE(26) !== 0 ||
        data.readUInt16LE(28) !== 0)
        throw Error("Invalid route_v2 amount, slippage or fees");
    if (data.readUInt32LE(30) !== 1 ||
        data[34] !== 17 ||
        data[35] !== 1 ||
        data.readUInt16LE(36) !== 10000 ||
        data[38] !== 0 ||
        data[39] !== 1)
        throw Error("Unsupported encoded Whirlpool plan");
    const scaled = quotedOutput * BigInt(10000 - slippageBps);
    return {
        amount,
        quotedOutput,
        slippageBps,
        floor: (scaled + 9999n) / 10000n,
        quoteThreshold: quotedOutput - (quotedOutput * BigInt(slippageBps)) / 10000n,
    };
}
function matchesWire(w: WireInstruction, expected: TransactionInstruction) {
    return (w.programId === String(expected.programId) &&
        w.data === expected.data.toString("base64") &&
        w.accounts.length === expected.keys.length &&
        expected.keys.every((key, i) => w.accounts[i].pubkey === String(key.pubkey) &&
            w.accounts[i].isSigner === key.isSigner &&
            w.accounts[i].isWritable === key.isWritable));
}
export function expectedSwapAccounts(poolData: Buffer, signer: PublicKey, input: PublicKey, output: PublicKey) {
    if (String(input) !== wsol ||
        String(output) !== usdc ||
        poolData.length !== 653 ||
        !poolData.subarray(0, 8).equals(whirlpoolDiscriminator))
        throw Error("Unsupported Whirlpool pool or mint pair");
    const keyAt = (offset: number) => new PublicKey(poolData.subarray(offset, offset + 32));
    if (!keyAt(101).equals(input) || !keyAt(181).equals(output))
        throw Error("Whirlpool mint or swap direction mismatch");
    const [pool, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("whirlpool"),
        keyAt(8).toBuffer(),
        input.toBuffer(),
        output.toBuffer(),
        poolData.subarray(43, 45),
    ], whirlpool);
    if (!reviewedPool.equals(pool) || bump !== poolData[40])
        throw Error("Invalid or unreviewed Whirlpool pool PDA");
    const spacing = poolData.readUInt16LE(41);
    if (!spacing || poolData.readUInt16LE(43) !== spacing)
        throw Error("Adaptive fee or invalid tick spacing");
    const width = 88 * spacing;
    const start = Math.floor(poolData.readInt32LE(81) / width) * width;
    const tickArrays = [0, 1, 2].map((index) => PublicKey.findProgramAddressSync([
        Buffer.from("tick_array"),
        pool.toBuffer(),
        Buffer.from(String(start - width * index)),
    ], whirlpool)[0]);
    const oracle = PublicKey.findProgramAddressSync([Buffer.from("oracle"), pool.toBuffer()], whirlpool)[0];
    const source = getAssociatedTokenAddressSync(input, signer), dest = getAssociatedTokenAddressSync(output, signer);
    const ro = (pubkey: PublicKey, isSigner = false) => ({
        pubkey,
        isSigner,
        isWritable: false,
    });
    const rw = (pubkey: PublicKey) => ({
        pubkey,
        isSigner: false,
        isWritable: true,
    });
    return [
        ro(signer, true),
        rw(source),
        rw(dest),
        ro(input),
        ro(output),
        ro(TOKEN_PROGRAM_ID),
        ro(TOKEN_PROGRAM_ID),
        rw(dest),
        ro(eventAuthority),
        ro(aggregator),
        ro(whirlpool),
        ro(TOKEN_PROGRAM_ID),
        ro(signer),
        rw(pool),
        rw(source),
        rw(keyAt(133)),
        rw(dest),
        rw(keyAt(213)),
        ...tickArrays.map(rw),
        ro(oracle),
    ];
}
export async function validateWhirlpoolRoute(connection: Pick<Connection, "getAccountInfoAndContext">, build: RouteBuild, ctx: RouteContext) {
    const { signer, input, output, amount, slippageBps, minContextSlot } = ctx;
    if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
        throw Error("Invalid minimum pool context slot");
    const swap = build.swapInstruction;
    const bytes = Buffer.from(swap.data, "base64");
    if (bytes.toString("base64") !== swap.data ||
        swap.programId !== String(aggregator))
        throw Error("Invalid swap instruction");
    const decoded = decodeWhirlpoolRouteV2(bytes);
    const hop = build.routePlan?.[0];
    if (build.swapMode !== "ExactIn" ||
        build.transactionVersion !== 1 ||
        build.routePlan.length !== 1 ||
        build.inputMint !== String(input) ||
        build.outputMint !== String(output) ||
        build.inAmount !== String(amount) ||
        build.slippageBps !== slippageBps ||
        decoded.slippageBps !== slippageBps ||
        decoded.amount !== amount ||
        build.outAmount !== String(decoded.quotedOutput) ||
        build.otherAmountThreshold !== String(decoded.quoteThreshold) ||
        hop.percent !== 100 ||
        hop.bps !== 10000 ||
        hop.swapInfo.ammKey !== String(reviewedPool) ||
        hop.swapInfo.label !== "Whirlpool" ||
        hop.swapInfo.inAmount !== build.inAmount ||
        hop.swapInfo.outAmount !== build.outAmount ||
        hop.swapInfo.inputMint !== build.inputMint ||
        hop.swapInfo.outputMint !== build.outputMint)
        throw Error("Jupiter quote differs from reviewed encoded route");
    if (build.tipInstruction !== null ||
        build.cleanupInstruction !== null ||
        !Array.isArray(build.otherInstructions) ||
        build.otherInstructions.length ||
        !Array.isArray(build.computeBudgetInstructions) ||
        build.computeBudgetInstructions.length)
        throw Error("Unexpected auxiliary route instructions");
    const allowed = [input, output].map((mint) => createAssociatedTokenAccountIdempotentInstruction(signer, getAssociatedTokenAddressSync(mint, signer), signer, mint));
    if (!Array.isArray(build.setupInstructions) ||
        build.setupInstructions.length > 2 ||
        build.setupInstructions.some((s) => !allowed.some((expected) => matchesWire(s, expected))))
        throw Error("Unreviewed route setup");
    const read = await connection.getAccountInfoAndContext(reviewedPool, {
        minContextSlot,
    });
    if (!read.value ||
        read.value.executable ||
        !Number.isSafeInteger(read.context.slot) ||
        read.context.slot < minContextSlot ||
        !read.value.owner.equals(whirlpool))
        throw Error("Unexpected Whirlpool account context");
    const keys = expectedSwapAccounts(Buffer.from(read.value.data), signer, input, output);
    const instruction = new TransactionInstruction({
        programId: aggregator,
        data: bytes,
        keys,
    });
    if (!matchesWire(swap, instruction))
        throw Error("Unexpected Whirlpool accounts or privileges");
    return {
        ...decoded,
        instruction,
        pool: reviewedPool,
        contextSlot: read.context.slot,
    };
}
