import { releaseDigest } from "./release-digests.ts";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { posix } from "node:path";
import { branchProfileId, branchPrincipal, maxBranchRentLamports } from "./eurc-branch.ts";
import { marketQualification } from "./market-qualification.ts";
import { digest, genesis, policy, signOperatorMessage, verifyMessage, } from "./pilot-preflight.ts";
export const controlledPath = "reports/qualification/eurc-controlled.json";
export const releasePath = "reports/execution/release.json";
export const restrictedReleasePath = "reports/execution/branch-release.json";
export const referenceReleasePath = "reports/execution/reference-release.json";
const sequencePath = "reports/execution/branch-sequence.json";
const adversePath = "reports/execution/branch-adverse-300.json";
export const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const hashFile = (p: string) => digest(readFileSync(p));
function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory()
        ? files(posix.join(dir, e.name))
        : e.isFile()
            ? [posix.join(dir, e.name)]
            : []);
}
export function sourceIdentity() {
    const h = createHash("sha256");
    const inputs = [
        "package.json",
        "package-lock.json",
        ...files("config").filter((p) => p.endsWith(".json")),
        ...files("src").filter((p) => p.endsWith(".ts")),
        "deploy/entrypoint.sh",
        "deploy/launch.ts",
    ].sort();
    for (const p of inputs)
        h.update(p + "\0" + hashFile(p) + "\n");
    return h.digest("hex");
}
export function controlledResult(r: any, fixtureHash: string) {
    const rows = (r?.qualification ?? []).filter((x: any) => x.cash === true &&
        x.protected === true &&
        /^\d+$/.test(x.netMicroUsd) &&
        BigInt(x.netMicroUsd) >= BigInt(policy.minimumNetMicroUsd) &&
        ["wsol", "usdc", "eurc"].every((k) => x.endingInventory?.[k] === "0"));
    const errors = [
        "sol-max-short",
        "usdc-max-short",
        "reserve-short",
        "flash-fee-increase",
        "reduced-partial-collateral",
        "stale-executable-first-leg",
        "tip-rollback",
        "compute-limit",
        "load-limit",
    ];
    const controlsPassed = r?.profile === "controlled-sol-eurc" &&
        r?.provenance === "controlled_protocol_fixture" &&
        r?.status === "passed" &&
        r?.fixtureDigest === fixtureHash &&
        r.adverse.some((x: any) => x.name === "unexpected-unused-EURC" &&
            BigInt(x.unspentEurc) > 0n &&
            ["wsol", "usdc", "eurc"].every((k) => x.after?.[k] === "0")) &&
        errors.every((name) => r.adverse?.some((x: any) => x.name === name && x.error)) &&
        r.adverse.some((x: any) => x.name === "wire-size" && x.outcome === "rejected before signing") &&
        r.cleanup?.some((x: any) => x.scenario === "halt-outstanding" &&
            x.state === "halted" &&
            x.successful) &&
        r.cleanup.some((x: any) => x.scenario === "short" &&
            x.state === "pausedInventory" &&
            !x.successful);
    return {
        passed: Boolean(controlsPassed && rows.length === 7 &&
            new Set(rows.map((x: any) => x.principal)).size === 7 &&
            r.testedSizeCount === 7 && r.closedSizeCount === 7),
        controlsPassed: Boolean(controlsPassed),
        principals: rows.map((x: any) => String(x.principal)),
        cashMicroUsd: rows.map((x: any) => String(x.netMicroUsd)),
        adverseCases: r?.adverse?.length ?? 0,
    };
}
export function branchResult(sequence: any, adverse: any, baseline: any, fixture: string, sequenceHash: string) {
    const failed = { passed: false, principals: [] as string[], cashMicroUsd: [] as string[], adverseCases: 0 };
    try {
        const principal = String(branchPrincipal);
        const full = controlledResult(baseline, adverse.referenceUpgradeDigest);
        if (fixture === releaseDigest("extendedFixture") &&
            (adverse.additionalProgram?.address !== "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" ||
                adverse.additionalProgram?.elfHash !== "15a2e615a42e20f31714bbaaee43002ae6f1cda2e8d7118243117ab3c1342e2d"))
            return failed;
        const row = sequence.results[0], cycles = row.cycleEvidence, wires = row.transactions;
        if (!full.controlsPassed || !full.principals.includes(principal) ||
            sequence.testProfile !== branchProfileId || sequence.provenance !== "controlled_protocol_fixture" ||
            sequence.digest !== fixture || sequence.liveAuthorized !== false || sequence.principal !== principal ||
            sequence.productionPolicy !== "A" || sequence.cycles !== 3 || sequence.results.length !== 1 ||
            row.variant !== "A" || row.status !== "fixture-executed" || row.state !== "ready" ||
            !row.fourthAdmissionRefused || cycles.length !== 3 || wires.length !== 6 ||
            new Set(wires.map((w: any) => w.wireHash)).size !== 6 ||
            adverse.profile !== branchProfileId || adverse.principal !== principal || adverse.fixtureDigest !== fixture ||
            adverse.originalSequenceSha256 !== sequenceHash || adverse.sameProgramIdentities !== 11 ||
            adverse.network !== "none" || adverse.mainnetSubmissions !== 0 || adverse.receipts.length !== 6)
            return failed;
        let previousReserve = "0", native = String(row.initialNativeLamports);
        let witnessedRace = false;
        for (let i = 0; i < cycles.length; i++) {
            const c = cycles[i];
            if (c.cycle !== i || c.treasuryState !== "ready" || c.nativeBefore !== native ||
                c.entry.reserveUsdc !== previousReserve || BigInt(c.end.reserveUsdc) <= BigInt(previousReserve) ||
                !["wsol", "usdc", "eurc"].every(k => c.entry[k] === "0" && c.end[k] === "0") ||
                c.entry.backing !== c.end.backing || BigInt(c.cycleNetMicroUsd) < BigInt(policy.minimumNetMicroUsd) ||
                c.rearmFixtureMs < c.opportunityStartMs || c.opportunityEndMs < c.rearmFixtureMs)
                return failed;
            let debit = 0n;
            for (const [leg, phase] of ["liquidation", "cleanup"].entries()) {
                const j = i * 2 + leg, w = wires[j], a = adverse.receipts[j];
                if (w.cycle !== i || w.phase !== phase || a.phase !== phase || !w.success || w.wireVersion !== 1 ||
                    a.wireSha256 !== w.wireHash || a.version !== 1 || a.wireBytes !== w.bytes ||
                    a.tipLamports !== 0 || String(w.feeLamports) !== a.feeLamports)
                    return failed;
                const rent = BigInt(w.programExpenseLamports ?? 0);
                if (rent !== BigInt(a.branch?.rentLamports ?? 0) || rent < 0n || rent > maxBranchRentLamports ||
                    BigInt(a.payerDebit) !== rent + BigInt(w.feeLamports))
                    return failed;
                if (rent) {
                    if (phase !== "liquidation" || a.branch?.address !== w.branchAddress ||
                        a.branch.profile !== branchProfileId || a.adverse?.branchAbsentAfterRollback !== true ||
                        !a.adverse?.error?.InstructionError)
                        return failed;
                    witnessedRace ||= adverse.race?.wireHash === w.wireHash && adverse.race.cycle === i &&
                        adverse.race.scenario === "branch-initialized-before-landing" &&
                        adverse.race.committedToSequence === false && adverse.race.feeLamports === w.feeLamports;
                }
                if (phase === "cleanup" && (!a.adverse?.error?.InstructionError ||
                    BigInt(a.adverse.raisedMinimum) !== BigInt(a.adverse.quotedUsdc) + 1n))
                    return failed;
                debit += BigInt(a.payerDebit);
            }
            if (BigInt(c.nativeBefore) - BigInt(c.nativeAfter) !== debit)
                return failed;
            native = c.nativeAfter;
            previousReserve = c.end.reserveUsdc;
        }
        if (!witnessedRace)
            return failed;
        return { passed: true, principals: [principal], cashMicroUsd: cycles.map((c: any) => c.cycleNetMicroUsd), adverseCases: full.adverseCases + 5 };
    }
    catch {
        return failed;
    }
}
export function qualificationForFixture(fixture: string) {
    const empty = { passed: false, principals: [] as string[], cashMicroUsd: [] as string[], adverseCases: 0 };
    if (policy.branchProfile === undefined) {
        return { branchProfile: undefined, controlled: existsSync(controlledPath) ? controlledResult(read(controlledPath), fixture) : empty,
            evidence: existsSync(controlledPath) ? hashFile(controlledPath) : null };
    }
    if (policy.branchProfile !== branchProfileId || !["sol-eurc", "reference-markets"].includes(policy.route) || policy.vault !== 3 ||
        !["helius-rpc", "triton-jet"].includes(policy.delivery) || policy.maxTipLamports !== 0 || policy.maxLiquidations !== 3 ||
        policy.cleanupRecoveries !== 1 || policy.supervisedMinutes !== 30 ||
        ![controlledPath, sequencePath, adversePath].every(p => existsSync(p)))
        return { branchProfile: undefined, controlled: empty, evidence: null };
    const sequenceHash = hashFile(sequencePath);
    return { branchProfile: branchProfileId,
        controlled: branchResult(read(sequencePath), read(adversePath), read(controlledPath), fixture, sequenceHash),
        evidence: digest(JSON.stringify([branchProfileId, hashFile(controlledPath), sequenceHash, hashFile(adversePath)])) };
}
export function releaseIdentity() {
    const code = sourceIdentity(), fixture = hashFile("fixtures/controlled-sol-eurc/manifest.json");
    const fixturePrograms = read("fixtures/controlled-sol-eurc/manifest.json").programs;
    const pins = read("config/eurc-route-identities.json").programs;
    const deployed = fixturePrograms.filter((p: {
        programdata?: string;
        address: string;
    }) => p.programdata && p.address !== "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
    const matchedPrograms = deployed.length === pins.length &&
        new Set(pins.map((p: {
            address: string;
        }) => p.address)).size === pins.length &&
        pins.every((p: Record<string, unknown>) => deployed.some((d: Record<string, unknown>) => ["address", "programdata", "loader", "authority", "elfHash", "deploymentSlot"].every(k => d[k] === p[k])));
    const { controlled, evidence: legacyEvidence, branchProfile } = qualificationForFixture(fixture);
    const broad = policy.route === "reference-markets";
    const marketProof = broad && branchProfile === branchProfileId ? marketQualification(fixture) : null;
    const evidence = broad ? (marketProof && legacyEvidence ? digest(JSON.stringify([legacyEvidence, marketProof.evidence])) : null) : legacyEvidence;
    const receiptPath = broad ? referenceReleasePath : policy.branchProfile === undefined ? releasePath : restrictedReleasePath;
    const tested = existsSync(receiptPath) ? read(receiptPath) : null;
    const expanded = fixture === releaseDigest("extendedFixture");
    const expectedIds = Object.keys(marketProof?.principals ?? {}).map(Number);
    const covered = !expanded || (tested?.repaymentVenues?.files === 1 && tested.repaymentVenues.passes === 2 &&
        /^[a-f0-9]{64}$/.test(tested?.senderRace?.sol155?.ownerTapSha256) &&
        /^[a-f0-9]{64}$/.test(tested?.senderRace?.sol155?.outputSha256) &&
        Array.isArray(tested.senderRace.sol155.variants) && tested.senderRace.sol155.variants.length === 4 &&
        ["jet", "helius", "jito", "astralane"].every(route => tested.senderRace.sol155.variants.some((v: {
            market: number;
            route: string;
        }) => v.market === 1 && v.route === route)) &&
        /^[a-f0-9]{64}$/.test(tested.repaymentVenues.tapSha256) && expectedIds.length === 27 && tested?.coverage?.files === 4 &&
        tested.coverage.passes >= 20 && /^[a-f0-9]{64}$/.test(tested.coverage.tapSha256) &&
        tested.actors?.files === 1 && tested.actors.passes >= expectedIds.length && /^[a-f0-9]{64}$/.test(tested.actors.tapSha256) &&
        Array.isArray(tested.actors.ids) && tested.actors.ids.length === expectedIds.length && expectedIds.every(id => tested.actors.ids.includes(id)));
    return {
        code,
        fixture,
        evidence,
        matchedPrograms,
        marketPrincipals: marketProof?.principals,
        standingTested: broad && covered && (!expanded || (/^[a-f0-9]{64}$/.test(tested?.senderRace?.ownerTapSha256) && Array.isArray(tested.senderRace.markets) &&
            tested.senderRace.markets.length === 28 && [...expectedIds, 3].every(id => tested.senderRace.markets.some((m: {
            id: number;
            variants: {
                route: string;
                market: number;
            }[];
            outputSha256: string;
        }) => m.id === id && /^[a-f0-9]{64}$/.test(m.outputSha256) &&
            Array.isArray(m.variants) && m.variants.length === 4 && ["jet", "helius", "jito", "astralane"].every(route => m.variants.some(v => v.route === route && v.market === id)))))) && tested?.code === code && tested.standing?.files === 1 &&
            tested.standing?.passes >= 3 && /^[a-f0-9]{64}$/.test(tested.standing?.tapSha256),
        branchProfile,
        controlled,
        tested: covered && matchedPrograms && controlled.passed && (!broad || (marketProof && tested?.route === "reference-markets" &&
            Array.isArray(tested.markets) && tested.markets.length === Object.keys(marketProof.principals).length &&
            Object.keys(marketProof.principals).every(id => tested.markets.some((m: {
                id: number;
                files: number;
                passes: number;
                tapSha256: string;
            }) => m.id === Number(id) && m.files === 1 && m.passes === 1 && /^[a-f0-9]{64}$/.test(m.tapSha256))))) && !!tested && tested.branchProfile === branchProfile &&
            tested.code === code &&
            tested.fixture === fixture &&
            tested.evidence === evidence &&
            tested.testFailures === 0 &&
            tested.testPasses >= 58,
    };
}
export const senderTrialTerms = Object.freeze({ maxRaces: 100, commonTipLamports: 6000,
    astralaneTipLamports: 1000000, maxAstralaneTipLamports: 100000000 });
export type Proposal = ({
    version: 1;
    stage: "first30" | "continuous72";
    expiresMs: number;
} | {
    version: 2;
    stage: "standing";
    expiresMs: null;
}) & {
    submissionMode?: "standard";
    senderTrial?: typeof senderTrialTerms;
    genesis: string;
    route: "sol-eurc" | "reference-markets";
    trader: string;
    reserve: string;
    hostId: string;
    generation: number;
    policy: string;
    code: string;
    qualification: string;
    observer: string;
    issuedMs: number;
    id: string;
};
export const deferredObserver = "deferred-first30";
export const envelope = (p: Proposal) => Buffer.concat([
    Buffer.from(p.version === 2 ? "LIQUIDATION ENGINE STANDING AUTHORIZATION v2\n" :
        "LIQUIDATION ENGINE EXECUTION AUTHORIZATION v1\n"),
    Buffer.from(JSON.stringify(p)),
]);
export function approveProposal(p: Proposal, keyFile: string) {
    validateProposal(p, Date.now());
    if (process.env.CREDENTIALS_DIRECTORY || process.env.PILOT_STATE_DIR)
        throw Error("Sign the proposal on the reserve owner's separate computer");
    const { signature } = signOperatorMessage(keyFile, (address) => {
        if (address !== p.reserve)
            throw Error("Reserve ownership mismatch");
        return envelope(p);
    });
    return { proposal: p, signature };
}
export function validateProposal(p: Proposal, now: number) {
    if (!p ||
        !(p.version === 1 || p.version === 2) ||
        (p.submissionMode !== undefined && (p.submissionMode !== "standard" || p.version !== 2 || p.senderTrial !== undefined)) ||
        (p.senderTrial !== undefined && (p.version !== 2 || JSON.stringify(p.senderTrial) !== JSON.stringify(senderTrialTerms))) ||
        p.genesis !== genesis ||
        !["sol-eurc", "reference-markets"].includes(p.route) ||
        p.trader === p.reserve ||
        ![p.trader, p.reserve].every((address) => typeof address === "string" && PublicKey.isOnCurve(address)) ||
        !(p.version === 2 ? p.stage === "standing" && p.expiresMs === null && p.route === "reference-markets" :
            ["first30", "continuous72"].includes(p.stage)) ||
        ![p.code, p.policy, p.qualification].every((x) => /^[a-f0-9]{64}$/.test(x)) ||
        !(/^[a-f0-9]{64}$/.test(p.observer) ||
            (p.stage === "first30" && p.observer === deferredObserver)) ||
        !/^[0-9]+$/.test(p.hostId) ||
        !Number.isSafeInteger(p.generation) ||
        p.generation < 1 ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(p.id) ||
        !Number.isSafeInteger(p.issuedMs) ||
        now < p.issuedMs ||
        (p.version === 1 && (!Number.isSafeInteger(p.expiresMs) || now >= p.expiresMs ||
            p.expiresMs <= p.issuedMs ||
            p.expiresMs - p.issuedMs >
                (p.stage === "first30" ? 30 * 60000 : 72 * 3600000))))
        throw Error("Invalid or expired operator activation");
}
export function matchDeployment(p: Proposal, expected: Pick<Proposal, "trader" | "reserve" | "hostId" | "generation" | "code" | "policy" | "qualification" | "observer">) {
    for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
        if (p[key] !== expected[key])
            throw Error("Operator grant differs from deployed " + key);
    }
}
export function verifyActivation(a: {
    proposal: Proposal;
    signature: string;
}, now: number) {
    validateProposal(a.proposal, now);
    if (!verifyMessage(a.proposal.reserve, envelope(a.proposal), a.signature))
        throw Error("Invalid reserve owner's operator activation signature");
}
