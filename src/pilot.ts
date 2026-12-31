import { fundingShadowHealthy } from "./shadow-study-plan.ts";
import { standingControl } from "./standing-control.ts";
import { reserveStandingObservation, settleStandingObservation } from "./standing-observation.ts";
import { FinancialPreparationUnavailable } from "./financial-preparation.ts";
import { randomUUID } from "node:crypto";
import { readFile as readAsync } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, } from "node:fs";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Ledger, pilot } from "./ledger.ts";
import { runway, serviceBudget, type State } from "./runway.ts";
import { capitalPreflight, digest, genesis, policy, pilotFile, verifyProof, signOperatorMessage, verifyMessage, } from "./pilot-preflight.ts";
import { read, releaseIdentity, approveProposal, senderTrialTerms, verifyActivation, matchDeployment, deferredObserver, type Proposal, } from "./pilot-release.ts";
import { assertHostAuthority, inspectHostAuthority, verifyObserverReceipt, publishHostHeartbeat, } from "./host-fence.ts";
import { deliver } from "./ops.ts";
import { referenceMarkets } from "./market-registry.ts";
import { startReplay } from "./replay-recorder.ts";
import { recordExecutionTimings } from "./latency-journal.ts";
import { Connection } from "@solana/web3.js";
import { LiveRpc, pilotDeliveryPath } from "./live-delivery.ts";
import { verifyDeployments } from "./eurc-composite.ts";
import { fundingMessage, fundingTransfer, matchesFundingQuote, recordFundingTransfers, type FundingQuote } from "./pilot-funding.ts";
const argv = process.argv.slice(2);
const flag = (k: string, d = "") => argv.includes(k) ? (argv[argv.indexOf(k) + 1] ?? "") : d;
const fmt = (obj: unknown) => JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? String(v) : v), 2);
const state = resolve(process.env.PILOT_STATE_DIR ?? "data/pilot");
const publicDir = process.env.PILOT_PUBLIC_DIR ?? "/etc/liquidation-engine/public";
const ledgerPath = join(state, "live.sqlite");
const trader = process.env.PILOT_TRADING_PUBLIC_KEY ?? "";
const reserve = process.env.PILOT_RESERVE_PUBLIC_KEY ?? "";
const credential = join(process.env.CREDENTIALS_DIRECTORY ?? "/run/secrets", "trader.json");
const activationPath = flag("--activation", process.env.PILOT_ACTIVATION_PATH ?? "/etc/liquidation-engine/activation.json");
const pHash = digest(readFileSync(pilotFile));
function fail(message: string): never {
    throw Error(message);
}
function need(v: unknown, msg: string): asserts v {
    if (!v)
        fail(msg);
}
function readProof(role: "trader" | "reserve") {
    const file = role === "trader" && !existsSync(join(publicDir, "trader-proof.json"))
        ? "reports/execution/trader-proof.json"
        : join(publicDir, role + "-proof.json");
    const p = read(file);
    return (p.trader === trader &&
        p.role === role &&
        p.address === (role === "trader" ? trader : reserve) &&
        verifyProof(p));
}
function identities() {
    need(trader &&
        reserve &&
        trader !== reserve &&
        readProof("trader") &&
        readProof("reserve"), "Two independently verified public wallet identities required");
}
const operating = read("config/operating-budget.json");
const subscription = operating.initialSubscription;
function openLedger() {
    need(trader && reserve && trader !== reserve, "Set verified trading and reserve public keys");
    const ledger = new Ledger(ledgerPath, {
        owner: trader,
        reserve,
        mode: "live",
        experiment: "mainnet-execution",
        session: "execution-session",
        profile: policy.route,
        timezone: "UTC",
        subscriptions: process.env.HELIUS_VERIFIED_PLAN ?? "unverified",
    });
    ledger.atomic(() => {
        runway(ledger);
        if (!ledger.db
            .prepare("SELECT id FROM service_budget WHERE id=?")
            .get(subscription.id)) {
            const amount = BigInt(subscription.amountMicroUsd);
            serviceBudget(ledger, subscription.id, amount, subscription.review, "planned");
            serviceBudget(ledger, subscription.id, amount, subscription.review, "committed");
        }
    });
    return ledger;
}
function observerEvidence(stage: Proposal["stage"], expected?: string, host?: ReturnType<typeof assertHostAuthority>) {
    if (stage === "standing") {
        need(process.env.JUPITER_OBSERVER_STATE_SOURCE === "native-primary" &&
            process.env.JUPITER_OBSERVER_VIEW_SOCKET === "/run/liquidation-feed/feed.sock" &&
            process.env.PILOT_LOCAL_CONTROL === "1", "Primary native feed and private operator control required");
        return digest("Primary managed Deshred and Riptide native-primary with private owner admission v1");
    }
    if (stage === "first30" && (expected === deferredObserver ||
        (expected === undefined && !existsSync(join(publicDir, "observer-receipt.json")))))
        return deferredObserver;
    const auth = host ?? assertHostAuthority();
    const raw = readFileSync(join(publicDir, "observer-receipt.json")), pub = readFileSync(join(publicDir, "observer.pub"), "utf8"), r = JSON.parse(raw.toString());
    verifyObserverReceipt(raw, readFileSync(join(publicDir, "observer-receipt.sig")), pub, {
        grantSha256: auth.grantSha256,
        hostId: auth.hostId,
        bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
        observerHostId: r.observerHostId,
    });
    return digest(Buffer.concat([raw, Buffer.from(pub)]));
}
function operationalGate(stage: Proposal["stage"], expectedObserver?: string, funding = false) {
    identities();
    const host = assertHostAuthority(funding ? "funding" : "execution");
    const release = releaseIdentity();
    if (release.branchProfile && stage !== "first30" && !(stage === "standing" && release.standingTested))
        throw Error("Release lacks qualification for this operating mode");
    need(release.controlled.passed && release.tested && release.evidence, "Matching EURC qualification and tested release required");
    return { release, host, observer: observerEvidence(stage, expectedObserver, host) };
}
async function verifyFinalizedRoute(minSlot = 0) {
    const endpoint = process.env.HELIUS_RPC_URL!;
    const rpc = new LiveRpc(endpoint);
    await rpc.genesis();
    const connection = new Connection(endpoint, { fetch: rpc.sdkFetch, disableRetryOnRateLimit: true });
    return verifyDeployments(connection, minSlot, "finalized");
}
async function propose(db: Ledger): Promise<Proposal> {
    const stage = flag("--stage", "first30");
    need(stage === "first30" || stage === "continuous72" || stage === "standing", "Invalid pilot stage");
    const standard = argv.includes("--end-submission-experiment");
    need(!standard || (stage === "standing" && !process.env.EXECUTOR_SENDER_ROUTES), "Standard submission requires standing authorization and disabled sender racing");
    const { release, observer, host: auth } = operationalGate(stage);
    await verifyFinalizedRoute();
    if (stage === "continuous72") {
        need(hasTable(db.db, "live_cycles") &&
            db.db
                .prepare("SELECT id FROM live_cycles WHERE state='closed' LIMIT 1")
                .get(), "First settled pilot cycle and recovery review required");
    }
    need(!db.active() && !db.db.prepare("SELECT id FROM pending").get(), "Settle outstanding reservations and investigate any financial halt first");
    const now = Date.now();
    return {
        ...(stage === "standing" ? { version: 2 as const, stage: "standing" as const, expiresMs: null } :
            { version: 1 as const, stage, expiresMs: now + (stage === "first30" ? 30 * 60000 : 72 * 3600000) }),
        ...(standard && { submissionMode: "standard" as const }),
        ...(stage === "standing" && process.env.EXECUTOR_SENDER_ROUTES && { senderTrial: senderTrialTerms }),
        genesis,
        route: policy.route,
        trader,
        reserve,
        hostId: auth.hostId,
        generation: auth.generation,
        policy: pHash,
        code: release.code,
        qualification: release.evidence!,
        observer,
        issuedMs: now,
        id: randomUUID(),
    };
}
function hasTable(db: DatabaseSync, t: string) {
    return !!db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(t);
}
function totals() {
    if (!existsSync(ledgerPath))
        return {
            initialized: false,
            submissions: 0,
            signatures: [],
            netExecutionMicroUsd: "0",
            netBusinessMicroUsd: "0",
            operatingEnvelopeMicroUsd: policy.operatingEnvelopeMicroUsd,
            incurredMicroUsd: "0",
            committedMicroUsd: subscription.amountMicroUsd,
            availableAfterKnownCommitmentsMicroUsd: String(BigInt(operating.envelopeMicroUsd) -
                BigInt(subscription.amountMicroUsd)),
            pending: [],
            unsettledCycles: [],
            signedCandidate: null,
            halt: null,
        };
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
        const identity = db.prepare("SELECT * FROM identity").get();
        need(identity?.mode === "live", "Wrong ledger provenance");
        const rows = db.prepare("SELECT kind,amount,cost FROM entries").all();
        let net = 0n, infra = 0n, inventory = 0n, rent = 0n;
        for (const r of rows) {
            const a = BigInt(String(r.amount)), c = BigInt(String(r.cost));
            if (r.kind === "execution")
                net += a - c;
            if (r.kind === "infrastructure")
                infra += a;
            if (r.kind === "inventory")
                inventory += a;
            if (r.kind === "rent")
                rent += a;
        }
        const sig = hasTable(db, "lifecycle")
            ? db
                .prepare("SELECT signature,phase,attempts,terminal FROM lifecycle ORDER BY rowid DESC")
                .all()
            : [];
        const budget = hasTable(db, "service_budget")
            ? db.prepare("SELECT * FROM service_budget").all()
            : [];
        const earmarked = budget
            .filter((s) => s.state === "committed" || s.state === "planned")
            .reduce((sum, s) => sum + BigInt(String(s.amount)), 0n);
        const pending = db.prepare("SELECT * FROM pending").all();
        const unsettledCycles = hasTable(db, "live_cycles") ? db.prepare("SELECT id,state,liquidation,cleanup,attempts FROM live_cycles WHERE state!='closed'").all() : [];
        const signedCandidate = hasTable(db, "live_intents") && hasTable(db, "lifecycle") ? db.prepare(`SELECT l.signature,l.quote_deadline,i.activation FROM pending p
       JOIN lifecycle l ON l.signature=p.id JOIN live_intents i ON i.hash=l.message_hash
       WHERE i.kind='liquidation' AND l.phase='signed' AND l.attempts=0 AND l.terminal=0
       AND l.quote_deadline>? LIMIT 1`).get(Date.now()) ?? null : null;
        const downside = pending.reduce((sum, p) => sum + BigInt(String(p.downside)), 0n);
        return {
            initialized: true,
            budget,
            availableAfterKnownCommitmentsMicroUsd: String(BigInt(operating.envelopeMicroUsd) +
                net +
                infra +
                inventory -
                earmarked -
                downside -
                rent),
            identity,
            submissions: sig.filter((s) => Number(s.attempts) > 0).length,
            dispatchAttempts: sig.reduce((n, s) => n + Number(s.attempts), 0),
            signatures: sig,
            netExecutionMicroUsd: String(net),
            inventoryMicroUsd: String(inventory),
            recoverableRentMicroUsd: String(rent),
            netBusinessMicroUsd: String(net + infra + inventory),
            incurredMicroUsd: String(-infra),
            pending,
            unsettledCycles,
            signedCandidate,
            halt: db.prepare("SELECT * FROM incidents WHERE active=1").get() ?? null,
        };
    }
    finally {
        db.close();
    }
}
function shadowEvidence() {
    const roots = [state, resolve("reports")];
    const dirs = roots.filter(existsSync).flatMap((root) => readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith("shadow-"))
        .map((d) => join(root, d.name)));
    if (!process.env.PILOT_STATE_DIR)
        dirs.push(resolve("data/observer-service/run"));
    const reports = dirs
        .flatMap((d) => {
        for (const n of ["summary.json", "checkpoint.json"]) {
            const file = join(d, n);
            if (existsSync(file)) {
                try {
                    const r = read(file);
                    if (r.marketSummaries?.some((m: any) => m.id === 3))
                        return [{ file, r }];
                }
                catch { }
            }
        }
        return [];
    })
        .sort((a, b) => b.r.endedAt - a.r.endedAt);
    return reports[0];
}
export function pilotStatus() {
    const release = releaseIdentity(), host = inspectHostAuthority(), financial = totals(), shadow = shadowEvidence(), blockers = [];
    if (!release.controlled.passed || !release.tested)
        blockers.push("release qualification");
    try {
        identities();
    }
    catch {
        blockers.push("trader and reserve ownership enrollment");
    }
    if (!host.ok)
        blockers.push("encrypted deployment and execution fence");
    let observer: string | null = null;
    try {
        const proposal = existsSync(activationPath) && readFileSync(activationPath).length
            ? read(activationPath).proposal : null;
        observer = observerEvidence(proposal?.stage ?? "first30", proposal?.observer);
    }
    catch {
        blockers.push("independent outage and recovery receipt");
    }
    if (!existsSync(credential))
        blockers.push("protected signer credential on execution host");
    let activationId: string | null = null;
    if (!existsSync(activationPath))
        blockers.push("explicit signed operator activation");
    else
        try {
            const a = read(activationPath);
            verifyActivation(a, Date.now());
            need(a.proposal.route === policy.route, "Operator grant market scope differs from deployed policy");
            need(host.ok && release.evidence, "Unverified deployment");
            matchDeployment(a.proposal, {
                trader,
                reserve,
                hostId: host.hostId,
                generation: host.generation,
                code: release.code,
                qualification: release.evidence,
                policy: pHash,
                observer: observerEvidence(a.proposal.stage, a.proposal.observer),
            });
            activationId = a.proposal.id;
        }
        catch {
            blockers.push("valid operator activation");
        }
    const balancesFile = existsSync(join(state, "capital.json"))
        ? join(state, "capital.json")
        : "reports/execution/capital.json";
    const capital = existsSync(balancesFile) ? read(balancesFile) : null;
    if (!capital ||
        capital.trader !== trader ||
        capital.reserve !== reserve ||
        (policy.route === "reference-markets" && capital.marketScope !== policy.route) ||
        capital.missingAtasIncludingReserve ||
        capital.shortfallLamports ||
        !capital.tradeInventoryEmpty ||
        !Number.isFinite(Date.parse(capital.checkedAt)))
        blockers.push("funded native fee float and all token accounts for the selected markets");
    const lastAge = shadow ? Date.now() - shadow.r.endedAt : null;
    const quotePath = join(state, "funding-preflight.json");
    const quote = existsSync(quotePath) ? read(quotePath) : null;
    const validQuote = !!quote && host.ok && release.controlled.passed && release.tested &&
        matchesFundingQuote(quote, { code: release.code, qualification: release.evidence,
            trader, reserve, policySha256: pHash, grantSha256: host.grantSha256 });
    const proofPath = validQuote
        ? join(state, "funding-quotes", digest(fundingMessage(quote)) + ".confirmation.json")
        : "";
    const confirmed = validQuote && existsSync(proofPath) ? read(proofPath) : null;
    const fundingState = !validQuote ? "FUNDING_UNQUALIFIED" :
        !quote.fundingLamports ? "EXISTING_BALANCE_SUFFICIENT_AT_QUOTE" :
            confirmed?.quoteSignature === quote.signature && confirmed.state === "FUNDING_CONFIRMED"
                ? "FUNDING_CONFIRMED" : "FUNDING_PENDING";
    const covered = !!shadow && (!release.marketPrincipals || shadow.r.referenceRelease === release.code) &&
        shadow.r.knownDeployment?.seal === release.fixture &&
        fundingShadowHealthy(shadow.r, Date.now());
    const settling = financial.unsettledCycles.length > 0;
    const executing = financial.pending.length > 0;
    return {
        route: policy.route,
        qualifiedMarketPrincipals: release.tested ? release.marketPrincipals : undefined,
        qualifiedPrincipalsEurcUnits: release.tested && release.controlled.passed ? release.controlled.principals : [],
        controlledFixturePrincipalsEurcUnits: release.controlled.principals,
        controlled: release.controlled.passed,
        testedRelease: release.tested,
        code: release.code,
        policySha256: pHash,
        host,
        observer,
        blockers,
        fundingQualified: validQuote,
        fundingState,
        activationReady: blockers.length === 0 && !financial.halt && !settling && !executing,
        lastCapitalCheck: capital,
        capitalCheckAgeMs: capital ? Date.now() - Date.parse(capital.checkedAt) : null,
        observationAgeMs: lastAge,
        marketState: covered ? shadow.r.status : "NO_CURRENT_COVERAGE",
        market: shadow
            ? {
                status: shadow.r.status,
                endpointObservationEnded: shadow.r.endedAt,
                source: shadow.file,
                counts: shadow.r.counts,
            }
            : null,
        financial,
        liveState: financial.halt
            ? "FINANCIAL_HALT"
            : settling ? "SETTLING"
                : !blockers.length && financial.signedCandidate?.activation === activationId && activationId
                    ? "CANDIDATE_ADMISSIBLE"
                    : executing ? "EXECUTING"
                        : blockers.length
                            ? "OPERATIONAL_BLOCKERS"
                            : covered && shadow?.r.status === "WAITING_FOR_ELIGIBLE_STATE"
                                ? "WAITING_FOR_ELIGIBLE_STATE" : "RECHECK_FUNDS_AND_ELIGIBILITY",
        secondary: release.marketPrincipals ? referenceMarkets.filter(m => m.id !== 3).map(m => ({
            market: m.name, state: release.tested && release.marketPrincipals?.[m.id]?.length ? "QUALIFIED" : "OBSERVATION_ONLY",
        })) : [
            { market: "SOL/USDC", state: "CONTROLLED_ONLY" },
            { market: "cbBTC/USDC", state: "OBSERVATION_ONLY" },
            { market: "JUP/USDC", state: "OBSERVATION_ONLY" },
        ],
    };
}
function allocateObservation(db: Ledger, grant: Proposal) {
    if (grant.version !== 1)
        throw Error("Timed allocation requires a pilot grant");
    return db.atomic(() => {
        db.db.exec("CREATE TABLE IF NOT EXISTS pilot_observation_allocations (activation TEXT PRIMARY KEY, credits INTEGER, attempts INTEGER)");
        const previous = db.db
            .prepare("SELECT credits, attempts FROM pilot_observation_allocations WHERE activation=?")
            .get(grant.id);
        const attempts = Number(previous?.attempts ?? 0);
        const dailyFraction = (grant.expiresMs - grant.issuedMs) / 86400000;
        const remaining = Math.ceil(60000 * dailyFraction) - Number(previous?.credits ?? 0);
        need(attempts < 4 && remaining > 0, "Observation budget exhausted");
        const credits = attempts === 3 ? remaining : Math.max(1, Math.floor(remaining * 0.9));
        db.db
            .prepare("INSERT INTO pilot_observation_allocations VALUES(?,?,1) ON CONFLICT(activation) DO UPDATE SET credits=credits+excluded.credits,attempts=attempts+1")
            .run(grant.id, credits);
        return {
            credits,
            reconcileMs: 6000,
            maxCandidates: Math.max(3, Math.ceil((24 * dailyFraction) / 4)),
            trafficBytes: Math.ceil((3000000000 * dailyFraction) / 4),
            diskBytes: Math.max(1000000, Math.ceil((134217728 * dailyFraction) / 4)),
        };
    });
}
async function run(command: string) {
    if (command === "status" || command === "report" || command === "readiness") {
        const pulse = join(state, "live-status.json");
        const saved = existsSync(pulse) ? read(pulse) : null;
        const now = Date.now();
        if (saved &&
            now >= saved.at &&
            now - saved.at <= 10000 &&
            !inspectHostAuthority().ok)
            console.log(fmt({
                ...saved.report,
                financial: totals(),
                sampledAt: saved.at,
                source: "running executor",
            }));
        else
            console.log(fmt(pilotStatus()));
        return;
    }
    if (command === "funding") {
        const { release, observer, host } = operationalGate("first30", undefined, true);
        const observation = shadowEvidence();
        need(observation &&
            observation.file.startsWith(state + "/") &&
            observation.file.endsWith("/checkpoint.json") &&
            (!release.marketPrincipals || observation.r.referenceRelease === release.code) &&
            observation.r.knownDeployment?.seal === release.fixture &&
            fundingShadowHealthy(observation.r, Date.now()), "Healthy current production shadow evidence required");
        const book = totals();
        need(!book.halt && !book.pending.length && !book.unsettledCycles.length, "Resolve financial halt, outstanding signature or unsettled inventory");
        const bank = await capitalPreflight(trader, reserve);
        need(bank.tradeInventoryEmpty, "Reconcile existing trading inventory");
        const deploymentSlot = await verifyFinalizedRoute(bank.slot);
        const quote: FundingQuote = { state: "READY_FOR_FUNDING", at: new Date().toISOString(),
            host, code: release.code, qualification: release.evidence!, policySha256: pHash,
            trader, reserve, deploymentCheckSlot: deploymentSlot, fundingLamports: bank.shortfallLamports, capital: bank };
        const challenge = fundingMessage(quote);
        const proof = signOperatorMessage(credential, (address) => {
            need(address === trader, "Mounted trader identity mismatch");
            return challenge;
        });
        need(verifyMessage(trader, challenge, proof.signature), "Mounted trader proof failed");
        const latest = shadowEvidence();
        need(latest?.file === observation.file && latest.r.knownDeployment?.seal === release.fixture &&
            (!release.marketPrincipals || latest.r.referenceRelease === release.code) &&
            fundingShadowHealthy(latest.r, Date.now()), "Shadow coverage ended during funding preflight");
        const report = {
            ...quote,
            quoteId: digest(challenge),
            fixture: release.fixture,
            observer,
            challenge: challenge.toString(),
            signature: proof.signature,
            shadow: observation.file,
            shadowEndedAt: latest.r.endedAt,
            natural: latest.r.status,
            liveAuthorized: false,
        };
        const tmp = join(state, "funding-preflight.json.tmp");
        const quotes = join(state, "funding-quotes");
        mkdirSync(quotes, { recursive: true, mode: 0o700 });
        writeFileSync(join(quotes, report.quoteId + ".json"), fmt(report) + "\n", { flag: "wx", mode: 0o600 });
        writeFileSync(tmp, fmt(report) + "\n", { mode: 0o600 });
        renameSync(tmp, join(state, "funding-preflight.json"));
        console.log(fmt(report));
        return;
    }
    if (command === "approve") {
        need(flag("--proposal") && flag("--reserve-key") && flag("--out"), "Expected --proposal --reserve-key --out on reserve owner's computer");
        const p = read(flag("--proposal"));
        const signed = approveProposal(p, flag("--reserve-key"));
        writeFileSync(flag("--out"), fmt(signed) + "\n", {
            flag: "wx",
            mode: 0o600,
        });
        return;
    }
    if (command === "manifest") {
        console.log(fmt(await capitalPreflight(trader, reserve || undefined)));
        return;
    }
    if (command === "accounts" && !argv.includes("--apply")) {
        console.log(fmt(await capitalPreflight(trader, reserve || undefined)));
        return;
    }
    if (command === "reconcile" && argv.includes("--funding-signature")) {
        const host = assertHostAuthority(), release = releaseIdentity();
        identities();
        const select = flag("--quote-id");
        need(!select || /^[a-f0-9]{64}$/.test(select), "Invalid funding quote ID");
        const q = read(select ? join(state, "funding-quotes", select + ".json") : join(state, "funding-preflight.json"));
        need(release.tested && release.controlled.passed && matchesFundingQuote(q, {
            grantSha256: host.grantSha256, code: release.code, qualification: release.evidence,
            policySha256: pHash, trader, reserve,
        }) && q.fundingLamports > 0 && q.quoteId === digest(fundingMessage(q)) && (!select || select === q.quoteId), "Matching signed funding requirement needed");
        const signatures = [...new Set(flag("--funding-signature").split(","))];
        need(signatures.length <= 32 && signatures.every(s => /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s)), "Expected finalized Solana transfer signatures");
        const rpc = new LiveRpc(process.env.HELIUS_RPC_URL!);
        await rpc.genesis();
        const receipts: ReturnType<typeof fundingTransfer>[] = [];
        for (const signature of signatures) {
            const tx = await rpc.read("getTransaction", [signature, {
                    commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 1,
                }]);
            receipts.push(fundingTransfer(tx, signature, q));
        }
        const capital = await capitalPreflight(trader, reserve);
        need(capital.slot >= Math.max(...receipts.map(r => r.slot)), "Balance bank precedes deposit");
        const ledger = openLedger();
        let deposits;
        try {
            deposits = ledger.atomic(() => recordFundingTransfers(ledger.db, q.quoteId, trader, receipts));
        }
        finally {
            ledger.db.close();
        }
        const complete = !capital.shortfallLamports && capital.tradeInventoryEmpty &&
            deposits.reduce((n, r) => n + BigInt(r.creditedLamports), 0n) >= BigInt(q.fundingLamports);
        const result = { state: complete ? "FUNDING_CONFIRMED" : "FUNDING_PENDING",
            quoteSignature: q.signature, quoteId: q.quoteId, trader, reserve,
            receipts: deposits, finalizedBalanceLamports: capital.balanceLamports, balanceSlot: capital.slot };
        const path = join(state, "funding-quotes", q.quoteId + ".confirmation.json");
        writeFileSync(path + ".tmp", fmt(result) + "\n", { mode: 0o600 });
        renameSync(path + ".tmp", path);
        console.log(fmt(result));
        return;
    }
    const db = openLedger();
    try {
        if (command === "halt") {
            console.log(fmt({
                incident: db.halt(flag("--reason", "operator requested financial halt")),
            }));
            await deliver(db);
            return;
        }
        if (command === "cost") {
            const record = serviceBudget(db, flag("--service"), BigInt(flag("--micro-usd")), flag("--review"), flag("--state") as State);
            console.log(fmt(record));
            return;
        }
        if (command === "propose") {
            need(flag("--out"), "Expected --out proposal.json");
            writeFileSync(flag("--out"), fmt(await propose(db)) + "\n", {
                flag: "wx",
                mode: 0o600,
            });
            return;
        }
        if (command !== "live" && command !== "accounts" && command !== "reconcile")
            fail("Unknown operator command");
        const current = existsSync(activationPath) ? read(activationPath) : null;
        const release = releaseIdentity();
        const authority = () => {
            assertHostAuthority();
            const a = read(activationPath);
            verifyActivation(a, Date.now());
            need(a.proposal.route === policy.route, "Operator grant market scope differs from deployed policy");
            const h = inspectHostAuthority();
            need(h.ok && release.evidence && a.signature === current?.signature, "Active grant or host changed");
            matchDeployment(a.proposal, {
                trader,
                reserve,
                hostId: h.hostId,
                generation: h.generation,
                code: release.code,
                qualification: release.evidence,
                policy: pHash,
                observer: observerEvidence(a.proposal.stage, a.proposal.observer),
            });
            if (db.active())
                fail("Financial halt");
        };
        const qualified = () => need(release.tested && release.controlled.passed && (!release.branchProfile || current?.proposal?.stage === "first30" ||
            (current?.proposal?.stage === "standing" && release.standingTested)), "Qualification changed");
        if (command === "accounts") {
            operationalGate(current?.proposal?.stage, current?.proposal?.observer);
            authority();
            await verifyFinalizedRoute();
        }
        if (process.env.EXECUTOR_SENDER_ROUTES)
            need(current?.proposal?.version === 2 && JSON.stringify(current.proposal.senderTrial) === JSON.stringify(senderTrialTerms), "Sender experiment requires an owner-signed tip and race allocation");
        const options = {
            activationId: current?.proposal?.id ?? "reconcile-only",
            delivery: pilotDeliveryPath(policy.delivery),
            useObserverDiscovery: process.env.JUPITER_USE_OBSERVER_DISCOVERY === "1",
            verifyPlannerReads: process.env.JUPITER_VERIFY_PLANNER_READS === "1",
            policySha256: pHash,
            signerCredentialPath: credential,
            assertAuthority: authority,
            assertRouteQualified: qualified,
            minimumFreeLamports: "650240",
            minimumEquityMicroUsd: "1",
            maxPriorityFeeLamports: policy.maxPriorityFeeLamports,
            maxCandidateAgeMs: policy.maxCandidateAgeMs,
            maxOpportunities: policy.maxLiquidations,
            ...(process.env.EXECUTOR_SENDER_ROUTES && { senderRoutes: process.env.EXECUTOR_SENDER_ROUTES }),
            standardSubmission: current?.proposal?.submissionMode === "standard",
            standingAuthorization: current?.proposal?.version === 2 && current.proposal.stage === "standing",
            qualifiedPrincipals: release.controlled.principals,
            marketPrincipals: release.marketPrincipals,
            branchProfile: release.branchProfile,
        };
        const { setupPilotAccounts, recoverPilotAccounts } = await import("./pilot-accounts.ts");
        if (command === "accounts") {
            console.log(fmt(await setupPilotAccounts(db, {
                apply: true,
                ...(argv.includes("--max-rent-lamports") && { maxRentLamports: flag("--max-rent-lamports") }),
                scope: release.marketPrincipals ? "reference-markets" : undefined,
                credential,
                activationId: options.activationId,
                policySha256: pHash,
                assertAuthority: authority,
                minimumEquityMicroUsd: options.minimumEquityMicroUsd,
            })));
            return;
        }
        const setup = await recoverPilotAccounts(db);
        if (setup &&
            !["finalized-success", "finalized-error", "expired"].includes(setup.phase)) {
            console.log(fmt({ waitingForSetup: setup }));
            return;
        }
        const { createLiveExecutor } = await import("./live-executor.ts");
        const executor = createLiveExecutor(db, options);
        if (command === "reconcile") {
            assertHostAuthority();
            await executor.recoverAll();
            await deliver(db);
            console.log(fmt({ setup, status: executor.status() }));
            return;
        }
        assertHostAuthority();
        await executor.recoverAll();
        await deliver(db);
        operationalGate(current?.proposal?.stage, current?.proposal?.observer);
        authority();
        const bank = await capitalPreflight(trader, reserve);
        await verifyFinalizedRoute(bank.slot);
        writeFileSync(join(state, "capital.json"), fmt(bank) + "\n", {
            mode: 0o600,
        });
        need(!bank.missingAtasIncludingReserve &&
            bank.balanceLamports >= bank.minimumFreeLamports, "Complete account setup and fund bounded execution fees first");
        options.minimumFreeLamports = String(bank.minimumNativeAccountRent);
        db.db.exec("PRAGMA synchronous=FULL");
        const { observePilot } = await import("./shadow.ts");
        const runner = createLiveExecutor(db, options);
        await runner.qualifyEndpoint();
        const closeTimings = recordExecutionTimings(state);
        const closeReplay = current.proposal.stage === "standing" ? startReplay(state, release.code) : undefined;
        const ac = new AbortController();
        const stop = () => ac.abort();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        let busy = false;
        need(process.env.PILOT_LOCAL_CONTROL === "1", "Local operator control required");
        const instance = randomUUID();
        const standing = current.proposal.stage === "standing";
        const ownerControl = standing ? standingControl(db.db, current.proposal.id, instance) : undefined;
        let admitting = false;
        function publishControl(status: string, request?: number) {
            const path = join(state, "operator-state.json");
            writeFileSync(path + ".tmp", fmt({ instance, at: Date.now(), status, request }), { mode: 0o600 });
            renameSync(path + ".tmp", path);
        }
        function updateControl() {
            let request;
            try {
                request = read(join(state, "operator-request.json"));
            }
            catch { }
            admitting = ownerControl ? ownerControl(request) : request?.action === "start" && request.instance === instance;
            const pending = !admitting && (db.db.prepare("SELECT 1 FROM pending LIMIT 1").get() ||
                db.db.prepare("SELECT 1 FROM live_cycles WHERE state!='closed' LIMIT 1").get() ||
                db.db.prepare("SELECT 1 FROM lifecycle WHERE terminal=0 LIMIT 1").get());
            publishControl(admitting ? "online" : pending ? "draining" : "stopped", request?.id);
        }
        let maintenanceError: unknown;
        let lastStatus = 0;
        const maintain = async () => {
            if (busy)
                return;
            busy = true;
            try {
                if (standing) {
                    const installed = JSON.parse(await readAsync(activationPath, "utf8"));
                    need(installed.signature === current.signature &&
                        JSON.stringify(installed.proposal) === JSON.stringify(current.proposal), "Standing grant revoked or replaced");
                }
                await runner.recoverAll();
                await deliver(db);
                publishHostHeartbeat(db.active() ? "halted" : "reconciled");
                if (Date.now() - lastStatus >= 6000) {
                    const sample = join(state, "live-status.json");
                    const report = pilotStatus();
                    lastStatus = Date.now();
                    writeFileSync(sample + ".tmp", fmt({ at: lastStatus, report }), {
                        mode: 0o600,
                    });
                    renameSync(sample + ".tmp", sample);
                }
                if (db.active() || (!standing && Date.now() >= current.proposal.expiresMs)) {
                    stop();
                    return;
                }
                for (const intent of runner.status().intents) {
                    if (!intent.terminal && intent.activation === options.activationId)
                        await runner.poll(String(intent.signature), true);
                }
                if (!db.db.prepare("SELECT id FROM pending").get())
                    await runner.cleanup();
                updateControl();
            }
            catch (e) {
                maintenanceError = e;
                stop();
            }
            finally {
                busy = false;
            }
        };
        try {
            await maintain();
            if (maintenanceError)
                throw maintenanceError;
            const seconds = Math.floor((current.proposal.expiresMs - Date.now()) / 1000);
            need(standing || seconds > 0, "Activation expired");
            const timer = setInterval(() => {
                void maintain();
            }, 3000);
            try {
                do {
                    const lease = standing ? db.atomic(() => reserveStandingObservation(db.db, Date.now())) : undefined;
                    if (lease && !lease.available) {
                        await sleep(Math.min(3000, Math.max(1, lease.retryAt - Date.now())));
                        continue;
                    }
                    const out = join(state, "shadow-live-" + Date.now());
                    const stateSource = process.env.JUPITER_OBSERVER_STATE_SOURCE ?? "legacy-confirmed";
                    need(stateSource === "legacy-confirmed" || stateSource === "native-primary", "Unknown observer state source");
                    const observation = await observePilot({
                        ...(lease ? lease.options : { ...allocateObservation(db, current.proposal), seconds }),
                        out,
                        stopSignal: ac.signal,
                        marketPrincipals: release.marketPrincipals,
                        preparePrices: true,
                        recoverMissingPrices: standing && stateSource === "native-primary",
                        ...(standing && stateSource === "native-primary" && {
                            observeOpeningPrices: runner.observeOpeningPrices.bind(runner),
                            startConfirmedInputs: (budget, source) => runner.startConfirmedInputs(budget, source, () => admitting && !ac.signal.aborted && !db.active()),
                        }),
                        mirrorSocket: process.env.JUPITER_OBSERVER_VIEW_SOCKET,
                        primaryNativeState: stateSource === "native-primary",
                        experimentalMarketDecisions: standing && !options.standardSubmission && stateSource === "native-primary" && !!release.marketPrincipals,
                        ...(stateSource === "native-primary" && release.marketPrincipals && {
                            sourceActor: { owner: trader, reserve, minimumFreeLamports: options.minimumFreeLamports },
                        }),
                        ...(stateSource === "native-primary" && { prepareFinancialInputs: async (request: import("./financial-preparation.ts").FinancialPreparationRequest, publish: import("./execution-latency.ts").FinancialGraphInput) => {
                                if (busy || ac.signal.aborted || db.active())
                                    throw new FinancialPreparationUnavailable("Financial owner is not ready for preparation");
                                busy = true;
                                try {
                                    return await runner.prepareFinancialInputs(request, publish);
                                }
                                finally {
                                    busy = false;
                                }
                            } }),
                        onCandidate: async (c) => {
                            if (!admitting || busy || ac.signal.aborted || db.active())
                                return { status: "deferred", reason: !admitting ? "owner-paused" : busy ? "financial-owner-busy" : ac.signal.aborted ? "stopping" : "financial-halt" };
                            if (stateSource === "native-primary" && release.marketPrincipals && (!c.actorPlan || !c.financialPreparation))
                                throw Error("Native actor handoff lacks its source plan or financial authority");
                            const accepted = c.marketId === undefined ? release.controlled.principals : release.marketPrincipals?.[c.marketId];
                            if (!accepted?.includes(c.principal))
                                return {
                                    status: "outside-qualified-size",
                                    principal: c.principal,
                                };
                            busy = true;
                            try {
                                const r = await runner.execute(c);
                                return r;
                            }
                            finally {
                                busy = false;
                            }
                        },
                    });
                    console.log(fmt({ observation: observation.out, status: runner.status() }));
                    if (lease) {
                        db.atomic(() => settleStandingObservation(db.db, lease.id, observation.report.calibration.meter));
                        if (!ac.signal.aborted)
                            await sleep(1000);
                    }
                } while (standing && !ac.signal.aborted);
            }
            finally {
                clearInterval(timer);
                while (busy)
                    await sleep(50);
                await runner.recoverAll();
                await deliver(db);
            }
            if (maintenanceError)
                throw maintenanceError;
        }
        finally {
            process.removeListener("SIGINT", stop);
            process.removeListener("SIGTERM", stop);
            publishControl("offline");
            await closeReplay?.();
            await closeTimings();
            publishHostHeartbeat("stopping");
        }
    }
    finally {
        db.db.close();
    }
}
if (import.meta.main) {
    const command = argv[0] === "live" && argv[1] && !argv[1].startsWith("-")
        ? argv[1]
        : (argv[0] ?? "status");
    try {
        await run(command);
    }
    catch (e) {
        console.error(e instanceof Error
            ? e.message.replace(/https?:\/\/\S+/g, "[endpoint]")
            : "Operation failed");
        process.exitCode = 1;
    }
}
