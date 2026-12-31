import { Worker } from "node:worker_threads";
import { PublicKey } from "@solana/web3.js";
import { DLMM, MANIFEST, ORCA, boundedVenueSwap, venueTemplate } from "./repayment-venues.ts";
import { livePools } from "./live-meteora.ts";
import { boundedSwap, fixedPoolKeys, mints, type Capture } from "./eurc-pool-wire.ts";
import { repaymentPath, type buildMarketRepayment } from "./market-repayment.ts";
import { quoteFixedLeg } from "./eurc-pools.ts";
import type { CompositePolicy } from "./composite-policy.ts";
export type VenueQuoteJob = {
    bank: Capture;
    owner: string;
    debtMint: string;
    repay: bigint;
    surplus: bigint;
    programs: string[];
    policy: CompositePolicy;
};
type Leg = {
    program: string;
    out: bigint;
    max: bigint;
};
type Result = Leg[] | null;
type Lane = {
    worker: Worker;
    loaded: Promise<void>;
    finish?: (r: Result) => void;
};
const lanes = new Map<string, Lane>();
function laneFor(id: string) {
    let lane = lanes.get(id);
    if (!lane) {
        const worker = new Worker(new URL("./venue-quote-worker.ts", import.meta.url), { env: { JUPITER_METEORA_REPAYMENT: "1" } });
        let resolve!: () => void;
        const loaded = new Promise<void>(ready => { resolve = ready; });
        const entry: Lane = { worker, loaded };
        lane = entry;
        lanes.set(id, entry);
        worker.on("message", (result: Result | "loaded") => {
            if (result === "loaded") {
                resolve();
                return;
            }
            const finish = entry.finish;
            entry.finish = undefined;
            worker.unref();
            finish?.(result);
        });
        const retire = () => { resolve(); if (lanes.get(id) === entry)
            lanes.delete(id); entry.finish?.(null); entry.finish = undefined; };
        worker.on("error", retire);
        worker.on("exit", retire);
        worker.unref();
    }
    return lane;
}
export async function warmSolUsdcVenues() {
    await Promise.all([DLMM, MANIFEST].map(async (id) => {
        const lane = laneFor(id);
        lane.worker.ref();
        try {
            await lane.loaded;
        }
        finally {
            if (!lane.finish)
                lane.worker.unref();
        }
    }));
}
function dispatch(job: VenueQuoteJob): Promise<Result> {
    const lane = laneFor(job.programs.join("/"));
    if (lane.finish)
        return Promise.resolve(null);
    const active = lane;
    return new Promise(resolve => {
        active.finish = resolve;
        active.worker.ref();
        try {
            active.worker.postMessage(job);
        }
        catch {
            active.finish = undefined;
            active.worker.unref();
            resolve(null);
        }
    });
}
export function prepareVenueQuotes(input: Omit<VenueQuoteJob, "programs">) {
    const alternatives = input.debtMint === mints[1] ? [[DLMM], [MANIFEST]] :
        [[DLMM, MANIFEST], [MANIFEST, MANIFEST]];
    const ready: Leg[][] = [];
    const pending = alternatives.map(programs => dispatch({ ...input, programs }).then(result => { if (result)
        ready.push(result); }));
    return { repay: input.repay, surplus: input.surplus, ready, finished: Promise.all(pending) };
}
export function materializeVenueChoice(bank: Capture, owner: PublicKey, debt: string, base: ReturnType<typeof buildMarketRepayment>, legs: Leg[]) {
    const path = repaymentPath(mints[0], debt);
    if (legs.length !== path.length || legs[0].max >= base.maximumCollateralIn)
        return;
    const swaps = [...base.swaps];
    for (let i = legs.length - 1; i >= 0; i--) {
        const leg = path[i], { program, out, max } = legs[i];
        const expected = i === 0 && legs.length === 2 ? base.protectedUsdc + swaps[1].quote.tokenMaxIn : base.swaps[i].quote.tokenOut;
        if (expected !== out || max <= 0n)
            return;
        if (program === ORCA && out === base.swaps[i].quote.tokenOut && max === base.swaps[i].quote.tokenMaxIn)
            continue;
        const ceiling = quoteFixedLeg(bank, owner, leg, out, 3).tokenMaxIn;
        if (program === ORCA) {
            if (max !== ceiling)
                return;
            const keys = fixedPoolKeys(leg.pool, leg.mintA, leg.mintB, leg.aToB, bank.accounts[leg.pool]!, owner);
            swaps[i] = { instruction: boundedSwap(keys, leg.aToB, false, out, max), quote: { tokenOut: out, tokenMaxIn: max } };
        }
        else {
            const pool = livePools.find(p => p.program === program && [p.mintA, p.mintB].includes(leg.mintA) && [p.mintA, p.mintB].includes(leg.mintB));
            if (!pool || max >= ceiling)
                return;
            const template = venueTemplate(bank, pool, owner, leg.aToB ? leg.mintA : leg.mintB);
            swaps[i] = { instruction: boundedVenueSwap(template, out, max), quote: { tokenOut: out, tokenMaxIn: max } };
        }
    }
    return { ...base, swaps, maximumCollateralIn: legs[0].max };
}
