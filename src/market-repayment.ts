import type { NativeQuote } from "./actor-quote.ts";
import { PublicKey } from "@solana/web3.js";
import { fixedPoolKeys, boundedSwap, boundedTwoHop, type Capture } from "./eurc-pool-wire.ts";
import { quoteFixedLeg, type FixedLeg } from "./eurc-pools.ts";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL = "So11111111111111111111111111111111111111112";
const JUPSOL = "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v";
const JUPSOL_SOL_POOL = "DtYKbQELgMZ3ihFUrCcCs9gy4djcUuhwgR7UpxVpP2Tg";
const legs: FixedLeg[] = [
    [JUPSOL_SOL_POOL, SOL, JUPSOL, 9, 9, false],
    ["Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", "So11111111111111111111111111111111111111112", USDC, 9, 6, true],
    ["HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM", "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", USDC, 8, 6, true],
    ["55BrDTCLWayM16GwrMEQU57o4PTm6ceF9wavSdNZcEiy", "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", USDC, 8, 6, true],
    ["4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", USDC, 6, 6, true],
    ["ArisQNcbjXPJD7RgPRvysatX3xcfHPTbcTkfD8kDoZ9i", USDC, "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", 6, 6, true],
    ["4fuUiYxTQ6QCrdSq9ouBYcTM7bqSwYTSyLueGZLTy4T4", USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 6, 6, true],
    ["AxqAWNZqozhTn2pkDPgpf5kc5DeBuhLKKNWnt3dLrxdi", "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", USDC, 6, 6, false],
    ["bTnKHSTSDY49nKZpBfMuYpMDziodqvRQCNBMzKjJGhe", "jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v", USDC, 9, 6, true],
    ["5hWJUNTtEtKmKgDXpthJXXRRmJrz5vJ7uJzrUNVdrwLg", USDC, "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", 6, 9, false],
    ["6NUiVmsNjsi4AfsMsEiaezsaV9N4N1ZrD4jEnuWNRvyb", "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4", USDC, 6, 6, true],
    ["4tgA77vUnDaTADqGJYhJYT1Qf8nnukxFGohoXR3tzPau", "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD", USDC, 6, 6, false],
    ["9RqDTfwCx2SgxsvKpspQHc38HUo3B6hRd3oR9JR966Ps", "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", USDC, 6, 6, false],
    ["EbGwM46wxy7EYuwhYrLN1UQPpG15FoEamQvzdMPJLwP6", "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH", "CtzPWv73Sn1dMGVU3ZtLv9yWSyUAanBni19YWDaznnkn", 6, 8, false],
].map(([p, a, b, da, db, ab]) => ({ pool: String(p), mintA: String(a), mintB: String(b), decimalsA: Number(da), decimalsB: Number(db), aToB: ab === true }));
export function repaymentPath(collateral: string, debt: string) {
    function directed(input: string, output: string) {
        const leg = legs.find(l => (l.mintA === input && l.mintB === output) || (l.mintB === input && l.mintA === output));
        if (!leg)
            return undefined;
        const aToB = leg.mintA === input;
        return aToB === leg.aToB ? leg : { ...leg, aToB };
    }
    const first = directed(collateral, USDC);
    const second = directed(USDC, debt);
    if (collateral === JUPSOL && (debt === USDC || second)) {
        const bridge = [directed(JUPSOL, SOL)!, directed(SOL, USDC)!];
        return second ? [...bridge, second] : bridge;
    }
    if (!first && second) {
        const directDebt = directed(collateral, debt);
        if (directDebt)
            return [directDebt, { ...second, aToB: !second.aToB }];
    }
    if (!first || (debt !== USDC && !second))
        throw Error("No pinned fixed-pool repayment path");
    return second ? [first, second] : [first];
}
export function debtFirstPath(path: FixedLeg[]) {
    const last = path.at(-1)!;
    return path.length === 2 && path[0].pool !== JUPSOL_SOL_POOL && (last.aToB ? last.mintB : last.mintA) === USDC;
}
export function repaymentSteps(path: FixedLeg[]): {
    leg: FixedLeg;
    via?: FixedLeg;
}[] {
    if (path[0]?.pool !== JUPSOL_SOL_POOL)
        return path.map(leg => ({ leg }));
    if (![2, 3].includes(path.length) || path[0].aToB || path[0].mintA !== SOL || path[0].mintB !== JUPSOL ||
        path[1].mintA !== SOL || path[1].mintB !== USDC || !path[1].aToB)
        throw Error("Unreviewed two-hop settlement route");
    return [{ via: path[0], leg: path[1] }, ...path.slice(2).map(leg => ({ leg }))];
}
export function buildMarketRepayment(bank: Capture, signer: PublicKey, path: FixedLeg[], debtNeeded: bigint, protectedUsdc: bigint, minimumSeized: bigint, slippageBps: number, nativeQuote?: NativeQuote) {
    const steps = repaymentSteps(path);
    if (debtNeeded <= 0n || protectedUsdc <= 0n || minimumSeized <= 0n || ![1, 2].includes(steps.length))
        throw Error("Incomplete repayment bounds");
    const debtFirst = debtFirstPath(path);
    let needed = debtFirst ? protectedUsdc : debtNeeded;
    const reverse = [];
    const readQuote = (leg: FixedLeg, out: bigint) => nativeQuote ? nativeQuote(bank, signer, leg, out, slippageBps) : {
        quote: quoteFixedLeg(bank, signer, leg, out, slippageBps),
        keys: fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, bank.accounts[leg.pool]!, signer)
    };
    for (let i = steps.length - 1; i >= 0; i--) {
        if (i === 0)
            needed += debtFirst ? debtNeeded : protectedUsdc;
        const { via, leg } = steps[i], final = readQuote(leg, needed);
        const first = via ? readQuote(via, final.quote.tokenMaxIn) : undefined;
        const maximum = first?.quote.tokenMaxIn ?? final.quote.tokenMaxIn;
        const instruction = via && first ? boundedTwoHop(first.keys, final.keys, via.aToB, leg.aToB, false, needed, maximum) :
            boundedSwap(final.keys, leg.aToB, false, needed, maximum);
        reverse.push({ quote: { tokenOut: needed, tokenMaxIn: maximum }, instruction });
        needed = maximum;
    }
    if (needed > minimumSeized)
        throw Error(`Repayment cannot be funded from guaranteed seized collateral (required ${needed}, guaranteed ${minimumSeized} base units)`);
    return { swaps: reverse.reverse(), maximumCollateralIn: needed, protectedUsdc };
}
