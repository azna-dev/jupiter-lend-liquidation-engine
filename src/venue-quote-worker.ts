import { parentPort } from "node:worker_threads";
import { PublicKey } from "@solana/web3.js";
import { buildMarketRepayment, repaymentPath } from "./market-repayment.ts";
import { liveMeteoraAlternative } from "./live-meteora.ts";
import { mints } from "./eurc-pool-wire.ts";
import type { VenueQuoteJob } from "./venue-quote-work.ts";
import "./venue-simulation.ts";
parentPort!.postMessage("loaded");
parentPort!.on("message", async (job: VenueQuoteJob) => {
    try {
        const owner = new PublicKey(job.owner);
        const base = buildMarketRepayment(job.bank, owner, repaymentPath(mints[0], job.debtMint), job.repay, job.surplus, (1n << 64n) - 1n, 3);
        const better = await liveMeteoraAlternative(job.bank, owner, base, job.policy, job.programs);
        parentPort!.postMessage(better?.swaps.map(sw => ({ program: String(sw.instruction.programId),
            out: sw.quote.tokenOut, max: sw.quote.tokenMaxIn })) ?? null);
    }
    catch {
        parentPort!.postMessage(null);
    }
});
