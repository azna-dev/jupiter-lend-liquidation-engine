import { reviewedTip } from "./tip-recipients.ts";
import * as kit from "@solana/kit";
import { Connection, PublicKey, TransactionInstruction, SystemProgram } from "@solana/web3.js";
import type { ActorPlan } from "./actor-market-plan.ts";
import { actorEconomics, type ActorFunds } from "./actor-economics.ts";
import { planDigest, routeFor } from "./prepared-opportunity.ts";
import { requiredActorLayout, verifyActorLayout } from "./actor-layout.ts";
import { verifyReferenceWire, verifyReferencePrivileges } from "./market-wire.ts";
import { certifyMissingBranch } from "./eurc-branch.ts";
import { eurcReserveUnits } from "./eurc-composite.ts";
import { referenceMarket, referenceMints, referenceDecimals } from "./market-registry.ts";
import { discover } from "./discovery.ts";
import { readMarketState } from "./market-state.ts";
import type { FinancialPreparation } from "./financial-preparation.ts";
import { tokenMovements, marketSwapFlow } from "./live-flows.ts";
import { DLMM, MANIFEST } from "./repayment-venues.ts";
import { buildMarketRepayment, repaymentPath } from "./market-repayment.ts";
import { liveMeteoraAlternative, alternativeProgram } from "./live-meteora.ts";
type Scope = {
    owner: string;
    reserve: string;
    market: number;
    principal: string;
    slot: number;
    sourceSlot: number;
    experimentalMarketDecisions?: boolean;
    blockhash: string;
    lastHeight: number;
    activation: string;
    policySha256: string;
    funds: ActorFunds;
    planning: NonNullable<FinancialPreparation["planning"]>;
    context: FinancialPreparation;
    now: number;
};
export async function inspectActorAuthorization(sdk: Connection, plan: ActorPlan, scope: Scope) {
    const { owner, reserve, principal, slot, sourceSlot, market: id, context, planning } = scope;
    const { content: c } = plan, { terms: t, authority: a } = c;
    if (planDigest(c) !== plan.digest || !planning.risk || !planning.funds || !planning.qualified ||
        c.kind !== "state-issued-current-bank" || id !== c.marketId || t.principal !== principal || a.owner !== owner || a.reserve !== reserve ||
        a.activation !== scope.activation || a.policySha256 !== scope.policySha256 || a.contextId !== context.id ||
        a.expiresAtMs !== context.expiresAtMs || scope.now > context.expiresAtMs || c.witness.installed.generation !== context.generation ||
        c.witness.installed.slot !== sourceSlot || c.blockhash.blockhash !== scope.blockhash || c.blockhash.lastValidBlockHeight !== scope.lastHeight ||
        planDigest(c.liabilityLimits) !== planDigest(planning.risk) || planDigest(planning.funds) !== planDigest(scope.funds))
        throw Error("Actor authorization scope changed");
    const ownerKey = new PublicKey(owner), market = referenceMarket(id), policy = planning.policy, tip = planning.tip ?? 0;
    const bytes = Buffer.from(c.route.messageBase64, "base64");
    const route = routeFor(bytes);
    if (planDigest(route) !== planDigest(c.route) || route.accounts[0].address !== owner || route.blockhash !== scope.blockhash)
        throw Error("Actor authorization message identity changed");
    const tx: kit.Transaction = { messageBytes: kit.getCompiledTransactionMessageEncoder().encode(kit.getCompiledTransactionMessageDecoder().decode(bytes)) as kit.TransactionMessageBytes, signatures: { [kit.address(owner)]: null } };
    const wire = Buffer.from(kit.getTransactionEncoder().encode(tx)).toString("base64");
    const state = await readMarketState(sdk, market, ownerKey, slot, scope.blockhash, undefined, scope.experimentalMarketDecisions);
    let deployedThreshold: number | undefined;
    if ("bindThreshold" in t && t.bindThreshold) {
        const defaultAttempt = await discover(sdk, id, state.poolBank.slot, ownerKey, BigInt(principal), undefined, undefined, undefined, scope.blockhash);
        if (defaultAttempt.status !== "discoveryError" || !defaultAttempt.logs?.some(line => line.includes("Error Code: VaultTickNotFound.")))
            throw Error("Actor threshold substitution lacks a protocol failure");
        deployedThreshold = state.threshold;
    }
    const layout = await requiredActorLayout(sdk, id, state.poolBank.slot, state.oracleRate, deployedThreshold);
    const ixs = route.instructions.map(ix => ({ program: ix.program, accounts: ix.accounts.map(k => k.address), data: Buffer.from(ix.dataHex, "hex") }));
    const liq = ixs.findIndex(ix => ix.data.toString("hex", 0, 8) === "dfb3e27d302e274a");
    if (liq < 1)
        throw Error("Missing actor liquidation");
    const lend = ixs[liq];
    verifyActorLayout(layout, lend.accounts, lend.data, market.sources.length);
    const hasBranch = ixs[0].data.toString("hex", 0, 8) === "a25b3917e45d6f15";
    const sdkIx = (n: number) => new TransactionInstruction({ programId: new PublicKey(ixs[n].program), data: ixs[n].data,
        keys: route.instructions[n].accounts.map(k => ({ pubkey: new PublicKey(k.address), isSigner: k.role >= 2, isWritable: (k.role & 1) === 1 })) });
    const branch = hasBranch ? await certifyMissingBranch(sdk, sdkIx(0), sdkIx(liq), ownerKey, BigInt(principal), state.poolBank.slot, id === 3 ? undefined : id) : null;
    if ((id === 3 && branch && planning.branchProfile !== branch.profile) || (id !== 3 && tip !== 0))
        throw Error("Unsupported actor maintenance or delivery scope");
    if (Boolean(branch) !== Boolean(t.branch) || branch && (branch.address !== t.branch!.address || branch.branchId !== t.branch!.branchId ||
        String(branch.rentLamports) !== t.branch!.rentLamports))
        throw Error("Actor branch cost or identity mismatch");
    const m = planning.marks;
    const surplus = eurcReserveUnits(policy, { slot: m.slot, solUpperMicroUsd: BigInt(m.upperPrices.SOL),
        usdcLowerMicroUsd: BigInt(m.prices[referenceMints[1]]), eurcUpperMicroUsd: BigInt(m.upperPrices[market.debt]) }, branch?.rentLamports ?? 0n);
    if (String(surplus) !== t.reserveUsdcFloor)
        throw Error("Actor reserve policy changed");
    const body = ixs.slice(hasBranch ? 1 : 0);
    if (ixs.slice(liq + 1, -2).some(ix => alternativeProgram(ix.program))) {
        const baseline = buildMarketRepayment(state.poolBank, ownerKey, repaymentPath(market.col, market.debt), BigInt(principal) + BigInt(t.flashFee), surplus, (1n << 64n) - 1n, 3);
        const choice = await liveMeteoraAlternative(state.poolBank, ownerKey, baseline, policy, ixs.slice(liq + 1, -2).map(ix => ix.program));
        if (choice && choice.maximumCollateralIn > BigInt(t.minimumSeized))
            throw Error("Selected repayment exceeds guaranteed collateral");
        if (!choice || choice.swaps.some((sw, i) => String(sw.instruction.programId) !== ixs[liq + 1 + i].program || !sw.instruction.data.equals(ixs[liq + 1 + i].data)))
            throw Error("Independent live Meteora quote changed");
    }
    if (tip) {
        const ix = body[6];
        if (id !== 3 || !ix || ix.program !== String(SystemProgram.programId) || ix.accounts.join() !== [owner, reviewedTip("helius")].join() ||
            ix.data.length !== 12 || ix.data.readUInt32LE() !== 2 || ix.data.readBigUInt64LE(4) !== BigInt(tip))
            throw Error("Unapproved actor tip");
        body.splice(6, 1);
    }
    const repayment = verifyReferenceWire(body, { id, owner, reserve, kind: "liquidation", minUsdc: surplus, allowedPrincipals: planning.qualified,
        principal, repaymentBank: state.poolBank });
    if (!repayment || repayment.fee !== BigInt(t.flashFee) || repayment.maximumCollateralIn !== BigInt(t.maximumCollateralIn) ||
        lend.data.readBigUInt64LE(16) + (lend.data.readBigUInt64LE(24) << 64n) !== BigInt(t.collateralPerDebt))
        throw Error("Actor repayment amount or floor changed");
    verifyReferencePrivileges(ixs, owner, id, route.accounts.map(k => k.address), n => route.accounts[n].role, referenceMarket, repayment.venueInstructions);
    if ("swaps" in t) {
        const assets = { collateral: { mint: market.col, decimals: referenceDecimals(market.col) }, debt: { mint: market.debt, decimals: referenceDecimals(market.debt) },
            reserve: { mint: referenceMints[1], decimals: 6 } };
        if (id === 3 || planDigest(t.assets) !== planDigest(assets) || t.borrowIndex !== liq - 1 || t.usedProposal ||
            planDigest(t.swaps) !== planDigest(repayment.swaps) || BigInt(t.minimumSeized) !== BigInt(t.collateral) * BigInt(10000 - policy.collateralHaircutBps) / 10000n ||
            (t.branch && (t.branch.marketId !== id || t.branch.profile !== branch?.profile || t.branch.slot !== sourceSlot)))
            throw Error("Actor market terms differ from independent review");
    }
    else if (id !== 3 || t.maximumUsdc !== repayment.swaps[1]?.maximumIn || t.guaranteedUnused !== "0")
        throw Error("Actor EURC terms changed");
    const economics = actorEconomics(id, t, planning.qualified, scope.funds, scope.funds, policy, m, planning.risk, tip + (planning.senderTipReserveLamports ?? 0));
    if (planDigest(economics) !== planDigest(c.economics))
        throw Error("Actor wallet economics changed");
    return { tx, wire, branch, minReserve: surplus, repayment, ixs, liq, terms: t, haircut: policy.collateralHaircutBps, marketId: id, bank: state.poolBank };
}
export function verifyActorEffects(result: Awaited<ReturnType<typeof inspectActorAuthorization>>, groups: any[], keys: readonly string[], postDebt: bigint) {
    const { terms: t, liq, ixs, repayment } = result, lending = ixs[liq];
    const sum = tokenMovements(groups, keys, lending.accounts[22] === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" ? new Set([lending.accounts[1]]) : undefined);
    const principal = BigInt(t.principal), paid = sum(liq, "src", lending.accounts[1]), seized = sum(liq, "dst", lending.accounts[3]);
    if (sum(liq - 1, "dst", lending.accounts[1]) !== principal || sum(ixs.length - 2, "src", lending.accounts[1]) !== principal + repayment.fee ||
        paid !== BigInt(t.debtUsed) || seized * BigInt(10000 - result.haircut) / 10000n !== BigInt(t.minimumSeized) ||
        ("collateral" in t && seized !== BigInt(t.collateral)) || (result.marketId === 3 && postDebt !== principal - paid))
        throw Error("Independent actor liquidation effects differ");
    repayment.swaps.forEach((quote, n) => {
        const index = liq + 1 + n, ix = ixs[index];
        const { debit: used, credit: received } = ix.program === DLMM ?
            { debit: sum(index, "src", ix.accounts[4]), credit: sum(index, "dst", ix.accounts[5]) } : ix.program === MANIFEST ? { debit: sum(index, "src", ix.accounts[ix.data[17] === 1 ? 3 : 4]), credit: sum(index, "dst", ix.accounts[ix.data[17] === 1 ? 4 : 3]) } : marketSwapFlow(sum, index, ix.accounts, ix.data);
        if (used <= 0n || used > BigInt(quote.maximumIn) || (ix.program === MANIFEST ? received < BigInt(quote.amountOut) : received !== BigInt(quote.amountOut)))
            throw Error("Independent actor swap effects differ");
    });
}
