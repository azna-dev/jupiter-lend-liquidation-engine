import { fixtureIdentities } from "./fixture-identities.ts";
export { fixtureIdentities, fixturePublicActor } from "./fixture-identities.ts";
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT } from "@solana/spl-token";
import { borrowPda } from "@jup-ag/lend";
import { getOperateIx, getVaultsProgram, readOraclePrice, READONLY_SIGNER, } from "@jup-ag/lend/borrow";
import BN from "bn.js";
export const fixtureVault = {
    id: 1,
    col: String(NATIVE_MINT),
    debt: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
};
export const eurcVault = {
    id: 3,
    col: String(NATIVE_MINT),
    debt: "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr",
};
export const eurUsdFeed = "6GAPXtBGkRY81eUPevQpyhmm6oyT7tdFnHHHLxvZ8SAT";
export const fixtureFeed = "CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt";
export type BorrowerPlan = {
    collateralLamports: string;
    debtBaseUnits: string;
    capturedOraclePriceE15: string;
    collateralFactorPermille: number;
    liquidationThresholdPermille: number;
    liquidationMaxPermille: number;
    positionId: number;
};
export async function captureBorrowerDependencies(connection: Connection, vault = fixtureVault) {
    const { payer, borrower, reserve } = fixtureIdentities();
    const vaultId = vault.id, market = "main" as const;
    const program = getVaultsProgram({
        connection,
        signer: READONLY_SIGNER,
        market,
    });
    const config = await program.account.vaultConfig.fetch(borrowPda.getVaultConfig(vaultId, market));
    const rates = await readOraclePrice({
        connection,
        signer: READONLY_SIGNER,
        oracle: config.oracle,
    });
    const price = BigInt(rates.oraclePriceLiquidate.toString());
    if (rates.oracleSources.length !== (vault.id === 3 ? 2 : 1) ||
        (vault.id === 3 &&
            !(String(rates.oracleSources[1].source) === eurUsdFeed &&
                rates.oracleSources[1].invert)) ||
        rates.oracleSources[0].invert ||
        String(rates.oracleSources[0].source) !== fixtureFeed ||
        String(config.supplyToken) !== vault.col ||
        String(config.borrowToken) !== vault.debt ||
        !(config.collateralFactor < config.liquidationThreshold &&
            config.liquidationThreshold < config.liquidationMaxLimit)) {
        throw Error("Unsupported vault/oracle or invalid ratios for the controlled scenario");
    }
    const collateral = vault.id === 3 ? 400000000000n : 80000000000n;
    const targetPermille = BigInt(Math.floor((config.liquidationThreshold + config.liquidationMaxLimit) / 2));
    const debt = (collateral * price * targetPermille) / (10n ** 15n * 1000n * 1000n);
    const op = await getOperateIx({
        vaultId,
        positionId: 0,
        market,
        signer: borrower.publicKey,
        connection,
        colAmount: new BN(String(collateral)),
        debtAmount: new BN(String(debt)),
        includeATASetup: false,
        includeWrapSol: false,
    });
    const addresses = new Set(op.ixs.flatMap((ix) => [
        String(ix.programId),
        ...ix.keys.map((k) => String(k.pubkey)),
    ]));
    for (const k of [
        payer.publicKey,
        borrower.publicKey,
        reserve.publicKey,
        READONLY_SIGNER,
    ])
        addresses.add(String(k));
    for (const owner of [
        payer.publicKey,
        borrower.publicKey,
        reserve.publicKey,
    ]) {
        for (const mint of [
            NATIVE_MINT,
            new PublicKey(fixtureVault.debt),
            new PublicKey(vault.debt),
        ]) {
            addresses.add(String(getAssociatedTokenAddressSync(mint, owner)));
        }
    }
    for (const key of op.addressLookupTableAddresses)
        addresses.add(String(key));
    const plan: BorrowerPlan = {
        collateralLamports: String(collateral),
        debtBaseUnits: String(debt),
        capturedOraclePriceE15: String(price),
        collateralFactorPermille: config.collateralFactor,
        liquidationThresholdPermille: config.liquidationThreshold,
        liquidationMaxPermille: config.liquidationMaxLimit,
        positionId: op.nftId,
    };
    return { addresses: [...addresses], plan };
}
