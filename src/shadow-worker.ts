import { ActorBankReceiver, type ActorBankFrame } from "./actor-bank-frame.ts";
import { channel } from "node:diagnostics_channel";
import { parentPort } from "node:worker_threads";
import { applyCapture, configureWorkerVM, primeShadowRuntime, withCandidateCapture, candidateRuntimeStatus, retireCandidateRuntime, assessHealth, markets, type ShadowCapture, } from "./shadow-bank.ts";
import type { ResidentViewIdentity } from "./resident-bank.ts";
import { WorkerAccountVM } from "./worker-account-vm.ts";
if (parentPort) {
    configureWorkerVM(() => new WorkerAccountVM());
    const port = parentPort;
    const bankReceiver = new ActorBankReceiver();
    const frames = channel("jupiter.actor.bank-frame");
    let active = false;
    let retiring = false;
    port.on("message", async (msg: {
        id: number;
        capture: ShadowCapture;
        actorBankFrame?: ActorBankFrame;
        ids: number[];
        candidate?: boolean;
        sizeProbe?: {
            market: number;
            owner: string;
            principals: string[];
        };
        draft?: import("./actor-market-plan.ts").DraftRequest;
        actorJob?: import("./actor-market-plan.ts").ActorJob;
        revalidate?: boolean;
        nativeActorHealth?: boolean;
        managedRefill?: boolean;
        marketId?: number;
        qualified?: string[];
        threshold?: number;
        studyOnly?: boolean;
        maximumFromPriorQualification?: string;
        warm?: "health" | "candidate";
        actorWarm?: boolean;
        trial?: boolean;
        runtimeView?: ResidentViewIdentity;
        usdMark?: {
            slot: number;
            lower: string;
            solUpper: string;
            usdcUpper: string;
            eurcUpper: string;
            atMs: number;
        };
    }) => {
        if (active || retiring) {
            retireCandidateRuntime("Worker received a request while occupied or retiring");
            retiring = true;
            port.postMessage({ id: msg.id, error: "Worker is occupied or retiring", retire: true });
            return;
        }
        active = true;
        const reply = (result: unknown, includeRuntime = false) => {
            const runtime = includeRuntime ? candidateRuntimeStatus() : undefined;
            retiring = runtime?.retirementRequired === true;
            port.postMessage({ id: msg.id, result, runtime, retire: retiring });
        };
        try {
            if (msg.warm) {
                if (msg.warm === "candidate") {
                    await import("./market-simulation.ts");
                    if (msg.actorWarm) {
                        (await import("./actor-market-plan.ts")).prepareActorWorker();
                        if (msg.trial)
                            await (await import("./venue-quote-work.ts")).warmSolUsdcVenues();
                    }
                }
                else if (msg.actorWarm) {
                    (await import("./actor-liquidation.ts")).prepareLiquidationKernels();
                }
                primeShadowRuntime(msg.warm === "candidate", { trial: msg.trial === true, actor: msg.actorWarm === true });
                reply(true, msg.warm === "candidate");
                return;
            }
            if (msg.sizeProbe && msg.runtimeView) {
                const { probeLiquidatableSize } = await import("./actor-market-plan.ts");
                const p = msg.sizeProbe;
                reply(await probeLiquidatableSize(msg.capture, p.market, p.owner, p.principals, msg.runtimeView), true);
                return;
            }
            if (msg.draft) {
                const { buildMarketDraft } = await import("./actor-market-plan.ts");
                const result = await buildMarketDraft(msg.capture, msg.draft);
                if (result.status === "draft-needs-accounts")
                    retireCandidateRuntime("Draft requires uncaptured accounts");
                reply(result, true);
                return;
            }
            if (msg.candidate) {
                const completed = (result: {
                    status: string;
                }) => {
                    if (result.status === "incompleteClosure")
                        retireCandidateRuntime("Candidate requires uncaptured accounts");
                    reply({ ...result, runtime: candidateRuntimeStatus() }, true);
                };
                if (msg.actorJob) {
                    if (!msg.marketId || !msg.runtimeView) {
                        completed({ status: "actorRouteUnavailable" });
                        return;
                    }
                    const { prepareActorMarket } = await import("./actor-market-plan.ts");
                    let capture = msg.capture;
                    if (msg.runtimeView.source === "native-completed") {
                        const frame = msg.actorBankFrame;
                        if (!frame || capture)
                            throw Error("Native actor job requires one bank frame");
                        capture = bankReceiver.decode(frame, { marketId: msg.marketId, runtimeView: msg.runtimeView, actorJob: msg.actorJob }, msg.id);
                        if (frames.hasSubscribers)
                            frames.publish({ version: frame.version, id: frame.id, base: frame.base, rows: frame.rowCount,
                                changed: frame.edits, bytes: frame.body.byteLength, transfers: 1 });
                    }
                    completed(await prepareActorMarket(capture, msg.marketId, msg.qualified ?? [], msg.runtimeView, msg.actorJob));
                    return;
                }
                if (msg.marketId !== undefined && msg.marketId !== 3) {
                    const market = markets.find(v => v.id === msg.marketId);
                    if (!market)
                        throw Error("Unknown candidate market");
                    const { evaluateMarketCapture } = await import("./market-simulation.ts");
                    const result = await evaluateMarketCapture(msg.capture, market, msg.usdMark, msg.qualified, msg.threshold, msg.runtimeView);
                    completed(result);
                    return;
                }
                const candidate = await import("./shadow-candidate.ts");
                const result = await candidate.evaluateCandidate(msg.capture, msg.usdMark, msg.maximumFromPriorQualification, msg.studyOnly === true, msg.runtimeView);
                completed(result);
            }
            else {
                const inspect = async (bank: ReturnType<typeof applyCapture>) => {
                    const results = [];
                    for (const id of msg.ids) {
                        const v = markets.find((m) => m.id === id)!;
                        try {
                            results.push({
                                id,
                                band: await assessHealth(bank, msg.capture, v, msg.nativeActorHealth),
                            });
                        }
                        catch (e) {
                            results.push({ id, error: String(e) });
                        }
                    }
                    return results;
                };
                const results = msg.revalidate
                    ? await withCandidateCapture(msg.capture, inspect, msg.runtimeView)
                    : await inspect(applyCapture(msg.capture));
                reply(results, msg.revalidate === true);
            }
        }
        catch (e) {
            retireCandidateRuntime("Worker job failed: " + String(e));
            retiring = true;
            port.postMessage({ id: msg.id, error: String(e), retire: true, runtime: candidateRuntimeStatus() });
        }
        finally {
            active = false;
        }
    });
    port.postMessage({ ready: true });
}
