import { createHash } from "node:crypto";
import { marketTokenProgram } from "./market-token.ts";
import { PublicKey, Keypair, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, SystemProgram, type TransactionInstruction, type AddressLookupTableAccount, } from "@solana/web3.js";
import { getAssociatedTokenAddressSync as ata, createAssociatedTokenAccountIdempotentInstruction as createAta, createSyncNativeInstruction, NATIVE_MINT, AccountLayout, } from "@solana/spl-token";
import { READONLY_SIGNER, getOperateIx, readOraclePrice, getVaultsProgram, } from "@jup-ag/lend/borrow";
import { borrowPda } from "@jup-ag/lend";
import BN from "bn.js";
import * as kit from "@solana/kit";
import { discover } from "./discovery.ts";
import { FixtureBank } from "./fixture-bank.ts";
import { fixtureVault, eurcVault, fixtureIdentities, fixtureFeed, type BorrowerPlan, } from "./fixture-borrower-plan.ts";
export function fixtureTokenAmount(bank: FixtureBank, mint: PublicKey, owner: PublicKey) {
    const raw = bank.vm.getAccount(kit.address(String(ata(mint, owner, false, marketTokenProgram(mint)))));
    if (!raw.exists)
        throw Error("Missing fixture ATA " + ata(mint, owner));
    return AccountLayout.decode(raw.data).amount;
}
export function sendSetup(bank: FixtureBank, payer: Keypair, instructions: TransactionInstruction[], tables: AddressLookupTableAccount[] = []) {
    const message = new TransactionMessage({
        payerKey: payer.publicKey,
        recentBlockhash: bank.vm.latestBlockhash(),
        instructions: [
            ComputeBudgetProgram.setComputeUnitLimit({ units: 1350000 }),
            ...instructions,
        ],
    }).compileToV0Message(tables);
    const tx = new VersionedTransaction(message);
    tx.sign([payer]);
    const result = bank.send(tx.serialize());
    if (!result.success)
        throw new Error("Fixture setup SVM error: " + result.error, {
            cause: result,
        });
    return result;
}
export async function prepareBorrower(bank: FixtureBank) {
    if (bank.connection.rpcEndpoint !== "http://sealed-fixture.invalid")
        throw Error("Fixture requires an isolated bank");
    const vault = bank.fixture.vaultId === 3 ? eurcVault : fixtureVault;
    const stable = new PublicKey(fixtureVault.debt);
    const ids = fixtureIdentities(), market = "main" as const, { borrower, payer, reserve } = ids;
    const plan = bank.fixture.borrowerPlan as BorrowerPlan;
    if (!plan ||
        !(vault.id === 3 ? [80000000000n, 400000000000n] : [80000000000n]).includes(BigInt(plan.collateralLamports)) ||
        BigInt(plan.debtBaseUnits) <= 0n)
        throw Error("Missing sealed borrower plan");
    const debt = new PublicKey(vault.debt);
    const program = getVaultsProgram({
        connection: bank.connection,
        signer: borrower.publicKey,
        market,
    });
    const cfg = await program.account.vaultConfig.fetch(borrowPda.getVaultConfig(vault.id, market));
    if (cfg.collateralFactor !== plan.collateralFactorPermille ||
        cfg.liquidationThreshold !== plan.liquidationThresholdPermille ||
        cfg.liquidationMaxLimit !== plan.liquidationMaxPermille)
        throw Error("Captured risk parameters changed");
    const state = await program.account.vaultState.fetch(borrowPda.getVaultState(vault.id, market));
    if (state.nextPositionId !== plan.positionId)
        throw Error("Position ID drift between planned and sealed bank");
    const allocations = [
        {
            role: "borrower",
            key: borrower.publicKey,
            lamports: BigInt(plan.collateralLamports) + 1000000000n,
        },
        { role: "fee-payer", key: payer.publicKey, lamports: 1000000000n },
    ];
    for (const alloc of allocations) {
        const key = kit.address(String(alloc.key));
        if (bank.vm.getAccount(key).exists)
            throw Error("Fixture identity already has value prior to setup");
        bank.declareLocal(key);
        bank.vm.airdrop(key, kit.lamports(alloc.lamports));
    }
    const setup = sendSetup(bank, borrower, [
        createAta(borrower.publicKey, ata(NATIVE_MINT, borrower.publicKey), borrower.publicKey, NATIVE_MINT),
        createAta(borrower.publicKey, ata(debt, borrower.publicKey), borrower.publicKey, debt),
        SystemProgram.transfer({
            fromPubkey: borrower.publicKey,
            toPubkey: ata(NATIVE_MINT, borrower.publicKey),
            lamports: BigInt(plan.collateralLamports) + 10n,
        }),
        createSyncNativeInstruction(ata(NATIVE_MINT, borrower.publicKey)),
    ]);
    const strategyMints = vault.id === 3 ? [NATIVE_MINT, stable, debt] : [NATIVE_MINT, debt];
    const treasury = sendSetup(bank, payer, [
        ...strategyMints.map((mint) => createAta(payer.publicKey, ata(mint, payer.publicKey), payer.publicKey, mint)),
        createAta(payer.publicKey, ata(stable, reserve.publicKey), reserve.publicKey, stable),
    ]);
    const beforeBorrower = await discover(bank.connection, vault.id, bank.fixture.slot, payer.publicKey);
    const expectedBaselineResult = beforeBorrower.status === "noOpportunity" ||
        (beforeBorrower.status === "discoveryError" &&
            beforeBorrower.logs?.at(-1) ===
                "Program " +
                    String(program.programId) +
                    " failed: custom program error: 0x178b" &&
            beforeBorrower.logs.some((log) => log.includes("VaultInvalidLiquidation")));
    if (!expectedBaselineResult)
        throw Error("Unsupported pre-borrower discovery result: " +
            JSON.stringify(beforeBorrower.simulationError));
    const original = bank.vm.getAccount(kit.address(fixtureFeed));
    if (!original.exists ||
        original.programAddress !== "HEvSKofvBgfaexv23kMabbYqxasxU3mQ4ibBMEmJWHny")
        throw Error("Unsupported scenario feed owner");
    const raw = Buffer.from(original.data);
    const disc = createHash("sha256")
        .update("account:Transmissions")
        .digest()
        .subarray(0, 8);
    if (raw.length !== 248 ||
        !raw.subarray(0, 8).equals(disc) ||
        raw[8] !== 2 ||
        raw.readUInt32LE(148) !== 1 ||
        raw.readUInt32LE(152) !== 0 ||
        raw.subarray(106, 138).toString().replace(/\0+$/, "") !== "SOL / USD" ||
        raw[138] !== 8 ||
        raw.readBigUInt64LE(224) !== 0n)
        throw Error("Unsupported Chainlink fixture layout");
    const oracle = async () => readOraclePrice({
        connection: bank.connection,
        signer: READONLY_SIGNER,
        oracle: cfg.oracle,
    });
    const originalQuotes = await oracle();
    const pre = BigInt(originalQuotes.oraclePriceLiquidate.toString());
    const liability = BigInt(plan.debtBaseUnits) * 1000n * 10n ** 15n;
    const collateralValue = BigInt(plan.collateralLamports) * pre;
    if (liability * 1000n <= collateralValue * BigInt(cfg.liquidationThreshold) ||
        liability * 1000n >= collateralValue * BigInt(cfg.liquidationMaxLimit))
        throw Error("Planned LTV no longer inside ordinary liquidation interval");
    const baseline = raw.readBigUInt64LE(216);
    const synthetic = (baseline * 125n) / 100n;
    const fixtureInput = Buffer.from(raw);
    fixtureInput.writeBigUInt64LE(synthetic, 216);
    let openPrice, initialize, operate;
    bank.vm.setAccount({ ...original, data: fixtureInput });
    try {
        openPrice = BigInt((await oracle()).oraclePriceOperate.toString());
        if (openPrice <= pre ||
            liability * 1000n >=
                BigInt(plan.collateralLamports) *
                    openPrice *
                    BigInt(cfg.collateralFactor))
            throw Error("Borrower cannot open at scenario price");
        const op = await getOperateIx({
            vaultId: vault.id,
            positionId: 0,
            connection: bank.connection,
            signer: borrower.publicKey,
            market,
            colAmount: new BN(plan.collateralLamports),
            debtAmount: new BN(plan.debtBaseUnits),
            includeATASetup: false,
            includeWrapSol: false,
        });
        if (op.nftId !== plan.positionId || bank.missing.size)
            throw Error("Incomplete borrower state. Missing: " + [...bank.missing].join(","));
        initialize = sendSetup(bank, borrower, op.ixs.slice(0, 1), op.addressLookupTableAccounts);
        operate = sendSetup(bank, borrower, op.ixs.slice(1), op.addressLookupTableAccounts);
    }
    finally {
        bank.vm.setAccount(original);
    }
    const restored = bank.vm.getAccount(kit.address(fixtureFeed));
    if (!restored.exists ||
        !Buffer.from(restored.data).equals(raw) ||
        BigInt((await oracle()).oraclePriceLiquidate.toString()) !== pre)
        throw Error("Failed to restore captured feed");
    const borrowerDebt = fixtureTokenAmount(bank, debt, borrower.publicKey);
    if (borrowerDebt !== BigInt(plan.debtBaseUnits))
        throw Error("Borrower's actual loan receipt disagrees with plan");
    if ([
        ...strategyMints.map((mint) => fixtureTokenAmount(bank, mint, payer.publicKey)),
        fixtureTokenAmount(bank, stable, reserve.publicKey),
    ].some((x) => x !== 0n))
        throw Error("Strategy or reserve starts with inventory");
    const positionAddress = borrowPda.getPosition(vault.id, plan.positionId, market);
    const position = await program.account.position.fetch(positionAddress);
    if (position.nftId !== plan.positionId ||
        position.vaultId !== vault.id ||
        position.isSupplyOnlyPosition ||
        !position.supplyAmount.gtn(0))
        throw Error("Invalid prepared position");
    return {
        baselineDiscovery: beforeBorrower,
        position: {
            address: String(positionAddress),
            nftMint: String(position.positionMint),
            tick: position.tick,
            tickId: position.tickId,
            rawSupplyUnits: position.supplyAmount.toString(),
            rawDustDebtUnits: position.dustDebtAmount.toString(),
        },
        provenance: "controlled_protocol_fixture",
        positionId: plan.positionId,
        feePayer: String(payer.publicKey),
        borrower: String(borrower.publicKey),
        reserve: String(reserve.publicKey),
        virtualFunding: allocations.map((x) => ({
            role: x.role,
            address: String(x.key),
            lamports: String(x.lamports),
        })),
        borrowerDebtReceived: String(borrowerDebt),
        openingFeed: {
            address: fixtureFeed,
            layoutSource: "smartcontractkit/chainlink-solana@a27c67c797b05aea3770b70f6d8e528c83010526",
            originalAnswer: String(baseline),
            scenarioAnswer: String(synthetic),
            originalHash: createHash("sha256").update(raw).digest("hex"),
            scenarioHash: createHash("sha256").update(fixtureInput).digest("hex"),
            priceAtOpenE15: String(openPrice),
            restoredPriceE15: String(pre),
            publishSlot: String(raw.readBigUInt64LE(200)),
            publishTime: raw.readUInt32LE(208),
        },
        positionPlan: plan,
        setupTransactions: {
            borrowerFunding: setup,
            treasury,
            initialize,
            operate,
        },
    };
}
