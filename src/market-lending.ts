import { withRequestPurpose } from "./execution-latency.ts";
import type { ActorFlashloan } from "./actor-flashloan.ts";
import BN from "bn.js";
import { Connection, PublicKey } from "@solana/web3.js";
import { getFlashloanIx } from "@jup-ag/lend/flashloan";
import { getLiquidateIx } from "@jup-ag/lend/borrow";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { borrowPda } from "@jup-ag/lend";
import { marketTokenProgram } from "./market-token.ts";
import { bindMarketTicks } from "./market-ticks.ts";
import type { SealedLiquidation } from "./discovery.ts";
export async function marketLending(connection: Connection, signer: PublicKey, vault: {
    id: number;
    col: string;
    debt: string;
}, principal: bigint, minCollateralPerDebt: bigint, thresholdTick?: number, sealed?: SealedLiquidation, actorLoan?: ActorFlashloan) {
    if (principal <= 0n || principal >= 2n ** 64n || minCollateralPerDebt <= 0n)
        throw Error("Invalid protected liquidation size or collateral floor");
    const params = { connection, signer, market: "main" as const, includeATASetup: false };
    const amount = new BN(principal.toString());
    const collateral = new PublicKey(vault.col), debt = new PublicKey(vault.debt);
    const [loan, liquidation] = await Promise.all([
        actorLoan ? actorLoan(debt, principal) : withRequestPurpose("flashLoanSdk", () => getFlashloanIx({ ...params, amount, asset: debt, includeWrapSol: false })),
        sealed ? sealed(minCollateralPerDebt) : withRequestPurpose("protectedLiquidationSdk", () => getLiquidateIx({ ...params, vaultId: vault.id, debtAmount: amount,
            colPerUnitDebt: new BN(minCollateralPerDebt.toString()), to: signer, absorb: false })),
    ]);
    const accounts = liquidation.accounts;
    if (!accounts.supplyToken.equals(collateral) || !accounts.borrowToken.equals(debt)
        || !accounts.supplyTokenProgram.equals(marketTokenProgram(collateral)) || !accounts.borrowTokenProgram.equals(marketTokenProgram(debt))
        || !accounts.vaultConfig.equals(borrowPda.getVaultConfig(vault.id, "main"))
        || !accounts.vaultState.equals(borrowPda.getVaultState(vault.id, "main"))
        || !accounts.to.equals(signer) || !accounts.signer.equals(signer)
        || !accounts.toTokenAccount.equals(getAssociatedTokenAddressSync(collateral, signer, false, accounts.supplyTokenProgram))
        || !accounts.signerTokenAccount.equals(getAssociatedTokenAddressSync(debt, signer, false, accounts.borrowTokenProgram)))
        throw Error("Lending accounts do not match the selected market and trader");
    if (loan.setupIxs.length || loan.cleanupIxs.length || !liquidation.ixs.length
        || ![loan.borrowIx, loan.paybackIx].every(ix => ix.programId.toBase58() === "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS")
        || !liquidation.ixs.every(ix => ix.programId.toBase58() === "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi"))
        throw Error("Unexpected lending program or flash-loan setup");
    return { loan, liquidation: sealed || thresholdTick === undefined ? liquidation :
            await bindMarketTicks(liquidation, connection, signer, vault.id, thresholdTick) };
}
