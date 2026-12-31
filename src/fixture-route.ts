import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as kit from "@solana/kit";
import { PublicKey, SystemProgram, Keypair, type TransactionInstruction, } from "@solana/web3.js";
import { AccountLayout, NATIVE_MINT, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, createSyncNativeInstruction, } from "@solana/spl-token";
import { adapter, type RouteRequest } from "./composite.ts";
import { FixtureBank, loadBank } from "./fixture-bank.ts";
import { fixtureIdentities, fixtureVault } from "./fixture-borrower-plan.ts";
import { expectedSwapAccounts, reviewedPool, validateWhirlpoolRoute, type RouteBuild, } from "./route-policy.ts";
const output = new PublicKey(fixtureVault.debt);
const aggregateProgram = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const routeEncoder = kit.getStructEncoder([
    ["discriminator", kit.fixEncoderSize(kit.getBytesEncoder(), 8)],
    ["inAmount", kit.getU64Encoder()],
    ["quotedOutAmount", kit.getU64Encoder()],
    ["slippageBps", kit.getU16Encoder()],
    ["platformFeeBps", kit.getU16Encoder()],
    ["positiveSlippageBps", kit.getU16Encoder()],
    [
        "routePlan",
        kit.getArrayEncoder(kit.getStructEncoder([
            ["swap", kit.getU8Encoder()],
            ["aToB", kit.getBooleanEncoder()],
            ["bps", kit.getU16Encoder()],
            ["inputIndex", kit.getU8Encoder()],
            ["outputIndex", kit.getU8Encoder()],
        ])),
    ],
]);
async function signedWire(bank: FixtureBank, payer: Keypair, ixs: TransactionInstruction[]) {
    const slot = bank.vm.getClock().slot;
    const message = kit.pipe(kit.createTransactionMessage({ version: 1 }), (m) => kit.setTransactionMessageFeePayer(kit.address(String(payer.publicKey)), m), (m) => kit.setTransactionMessageLifetimeUsingBlockhash({
        blockhash: bank.vm.latestBlockhash(),
        lastValidBlockHeight: slot + 150n,
    }, m), (m) => kit.setTransactionMessageConfig({
        computeUnitLimit: 1400000,
        loadedAccountsDataSizeLimit: 67108864,
        priorityFeeLamports: 5000n,
    }, m), (m) => kit.appendTransactionMessageInstructions(ixs.map(adapter), m));
    const signed = await kit.signTransaction([await kit.createKeyPairFromBytes(payer.secretKey)], kit.compileTransaction(message));
    return Uint8Array.from(kit.getTransactionEncoder().encode(signed));
}
function amountAt(bank: FixtureBank, key: PublicKey) {
    const a = bank.vm.getAccount(kit.address(String(key)));
    return a.exists ? AccountLayout.decode(Buffer.from(a.data)).amount : 0n;
}
export function localBuild(poolData: Buffer, payer: PublicKey, amount: bigint, quote: bigint, slippageBps: number): RouteBuild {
    const encoded = routeEncoder.encode({
        discriminator: Buffer.from("bb64facc31c4af14", "hex"),
        inAmount: amount,
        quotedOutAmount: quote,
        slippageBps,
        platformFeeBps: 0,
        positiveSlippageBps: 0,
        routePlan: [
            { swap: 17, aToB: true, bps: 10000, inputIndex: 0, outputIndex: 1 },
        ],
    });
    const threshold = (quote * BigInt(10000 - slippageBps) + 9999n) / 10000n;
    const swapInfo = {
        ammKey: String(reviewedPool),
        label: "Whirlpool",
        inputMint: String(NATIVE_MINT),
        outputMint: String(output),
        inAmount: String(amount),
        outAmount: String(quote),
    };
    return {
        inputMint: swapInfo.inputMint,
        outputMint: swapInfo.outputMint,
        inAmount: swapInfo.inAmount,
        outAmount: swapInfo.outAmount,
        otherAmountThreshold: String(threshold),
        slippageBps,
        swapMode: "ExactIn",
        transactionVersion: 1,
        routePlan: [{ percent: 100, bps: 10000, swapInfo }],
        swapInstruction: {
            programId: aggregateProgram,
            data: Buffer.from(encoded).toString("base64"),
            accounts: expectedSwapAccounts(poolData, payer, NATIVE_MINT, output).map((k) => ({ ...k, pubkey: String(k.pubkey) })),
        },
        setupInstructions: [],
        computeBudgetInstructions: [],
        otherInstructions: [],
        tipInstruction: null,
        cleanupInstruction: null,
    };
}
export async function probeFixtureSwap(bank: FixtureBank, payer: Keypair, amount: bigint, quoted: bigint, slippageBps: number) {
    if (!(bank instanceof FixtureBank) ||
        !payer.publicKey.equals(fixtureIdentities().payer.publicKey))
        throw Error("Only a sealed bank and public fixture identity may probe a swap");
    if (amount <= 0n ||
        amount >= 2n ** 64n ||
        !Number.isInteger(slippageBps) ||
        slippageBps < 0 ||
        slippageBps > 30)
        throw Error("Unbounded local quote");
    const fork = bank.clone(), signer = payer.publicKey;
    const source = getAssociatedTokenAddressSync(NATIVE_MINT, signer), dest = getAssociatedTokenAddressSync(output, signer);
    const slot = Number(fork.vm.getClock().slot);
    const pool = fork.vm.getAccount(kit.address(String(reviewedPool)));
    if (!pool.exists)
        throw Error("Sealed pool missing");
    const data = Buffer.from(pool.data);
    const template = JSON.parse(readFileSync(join(bank.directory, "route.json"), "utf8"));
    const templateBank = bank.fixture.provenance === "natural_state_counterfactual"
        ? loadBank("fixtures/controlled-sol-usdc")
        : loadBank(bank.directory);
    await validateWhirlpoolRoute(templateBank.connection, template.response, {
        signer: new PublicKey(template.query.taker),
        input: NATIVE_MINT,
        output,
        amount: BigInt(template.query.amount),
        slippageBps: Number(template.query.slippageBps),
        minContextSlot: templateBank.fixture.slot,
    });
    const ctx = {
        signer,
        input: NATIVE_MINT,
        output,
        amount,
        slippageBps,
        minContextSlot: slot,
    };
    const probeBuild = localBuild(data, signer, amount, quoted, slippageBps);
    const { instruction } = await validateWhirlpoolRoute(fork.connection, probeBuild, ctx);
    fork.declareLocal(String(source));
    fork.declareLocal(String(dest));
    const toKit = (p: PublicKey) => kit.address(String(p));
    const setup = [
        createAssociatedTokenAccountIdempotentInstruction(signer, source, signer, NATIVE_MINT),
        createAssociatedTokenAccountIdempotentInstruction(signer, dest, signer, output),
        SystemProgram.transfer({
            fromPubkey: signer,
            toPubkey: source,
            lamports: amount,
        }),
        createSyncNativeInstruction(source),
    ];
    const topUp = amount + 10000000n;
    fork.vm.airdrop(toKit(signer), kit.lamports(topUp));
    const prep = fork.send(await signedWire(fork, payer, setup));
    if (!prep.success)
        throw Error("Fixture-only swap setup failed: " +
            prep.error +
            " " +
            prep.logs.join("\n"));
    const srcBefore = amountAt(fork, source), dstBefore = amountAt(fork, dest);
    const payerBefore = fork.vm.getBalance(toKit(signer)) ?? 0n;
    const wire = await signedWire(fork, payer, [instruction]);
    const result = fork.send(wire);
    const consumed = srcBefore - amountAt(fork, source);
    const actualOutput = amountAt(fork, dest) - dstBefore;
    const probeEvidence = {
        provenance: "controlled_protocol_fixture",
        method: "independent cloned bank deployed exact-in swap",
        slot,
        virtualTopupLamports: String(topUp),
        setup: prep,
        swap: result,
        wireBase64: Buffer.from(wire).toString("base64"),
        actualInput: String(consumed),
        actualOutput: String(actualOutput),
        payerDeltaLamports: String((fork.vm.getBalance(toKit(signer)) ?? 0n) - payerBefore),
        encodedOutput: String(quoted),
        encodedSlippageBps: slippageBps,
    };
    return { data, probeEvidence };
}
export async function buildFixtureRoute(bank: FixtureBank, payer: Keypair, amount: bigint, slippageBps: number) {
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 30)
        throw Error("Unbounded fixture route slippage");
    const { data, probeEvidence } = await probeFixtureSwap(bank, payer, amount, 1n, 0);
    const result = probeEvidence.swap;
    if (!result.success)
        throw Error("Deployed local swap rejected: " +
            result.error +
            " " +
            result.logs.join("\n"));
    const actualOutput = BigInt(probeEvidence.actualOutput);
    if (BigInt(probeEvidence.actualInput) !== amount || actualOutput <= 0n)
        throw Error("Unexpected probe token deltas");
    const build = localBuild(data, payer.publicKey, amount, actualOutput, slippageBps);
    const checked = await validateWhirlpoolRoute(bank.connection, build, {
        signer: payer.publicKey,
        input: NATIVE_MINT,
        output,
        amount,
        slippageBps,
        minContextSlot: probeEvidence.slot,
    });
    return {
        build,
        probeEvidence: {
            ...probeEvidence,
            wireMinimumOutput: String(checked.floor),
            jsonThreshold: String(checked.quoteThreshold),
        },
    };
}
export function makeFixtureQuoter(bank: FixtureBank, payer: Keypair, onProbe?: (e: Awaited<ReturnType<typeof buildFixtureRoute>>["probeEvidence"]) => void) {
    return async (r: RouteRequest) => {
        if (r.inputMint !== String(NATIVE_MINT) ||
            r.outputMint !== String(output) ||
            r.taker !== String(payer.publicKey) ||
            r.destinationTokenAccount !==
                String(getAssociatedTokenAddressSync(output, payer.publicKey)) ||
            r.maxAccounts < 22)
            throw Error("Unsupported fixture quote request");
        const { build, probeEvidence } = await buildFixtureRoute(bank, payer, r.amount, r.slippageBps);
        onProbe?.(probeEvidence);
        return build;
    };
}
