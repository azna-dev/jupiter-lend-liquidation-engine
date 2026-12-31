import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as kit from "@solana/kit";
import { type TransactionInstruction } from "@solana/web3.js";
import { AccountLayout, MintLayout, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { usdgMint, verifyMarketTokenAccount } from "./market-token.ts";
import { buildComposite, compileProtected, verifyResources, reconcileComposite, verifyFlowBalances, type CompositeInputs, } from "./composite.ts";
import { reserveFixtureWire, replayFixtureSettlement, } from "./fixture-settlement.ts";
import { protocolFlows } from "./protocol-flows.ts";
import { loadCompositePolicy, sizingSchedule } from "./composite-policy.ts";
import { FixtureBank, sha256 } from "./fixture-bank.ts";
import { discover } from "./discovery.ts";
import { fixtureIdentities, fixtureVault } from "./fixture-borrower-plan.ts";
import { prepareBorrower } from "./fixture-prepare.ts";
import { makeFixtureQuoter } from "./fixture-route.ts";
type Built = Awaited<ReturnType<typeof buildComposite>>;
type Sim = ReturnType<FixtureBank["send"]>;
export type SaveReport = (name: string, value: unknown) => void;
export function stateSnapshot(bank: FixtureBank, addresses: readonly string[]) {
    return Object.fromEntries(addresses.map((address) => {
        const a = bank.vm.getAccount(kit.address(address));
        if (!a.exists)
            return [address, null];
        const usdAccount = a.programAddress === String(TOKEN_2022_PROGRAM_ID) && a.data.length > AccountLayout.span &&
            a.data[AccountLayout.span] === 2;
        if (usdAccount)
            verifyMarketTokenAccount(usdgMint, a.programAddress, Buffer.from(a.data));
        const token = (a.programAddress === String(TOKEN_PROGRAM_ID) && a.data.length === AccountLayout.span || usdAccount)
            ? AccountLayout.decode(a.data)
            : null;
        return [
            address,
            {
                owner: a.programAddress,
                lamports: String(a.lamports),
                bytes: a.data.length,
                dataHash: sha256(a.data),
                executable: a.executable,
                token: token
                    ? {
                        mint: String(token.mint),
                        owner: String(token.owner),
                        amount: String(token.amount),
                    }
                    : null,
            },
        ];
    })) as Record<string, {
        owner: string;
        lamports: string;
        bytes: number;
        dataHash: string;
        executable: boolean;
        token: {
            mint: string;
            owner: string;
            amount: string;
        } | null;
    } | null>;
}
function decoded(ixs: TransactionInstruction[], tx: Built["tx"], result: Sim) {
    const message = kit
        .getCompiledTransactionMessageDecoder()
        .decode(tx.messageBytes);
    const all = message.staticAccounts;
    const writable = new Set(ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => String(k.pubkey))));
    writable.add(all[0]);
    const signers = new Set(Object.keys(tx.signatures));
    const actions = ixs.map((ix, index) => ({
        index,
        program: String(ix.programId),
        dataBase64: ix.data.toString("base64"),
        accounts: ix.keys.map((k) => ({
            address: String(k.pubkey),
            writable: k.isWritable,
            signer: k.isSigner,
        })),
        inner: result.innerInstructions
            .find((group) => group.index === index)
            ?.instructions.map((cpi) => ({
            program: all[cpi.programIdIndex],
            accounts: cpi.accounts.map((i) => all[i]),
            dataBase58: cpi.data,
            stackHeight: cpi.stackHeight,
        })) ?? [],
    }));
    return {
        version: message.version,
        accounts: all.map((address) => ({
            address,
            signer: signers.has(address),
            writable: writable.has(address),
        })),
        instructions: actions,
    };
}
export async function signedFixtureTransaction(bank: FixtureBank, tx: Built["tx"]) {
    if (!(bank instanceof FixtureBank) ||
        bank.connection.rpcEndpoint !== "http://sealed-fixture.invalid")
        throw Error("Expected sealed in-process bank");
    const { payer } = fixtureIdentities();
    if (Object.keys(tx.signatures).join() !== String(payer.publicKey))
        throw Error("Unexpected fixture signer");
    const signed = await kit.signTransaction([await kit.createKeyPairFromBytes(payer.secretKey)], tx);
    return Buffer.from(kit.getTransactionEncoder().encode(signed));
}
export function writableAddresses(b: Built, ixs: TransactionInstruction[] = b.ixs) {
    return [
        ...new Set([
            String(b.signer),
            ...ixs.flatMap((ix) => ix.keys.filter((k) => k.isWritable).map((k) => String(k.pubkey))),
        ]),
    ].sort();
}
export async function executeFixture(bank: FixtureBank, prepared: Awaited<ReturnType<typeof prepareBorrower>>, save: SaveReport, cycle?: {
    ledgerPath: string;
    index: number;
    cleanupAllowanceMicroUsd: number;
}) {
    const { payer, reserve } = fixtureIdentities(), slot = bank.fixture.slot;
    const discovery = await discover(bank.connection, fixtureVault.id, slot, payer.publicKey);
    save("discovery", discovery);
    if (discovery.status !== "discoveryOnly" || !discovery.result)
        throw Error("Controlled borrower discovery failed: " +
            JSON.stringify({
                status: discovery.status,
                error: discovery.simulationError,
                logs: discovery.logs?.slice(-6),
            }));
    const price = BigInt(prepared.openingFeed.restoredPriceE15);
    const policy = loadCompositePolicy(join(bank.directory, "policy.json"));
    const currentPolicy = cycle
        ? {
            ...policy,
            priorityFeeLamports: policy.priorityFeeLamports + cycle.index,
            sweepAllowanceMicroUsd: cycle.cleanupAllowanceMicroUsd,
        }
        : policy;
    const inputs: CompositeInputs = {
        signer: payer.publicKey,
        reserve: reserve.publicKey,
        policy: currentPolicy,
        marks: async () => ({
            slot,
            debtLowerMicroUsd: 1000000n,
            debtUpperMicroUsd: 1000000n,
            solUpperMicroUsd: (price + 999999999n) / 1000000000n,
            collateralLowerMicroUsd: price / 1000000000n,
        }),
        route: makeFixtureQuoter(bank, payer, (p) => save("swap-probe", p)),
    };
    const eligible = BigInt(discovery.result[1]), collateral = BigInt(discovery.result[0]);
    let original: Built | undefined;
    const sizing: {
        principalCap: string;
        slippageBps: number;
        outcome: string;
    }[] = [];
    const schedule = sizingSchedule(currentPolicy);
    for (const [i, candidate] of schedule.entries()) {
        const clipped = {
            ...currentPolicy,
            principalCapMicroUsd: candidate.cap,
            slippageBps: candidate.slippage,
        };
        const attempt = {
            principalCap: String(candidate.cap),
            slippageBps: candidate.slippage,
            outcome: "accepted",
        };
        try {
            original = await buildComposite(bank.connection, fixtureVault, eligible, collateral, discovery.simulationSlot, {
                ...inputs,
                policy: clipped,
                route: makeFixtureQuoter(bank, payer, (p) => save("swap-probe-" + i, p)),
            });
        }
        catch (e) {
            if (!(e instanceof Error) ||
                e.message !== "Insufficient guaranteed surplus")
                throw e;
            attempt.outcome = e.message;
        }
        sizing.push(attempt);
        save("sizing", sizing);
        if (original)
            break;
    }
    if (!original)
        throw Error("Bounded sizing found no sufficiently profitable route in the sealed state");
    inputs.policy = original.policy;
    const calibration = bank
        .clone()
        .send(await signedFixtureTransaction(bank, original.tx));
    save("calibration", calibration);
    if (!calibration.success)
        throw Error("Calibration failed: " +
            calibration.error +
            " " +
            calibration.logs.slice(-7).join("\n"));
    const measured = verifyResources(calibration, original);
    const testedCuLimit = Math.ceil((measured.units * (10000 + policy.computeHeadroomBps)) / 10000);
    if (testedCuLimit > policy.computeUnitLimit)
        throw Error("Measured compute headroom exceeds policy");
    const testedPolicy = { ...original.policy, computeUnitLimit: testedCuLimit };
    const b = {
        ...original,
        ...compileProtected(original.ixs, original.signer, original.bh, testedPolicy),
        policy: testedPolicy,
    };
    const wire = await signedFixtureTransaction(bank, b.tx);
    const finalBank = bank.clone();
    const keys = kit
        .getCompiledTransactionMessageDecoder()
        .decode(b.tx.messageBytes).staticAccounts;
    const pre = stateSnapshot(finalBank, keys);
    const fixtureDigest = readFileSync(join(bank.directory, "manifest.sha256"), "utf8").trim();
    using reservation = reserveFixtureWire(wire, prepared, fixtureDigest, testedPolicy.nativeCostAllowanceLamports, b.marks.solUpperMicroUsd, cycle?.ledgerPath);
    const result = finalBank.send(wire), post = stateSnapshot(finalBank, keys);
    if (!result.success)
        throw Error("Final composite failed: " +
            result.error +
            " " +
            result.logs.slice(-7).join("\n"));
    const resources = verifyResources(result, b);
    const flows = protocolFlows(result.innerInstructions, {
        keys,
        debt: String(b.accounts[1]),
        collateral: String(b.accounts[0]),
        principal: b.principal,
        fee: b.loanFee,
        fixedInput: b.amount,
        stages: b.stages,
    });
    const owned = await finalBank.connection.getMultipleAccountsInfo([
        ...b.accounts,
        b.dest,
        b.signer,
    ]);
    const accounting = reconcileComposite(b, owned.map((a) => {
        if (!a)
            throw Error("Missing owned account after execution");
        return a;
    }));
    verifyFlowBalances(accounting, flows);
    if (accounting.netMicroUsd < BigInt(policy.minNetMicroUsd) ||
        accounting.nativeDelta !== -BigInt(result.feeLamports!))
        throw Error("Protected return or native fee mismatch");
    const setupFee = cycle && cycle.index > 0
        ? 0n
        : BigInt(prepared.setupTransactions.treasury.feeLamports!);
    const setupFeeMicroUsd = (setupFee * b.marks.solUpperMicroUsd + 999999999n) / 1000000000n;
    if (accounting.netMicroUsd - setupFeeMicroUsd <= 0n)
        throw Error("Nonpositive contribution after one-time strategy setup");
    const report = {
        status: "passed",
        provenance: "controlled_protocol_fixture",
        virtual: true,
        fixtureDigest,
        slot,
        clock: {
            slot: String(bank.vm.getClock().slot),
            unixTimestamp: String(bank.vm.getClock().unixTimestamp),
        },
        discovery,
        marks: {
            ...b.marks,
            source: "restored captured SOL/USD lending oracle; USDC at USD 1.00 scenario assumption",
        },
        transaction: {
            wireBase64: wire.toString("base64"),
            sha256: result.wireSha256,
            wireBytes: wire.length,
            accountCount: keys.length,
            ...decoded(b.ixs, b.tx, result),
            policy: testedPolicy,
            stages: b.stages,
            blockhash: b.bh,
            contextSlots: b.slots,
        },
        calibration: { measured, computeUnitLimit: testedCuLimit },
        execution: result,
        resources,
        flows,
        accounting: {
            ...accounting,
            netMicroUsd: accounting.netMicroUsd + BigInt(currentPolicy.sweepAllowanceMicroUsd),
            guaranteedReserveTransfer: b.surplus,
            sweepAllowanceMicroUsd: currentPolicy.sweepAllowanceMicroUsd,
            setupFeeLamports: setupFee,
            oneTimeStrategyAccountRentLamports: accounting.before.backing,
            netAfterSetupMicroUsd: accounting.netMicroUsd +
                BigInt(currentPolicy.sweepAllowanceMicroUsd) -
                setupFeeMicroUsd,
            feeScope: "The SVM charged a base fee and an absolute priority fee. No mainnet landing cost was observed.",
        },
        pre,
        post,
    };
    const receipt = fixtureReceipt(bank, keys, wire, b.signer, result, pre, post);
    save("receipt", receipt);
    save("composite-settlement", replayFixtureSettlement(receipt, report, prepared, reservation));
    save("composite-success", report);
    return { b, report, inputs, eligible, collateral, wire, finalBank };
}
export function fixtureReceipt(bank: FixtureBank, keys: readonly string[], wire: Uint8Array, signer: import("@solana/web3.js").PublicKey, result: Sim, pre: ReturnType<typeof stateSnapshot>, post: ReturnType<typeof stateSnapshot>) {
    const slot = Number(bank.vm.getClock().slot);
    const balances = (state: typeof pre) => keys.map((k) => {
        const n = Number(state[k]?.lamports ?? 0);
        if (!Number.isSafeInteger(n))
            throw Error("Imprecise receipt lamports");
        return n;
    });
    const tokens = (state: typeof pre) => keys.flatMap((k, index) => {
        const token = state[k]?.token;
        if (!token)
            return [];
        const mint = bank.vm.getAccount(kit.address(token.mint));
        if (!mint.exists)
            throw Error("Undeclared receipt mint " + token.mint);
        return [
            {
                accountIndex: index,
                mint: token.mint,
                owner: token.owner,
                uiTokenAmount: {
                    amount: token.amount,
                    decimals: MintLayout.decode(mint.data).decimals,
                },
            },
        ];
    });
    const sig = kit.getTransactionDecoder().decode(wire).signatures[kit.address(String(signer))];
    if (!sig)
        throw Error("Missing fixture signature");
    return {
        slot,
        blockTime: Number(bank.vm.getClock().unixTimestamp),
        version: 1,
        transaction: {
            signatures: [kit.getBase58Decoder().decode(sig)],
            message: { accountKeys: keys.map((pubkey) => ({ pubkey })) },
        },
        meta: {
            err: result.success ? null : JSON.parse(result.error!),
            fee: Number(result.feeLamports),
            preBalances: balances(pre),
            postBalances: balances(post),
            preTokenBalances: tokens(pre),
            postTokenBalances: tokens(post),
        },
    };
}
