import { PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { associatedTokenAddress as ata } from "./derived-address.ts";
import { borrowPda, flashloanPda } from "@jup-ag/lend";
import { quoteFixedLeg } from "./eurc-pools.ts";
import { fixedPoolKeys, type Capture, mints, whirlpoolProgram, twoHopDisc, twoHopWritable } from "./eurc-pool-wire.ts";
import { referenceMarket, referenceMarkets, type ReferenceMarket } from "./market-registry.ts";
import { marketTokens } from "./market-composite.ts";
import { repaymentPath, debtFirstPath, repaymentSteps } from "./market-repayment.ts";
import { marketTokenProgram } from "./market-token.ts";
import { boundedVenueSwap, venueTemplate } from "./repayment-venues.ts";
import { liveMeteoraEnabled, livePools, alternativeProgram } from "./live-meteora.ts";
import { compareVenueRepayments, type VenueEvaluator } from "./venue-repayment-plan.ts";
import type { TransactionInstruction } from "@solana/web3.js";
type Instruction = {
    program: string;
    accounts: string[];
    data: Buffer;
};
type Context = {
    id: number;
    owner: string;
    reserve: string;
    kind: "liquidation" | "cleanup";
    minUsdc: bigint;
    allowedPrincipals: readonly string[];
    principal: string;
    repaymentBank?: Capture;
    fixtureVenue?: {
        engine: VenueEvaluator;
        minimumSeized: bigint;
        debtUsed: bigint;
    };
};
const flash = "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS", vault = String(borrowPda.getVaultsProgramId("main"));
type MarketAddresses = Readonly<{
    id: number;
    col: string;
    debt: string;
    config: string;
    state: string;
    liquidity: string;
    flashAdmin: string;
    flashReserve: string;
    flashPosition: string;
    flashRate: string;
    colReserve: string;
    debtReserve: string;
    supplyPosition: string;
    borrowPosition: string;
    colRate: string;
    debtRate: string;
    claim: string;
    colLiquidityAta: string;
    debtLiquidityAta: string;
}>;
const marketAddresses = new Map<number, MarketAddresses>();
function addressesForMarket(m: ReferenceMarket): MarketAddresses {
    const prior = marketAddresses.get(m.id);
    if (prior && prior.col === m.col && prior.debt === m.debt)
        return prior;
    const col = new PublicKey(m.col), debt = new PublicKey(m.debt), config = borrowPda.getVaultConfig(m.id, "main");
    const liquidity = borrowPda.getLiquidity("main");
    const addresses = Object.freeze({
        id: m.id, col: m.col, debt: m.debt, config: String(config), state: String(borrowPda.getVaultState(m.id, "main")),
        liquidity: String(liquidity), flashAdmin: String(flashloanPda.getFlashloanAdmin("main")),
        flashReserve: String(flashloanPda.getLiquidityReserve(debt, "main")),
        flashPosition: String(flashloanPda.getFlashloanBorrowPosition(debt, "main")),
        flashRate: String(flashloanPda.getRateModel(debt, "main")),
        colReserve: String(borrowPda.getLiquidityReserve(col, "main")),
        debtReserve: String(borrowPda.getLiquidityReserve(debt, "main")),
        supplyPosition: String(borrowPda.getUserSupplyPosition(col, config, "main")),
        borrowPosition: String(borrowPda.getUserBorrowPosition(debt, config, "main")),
        colRate: String(borrowPda.getRateModel(col, "main")), debtRate: String(borrowPda.getRateModel(debt, "main")),
        claim: String(borrowPda.getClaimAccount(col, config, "main")),
        colLiquidityAta: String(ata(col, liquidity, true)), debtLiquidityAta: String(ata(debt, liquidity, true)),
    });
    if (!marketAddresses.has(m.id) && marketAddresses.size >= referenceMarkets.length)
        marketAddresses.delete(marketAddresses.keys().next().value!);
    marketAddresses.set(m.id, addresses);
    return addresses;
}
export function verifyReferenceWire(ixs: Instruction[], c: Context, resolveMarket = referenceMarket) {
    const m = resolveMarket(c.id), usdc = mints[1], tokens = c.id === 3 ? [...mints] : marketTokens(m).map(String);
    const path = repaymentPath(m.col, m.debt);
    const steps = repaymentSteps(path);
    const address = (mint: string, owner = c.owner) => String(ata(new PublicKey(mint), new PublicKey(owner)));
    const dest = address(usdc, c.reserve);
    const final = ixs.at(-1);
    if (c.owner === c.reserve || !final || final.program !== String(TOKEN_PROGRAM_ID) ||
        final.accounts.join() !== [address(usdc), usdc, dest, c.owner].join() ||
        final.data.length !== 10 || final.data[0] !== 12 || final.data[9] !== 6 ||
        c.minUsdc <= 0n || final.data.readBigUInt64LE(1) !== c.minUsdc ||
        ixs.slice(0, -1).some(ix => ix.accounts.includes(dest) || ix.accounts.includes(c.reserve)))
        throw Error("Unauthorized market reserve transfer");
    function verifySwap(ix: Instruction, idx: number, cleanup: boolean) {
        const { via, leg } = steps[idx];
        const aToB = idx === 1 && cleanup && !debtFirstPath(path) ? !leg.aToB : leg.aToB;
        if (via) {
            const k = ix?.accounts, d = ix?.data, token = String(TOKEN_PROGRAM_ID);
            if (!ix || ix.program !== String(whirlpoolProgram) || k.length !== 24 || d.length !== 60 ||
                !d.subarray(0, 8).equals(twoHopDisc) || k[0] !== via.pool || k[1] !== leg.pool ||
                k[2] !== m.col || k[3] !== mints[0] || k[4] !== usdc || k.slice(5, 8).some(x => x !== token) ||
                k[8] !== address(m.col) || k[13] !== address(usdc) || k[14] !== c.owner ||
                k[23] !== "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" || d[24] !== Number(cleanup) ||
                d[25] !== 0 || d[26] !== 1 || d[59] !== 0 || d.readBigUInt64LE(8) === 0n || d.readBigUInt64LE(16) === 0n)
                throw Error("Invalid two-hop programs, assets, transfer accounts or bounds");
            const price = (pos: number) => d.readBigUInt64LE(pos) + (d.readBigUInt64LE(pos + 8) << 64n);
            if (price(27) !== (cleanup ? 79226673515401279992447579055n : 0n) || price(43) !== (cleanup ? 4295048016n : 0n))
                throw Error("Unexpected two-hop price limits");
            return;
        }
        if (!ix || ix.program !== String(whirlpoolProgram) || ix.accounts.length !== 15 ||
            ix.accounts[0] !== String(marketTokenProgram(leg.mintA)) || ix.accounts[1] !== String(marketTokenProgram(leg.mintB)) ||
            ix.accounts[2] !== "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" ||
            ix.accounts[3] !== c.owner || ix.accounts[4] !== leg.pool || ix.accounts[5] !== leg.mintA ||
            ix.accounts[6] !== leg.mintB || ix.accounts[7] !== address(leg.mintA) || ix.accounts[9] !== address(leg.mintB) ||
            ix.data.length !== 43 || ix.data.toString("hex", 0, 8) !== "2b04ed0b1ac91e62" ||
            ix.data[40] !== Number(cleanup) || ix.data[41] !== Number(aToB) || ix.data[42] !== 0 ||
            ix.data.readBigUInt64LE(8) === 0n || ix.data.readBigUInt64LE(16) === 0n)
            throw Error("Invalid market swap program, pool, direction or token account");
        const limit = ix.data.readBigUInt64LE(24) + (ix.data.readBigUInt64LE(32) << 64n);
        if (limit !== (cleanup ? (aToB ? 4295048016n : 79226673515401279992447579055n) : 0n))
            throw Error("Unexpected swap price limit");
    }
    if (c.kind === "cleanup") {
        let previous = -1;
        for (const ix of ixs.slice(0, -1)) {
            const idx = steps.findIndex(s => s.via ? s.via.pool === ix.accounts[0] : s.leg.pool === ix.accounts[4]);
            if (idx <= previous)
                throw Error("Unreviewed or duplicated cleanup pool");
            verifySwap(ix, idx, true);
            previous = idx;
        }
        return;
    }
    if (!c.allowedPrincipals.includes(c.principal) || !/^\d{1,20}$/.test(c.principal) || BigInt(c.principal) <= 0n)
        throw Error("Unqualified market principal");
    const borrow = tokens.length * 2;
    const swapCount = ixs.length - borrow - 4;
    if (c.fixtureVenue ? ![1, 2].includes(swapCount) : swapCount !== steps.length)
        throw Error("Unexpected market instruction count");
    for (const [i, mint] of tokens.entries()) {
        const close = ixs[2 * i], create = ixs[2 * i + 1];
        const program = String(marketTokenProgram(mint));
        if (close.program !== program || close.data.toString("hex") !== "09" ||
            close.accounts.join() !== [address(mint), c.owner, c.owner].join() ||
            create.program !== String(ASSOCIATED_TOKEN_PROGRAM_ID) || create.data.length !== 0 ||
            create.accounts.join() !== [c.owner, address(mint), c.owner, mint, String(SystemProgram.programId), program].join())
            throw Error("Invalid market inventory reset");
    }
    const principal = BigInt(c.principal), liq = ixs[borrow + 1];
    const fixed = addressesForMarket(m), liquidityProgram = "jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC";
    const spl = marketTokenProgram(m.debt);
    const flashAccounts = [c.owner, fixed.flashAdmin, address(m.debt), m.debt,
        fixed.flashReserve, fixed.flashPosition, fixed.flashRate, fixed.debtLiquidityAta, fixed.liquidity, liquidityProgram, spl,
        ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram.programId, SYSVAR_INSTRUCTIONS_PUBKEY].map(String);
    for (const [ix, disc] of [[ixs[borrow], "67134e18f009873f"], [ixs.at(-2)!, "d52f998954f35ee8"]] as const)
        if (ix.program !== flash || ix.data.length !== 16 || ix.data.toString("hex", 0, 8) !== disc ||
            ix.data.readBigUInt64LE(8) !== principal || ix.accounts.join() !== flashAccounts.join())
            throw Error("Invalid market flash loan");
    const lendingAccounts = [c.owner, address(m.debt), c.owner, address(m.col), fixed.config, fixed.state,
        m.col, m.debt, m.oracle, liq.accounts[9], fixed.colReserve, fixed.debtReserve,
        fixed.supplyPosition, fixed.borrowPosition, fixed.colRate, fixed.debtRate, fixed.claim,
        fixed.liquidity, liquidityProgram, fixed.colLiquidityAta, fixed.debtLiquidityAta, marketTokenProgram(m.col), spl, SystemProgram.programId,
        ASSOCIATED_TOKEN_PROGRAM_ID, "jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc", ...m.sources.map(s => s.address)].map(String);
    if (liq.program !== vault || liq.data.length !== 43 || liq.data.toString("hex", 0, 8) !== "dfb3e27d302e274a" ||
        liq.data.readBigUInt64LE(8) !== principal || liq.data.subarray(16, 32).every(b => b === 0) ||
        liq.data.toString("hex", 32, 39) !== "00010104000000" ||
        liq.data[39] !== m.sources.length || liq.accounts.length !== 26 + liq.data.subarray(39).reduce((a, b) => a + b, 0) ||
        liq.accounts.slice(0, lendingAccounts.length).join() !== lendingAccounts.join())
        throw Error("Invalid market liquidation target or floor");
    const liveLeg = (index: number) => !c.fixtureVenue && liveMeteoraEnabled(c.id, c.repaymentBank?.slot ?? 0) &&
        alternativeProgram(ixs[borrow + 2 + index]?.program);
    if (!c.fixtureVenue)
        steps.forEach((_, i) => { if (!liveLeg(i))
            verifySwap(ixs[borrow + 2 + i], i, false); });
    if (c.fixtureVenue && !c.repaymentBank)
        throw Error("Missing venue review bank");
    if (c.repaymentBank) {
        const bank = c.repaymentBank;
        const admin = bank.accounts[fixed.flashAdmin];
        const data = Buffer.from(admin?.data[0] ?? "", "base64");
        if (!admin || admin.executable || admin.owner !== flash || data.length < 93 ||
            data.toString("hex", 0, 8) !== "a2a12d1c835bca58" ||
            new PublicKey(data.subarray(40, 72)).toBase58() !== liquidityProgram)
            throw Error("Unqualified flash fee state");
        const fee = (principal * BigInt(data.readUInt16LE(73)) + 9999n) / 10000n;
        if (c.fixtureVenue) {
            const { engine, minimumSeized, debtUsed } = c.fixtureVenue;
            if (engine.bank.slot !== bank.slot || String(engine.signer) !== c.owner || debtUsed <= 0n || debtUsed > principal)
                throw Error("Invalid isolated review bank or debt use");
            const owned = new Set(tokens);
            const routes = compareVenueRepayments({ ...engine, pools: engine.pools.filter(p => owned.has(p.mintA) && owned.has(p.mintB)) }, m.col, m.debt, debtUsed + fee, c.minUsdc, minimumSeized, 3).routes;
            const route = routes.find(r => r.swaps.length === swapCount && r.swaps.every((sw, i) => {
                const actual = ixs[borrow + 2 + i], expected = sw.instruction;
                return actual.program === String(expected.programId) && actual.data.equals(expected.data) &&
                    actual.accounts.join() === expected.keys.map(k => String(k.pubkey)).join();
            }));
            if (!route)
                throw Error("Swap wire differs from independently simulated venue routes");
            return { fee, swaps: route.swaps.map(s => ({ amountOut: String(s.quote.tokenOut), maximumIn: String(s.quote.tokenMaxIn) })),
                maximumCollateralIn: route.maximumCollateralIn, venueInstructions: route.swaps.map(s => s.instruction) };
        }
        const payer = new PublicKey(c.owner);
        const finalIsCash = debtFirstPath(path);
        let needed = finalIsCash ? c.minUsdc : principal + fee;
        const swaps: {
            amountOut: string;
            maximumIn: string;
        }[] = [];
        const venueInstructions: TransactionInstruction[] = [];
        for (let index = steps.length - 1; index >= 0; index--) {
            if (index === 0)
                needed += finalIsCash ? principal + fee : c.minUsdc;
            const { via, leg } = steps[index], ix = ixs[borrow + 2 + index], pool = bank.accounts[leg.pool];
            if (!pool)
                throw Error("Missing reviewed pool state");
            const keys = fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, pool, payer);
            const quote = quoteFixedLeg(bank, payer, leg, needed, 3);
            let expected = keys, maximum = quote.tokenMaxIn;
            if (liveLeg(index)) {
                const source = leg.aToB ? leg.mintA : leg.mintB, destination = leg.aToB ? leg.mintB : leg.mintA;
                const venue = livePools.find(p => p.program === ix.program && [p.mintA, p.mintB].includes(source) && [p.mintA, p.mintB].includes(destination));
                if (via || !venue)
                    throw Error("Unqualified repayment venue or direction");
                const template = venueTemplate(bank, venue, payer, source);
                if (ix.data.length !== template.instruction.data.length)
                    throw Error("Invalid live venue instruction length");
                const cap = ix.data.readBigUInt64LE(template.maximumInOffset);
                if (cap === 0n || cap >= maximum)
                    throw Error("Venue input exceeds competitive ceiling");
                const canonical = boundedVenueSwap(template, needed, cap);
                if (!ix.data.equals(canonical.data) || ix.accounts.join() !== canonical.keys.map(k => String(k.pubkey)).join())
                    throw Error("Live venue wire differs from independent bank reconstruction");
                venueInstructions.push(canonical);
                swaps.unshift({ amountOut: String(needed), maximumIn: String(cap) });
                needed = cap;
                continue;
            }
            if (via) {
                const state = bank.accounts[via.pool];
                if (!state)
                    throw Error("Missing reviewed bridge state");
                const a = fixedPoolKeys(via.pool, via.mintA, via.mintB, via.aToB, state, payer);
                expected = [a[4], keys[4], a[6], a[5], keys[6], a[1], a[0], keys[1], a[9], a[10], a[8], keys[8], keys[10],
                    keys[9], a[3], ...a.slice(11, 14), ...keys.slice(11, 14), a[14], keys[14], a[2]];
                maximum = quoteFixedLeg(bank, payer, via, maximum, 3).tokenMaxIn;
            }
            if (!expected.every((key, i) => key === ix.accounts[i]))
                throw Error("State-derived swap account mismatch");
            if (ix.data.readBigUInt64LE(8) !== needed || ix.data.readBigUInt64LE(16) !== maximum)
                throw Error("State-derived repayment amount mismatch");
            swaps.unshift({ amountOut: String(needed), maximumIn: String(maximum) });
            needed = maximum;
        }
        return { fee, swaps, maximumCollateralIn: needed, venueInstructions };
    }
}
export function verifyReferencePrivileges(ixs: Instruction[], owner: string, market: number, staticAccounts: readonly string[], role: (i: number) => number, resolveMarket = referenceMarket, reviewedVenues?: TransactionInstruction[]) {
    const writable = new Set([owner]);
    const used = new Set<string>();
    for (const ix of ixs) {
        used.add(ix.program);
        ix.accounts.forEach(key => used.add(key));
        let indices: number[];
        const venue = reviewedVenues?.find(v => String(v.programId) === ix.program && v.data.equals(ix.data) &&
            v.keys.map(k => String(k.pubkey)).join() === ix.accounts.join());
        if (venue)
            indices = venue.keys.flatMap((k, i) => k.isWritable ? [i] : []);
        else if (ix.program === flash)
            indices = [0, 1, 2, 4, 5, 7];
        else if (ix.program === vault && ix.data.toString("hex", 0, 8) === "a25b3917e45d6f15")
            indices = [0, 2];
        else if (ix.program === vault) {
            indices = [0, 1, 3, 5, 9, 10, 11, 12, 13, 16, 19, 20];
            for (let i = 26 + resolveMarket(market).sources.length; i < ix.accounts.length; i++)
                indices.push(i);
        }
        else if (ix.program === String(whirlpoolProgram))
            indices = ix.data.subarray(0, 8).equals(twoHopDisc) ? twoHopWritable : [4, 7, 8, 9, 10, 11, 12, 13, 14];
        else if (ix.program === String(ASSOCIATED_TOKEN_PROGRAM_ID))
            indices = [0, 1];
        else if (ix.program === String(TOKEN_PROGRAM_ID) || ix.program === String(marketTokenProgram(resolveMarket(market).debt)))
            indices = ix.data[0] === 9 ? [0, 1] : [0, 2];
        else if (ix.program === String(SystemProgram.programId) && market === 3)
            indices = [0, 1];
        else
            throw Error("Unknown reference program privileges");
        for (const i of indices)
            writable.add(ix.accounts[i]);
    }
    if (staticAccounts.length !== used.size || staticAccounts.some((key, i) => !used.has(key) || role(i) !== (key === owner ? 3 : writable.has(key) ? 1 : 0)) ||
        ixs.some(ix => writable.has(ix.program)))
        throw Error("Unauthorized compiled account privileges");
}
