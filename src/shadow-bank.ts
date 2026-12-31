import { releaseDigest } from "./release-digests.ts";
import { liveVenueKernel } from "./live-meteora.ts";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import { borrowPda } from "@jup-ag/lend";
import { Clock } from "litesvm-v1";
import * as kit from "@solana/kit";
import { assertT1Vault, getOracleProgramId, } from "@jup-ag/lend/borrow";
import { CLOCK, FixtureBank, materializeBank, sha256, type FixtureManifest, fixtureRuntimeCounters, } from "./fixture-bank.ts";
import { actorMarketGetter } from "./actor-liquidation.ts";
import { readLiquidationBand } from "./paper-health.ts";
import { decodeVaultAccount, readOracleSources } from "./vault-account-decoder.ts";
import { actorProgramLoadSlot } from "./actor-program-load.ts";
import { sourceAge, type ReviewedSource } from "./oracle-semantics.ts";
import type { PaperBudget } from "./paper-budget.ts";
import { marketKeys } from "./shadow-market-keys.ts";
import { sameRow, captureFingerprint, type CaptureRow } from "./shadow-state.ts";
import { ResidentBankRuntime, type ResidentViewIdentity } from "./resident-bank.ts";
export { marketKeys };
export type { CaptureRow };
export type ShadowMarket = {
    id: number;
    name: string;
    col: string;
    debt: string;
    oracle: string;
    sources: ReviewedSource[];
};
export const markets: ShadowMarket[] = JSON.parse(readFileSync("config/shadow-markets.json", "utf8"));
export type ShadowCapture = {
    slot: number;
    capturedAt: number;
    rows: Record<string, CaptureRow | null>;
};
const captureSources = new WeakMap<ShadowCapture, string>();
export function isFullCaptureFrom(bank: ShadowCapture, endpoint: string) {
    return captureSources.get(bank) === endpoint;
}
const fixture = "fixtures/controlled-sol-eurc";
const manifestBytes = readFileSync(fixture + "/manifest.json");
if (sha256(manifestBytes) !==
    readFileSync(fixture + "/manifest.sha256", "utf8").trim())
    throw Error("Shadow program seal mismatch");
const manifest: FixtureManifest = JSON.parse(manifestBytes.toString());
export const binaryKeys = new Set(manifest.programs.flatMap((p) => [
    p.address,
    ...(p.programdata ? [p.programdata] : []),
]));
const rows = manifest.accounts.filter((a) => binaryKeys.has(a.address) || a.address === CLOCK);
let programData: Map<string, Buffer> | undefined;
function assets() {
    if (programData)
        return programData;
    const contents = new Map<string, Buffer>();
    for (const a of rows) {
        const data = gunzipSync(readFileSync(fixture + "/blobs/" + a.dataHash + ".gz"));
        if (sha256(data) !== a.dataHash || data.length !== a.dataLength)
            throw Error("Program cache seal mismatch " + a.address);
        contents.set(a.address, data);
    }
    programData = contents;
    return contents;
}
export function sealedExecutableRow(address: string, seal: string): CaptureRow | undefined {
    if (seal !== sha256(manifestBytes))
        throw Error("Different actor program seal");
    const row = rows.find(r => r.address === address && r.exists && r.executable && binaryKeys.has(r.address));
    const bytes = row && assets().get(address);
    if (!row?.owner || !row.lamports || !row.rentEpoch || !bytes)
        return;
    return { owner: row.owner, executable: true, lamports: row.lamports, rentEpoch: row.rentEpoch,
        data: [bytes.toString("base64"), "base64"], space: bytes.length };
}
export async function capture(b: PaperBudget, addresses: string[], minSlot: number, slice?: number): Promise<ShadowCapture> {
    const keys = [...new Set(addresses)];
    if (keys.length > 100 || !keys.length)
        throw Error("Capture requires 1..100 unique public accounts");
    const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getMultipleAccounts",
        params: [
            keys,
            {
                encoding: "base64",
                commitment: "confirmed",
                minContextSlot: minSlot,
                ...(slice ? { dataSlice: { offset: 0, length: slice } } : {}),
            },
        ],
    });
    const response = await b.request(b.rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
    });
    if (!response.ok)
        throw Error("Shadow capture HTTP " + response.status);
    const r = JSON.parse(await response.text(), (key, v, context?: {
        source: string;
    }) => ["lamports", "rentEpoch"].includes(key) && context?.source
        ? context.source
        : v);
    if (r.error ||
        !Array.isArray(r.result?.value) ||
        r.result.value.length !== keys.length ||
        !Number.isSafeInteger(r.result.context.slot) ||
        r.result.context.slot < minSlot)
        throw Error("Shadow capture RPC error " + (r.error?.code ?? "invalid result"));
    const bank: ShadowCapture = {
        slot: r.result.context.slot,
        capturedAt: Date.now(),
        rows: Object.fromEntries(keys.map((k, i) => [k, r.result.value[i]])),
    };
    if (!slice) {
        for (const row of Object.values(bank.rows))
            if (row) {
                Object.freeze(row.data);
                Object.freeze(row);
            }
        Object.freeze(bank.rows);
        Object.freeze(bank);
        captureSources.set(bank, new URL(b.rpcUrl).href);
    }
    return bank;
}
export async function checkDeployments(b: PaperBudget, minSlot: number) {
    const s = await capture(b, [...binaryKeys], minSlot, 45);
    for (const a of rows.filter((a) => binaryKeys.has(a.address))) {
        const current = s.rows[a.address];
        if (!current ||
            current.owner !== a.owner ||
            current.executable !== a.executable ||
            !Buffer.from(current.data[0], "base64").equals(assets().get(a.address)!.subarray(0, 45)))
            throw Error("Deployment changed " + a.address);
    }
    return { slot: s.slot, checkedAt: s.capturedAt, seal: sha256(manifestBytes) };
}
export function nativeRegistryIdentity() {
    const seal = sha256(manifestBytes);
    const raw = readFileSync(new URL("../config/deployment-headers/" + seal + ".json", import.meta.url));
    const spec = JSON.parse(raw.toString());
    if (spec.schema !== 1 || spec.manifest !== seal || Object.keys(spec.accounts).length !== binaryKeys.size)
        throw Error("Native registry manifest mismatch");
    for (const r of rows.filter(r => binaryKeys.has(r.address))) {
        const p = spec.accounts[r.address];
        if (p?.owner !== r.owner || p.executable !== r.executable || p.prefix !== assets().get(r.address)!.subarray(0, 45).toString("hex"))
            throw Error("Native deployment header mismatch " + r.address);
    }
    return { digest: sha256(raw), seal };
}
let workerVM: (() => import("litesvm-v1").LiteSVM) | undefined;
export function configureWorkerVM(factory: NonNullable<typeof workerVM>) {
    if (workerVM)
        throw Error("Observer worker VM already configured");
    workerVM = factory;
}
const venueKernel = sha256(manifestBytes) === releaseDigest("extendedFixture") ? liveVenueKernel() : undefined;
const runtimePrograms = [...manifest.programs, ...(venueKernel?.programs ?? [])];
function kernel(earlierClock?: Buffer): FixtureBank {
    const data = new Map(assets());
    if (earlierClock)
        data.set(CLOCK, earlierClock);
    for (const [key, bytes] of venueKernel?.data ?? [])
        data.set(key, bytes);
    const base = {
        ...manifest,
        slot: earlierClock ? Number(earlierClock.readBigUInt64LE()) : manifest.slot,
        discoveryOnlySupplement: undefined,
        accounts: [...rows, ...(venueKernel?.rows ?? [])],
        programs: runtimePrograms,
    };
    return materializeBank(fixture, base, data, () => kernel(earlierClock), true, workerVM?.());
}
let healthKernel: FixtureBank | undefined, spareCandidate: FixtureBank | undefined;
let lastHealthSlot = 0;
const installedHealthRows = new Map<string, CaptureRow | null>();
let selectedCandidateMode: "resident" | "disposable" | undefined;
let residentCandidates: ResidentBankRuntime | undefined;
let disposableRetirementReason: string | undefined;
function candidateMode() {
    const mode = process.env.JUPITER_CANDIDATE_RUNTIME ?? "resident";
    if (mode !== "resident" && mode !== "disposable")
        throw Error("Unsupported JUPITER_CANDIDATE_RUNTIME");
    if (selectedCandidateMode && selectedCandidateMode !== mode)
        throw Error("Candidate runtime mode changed inside a worker");
    return selectedCandidateMode ??= mode;
}
function candidateRuntime() {
    return residentCandidates ??= new ResidentBankRuntime({ create: kernel, programSeal: sha256(manifestBytes),
        programs: runtimePrograms });
}
export function candidateRuntimeStatus() {
    if (candidateMode() === "resident")
        return candidateRuntime().status();
    return { mode: "disposable" as const, retirementRequired: !!disposableRetirementReason,
        reason: disposableRetirementReason, counters: fixtureRuntimeCounters(), activeLeases: 0,
        retiringLeases: 0, installed: {}, runtime: { programSeal: sha256(manifestBytes), resident: false } };
}
export function retireCandidateRuntime(reason: string) {
    if (candidateMode() === "resident")
        candidateRuntime().retire(reason);
    else
        disposableRetirementReason ??= reason;
}
export function primeShadowRuntime(candidate: boolean, options?: {
    trial?: boolean;
    actor?: boolean;
}) {
    let loadClock: Buffer | undefined;
    if (options?.actor) {
        const slot = actorProgramLoadSlot(manifest);
        if (slot !== undefined) {
            loadClock = Buffer.from(assets().get(CLOCK)!);
            loadClock.writeBigUInt64LE(BigInt(slot));
        }
    }
    if (candidate && candidateMode() === "resident")
        candidateRuntime().warm(options?.trial === true, loadClock);
    else if (candidate)
        spareCandidate ??= kernel();
    else
        healthKernel ??= kernel(loadClock);
}
function captureClock(s: ShadowCapture) {
    const row = s.rows[CLOCK], exact = Buffer.from(row?.data[0] ?? "", "base64");
    if (!Number.isSafeInteger(s.slot) || s.slot < 0 || row?.owner !== "Sysvar1111111111111111111111111111111111111" ||
        row.executable || row.data[1] !== "base64" || exact.toString("base64") !== row.data[0] ||
        exact.length !== 40 || exact.readBigUInt64LE() !== BigInt(s.slot))
        throw Error("Confirmed clock differs from capture");
    return exact;
}
function installCandidateCapture(bank: FixtureBank, s: ShadowCapture, clock: Buffer) {
    for (const [address, row] of Object.entries(s.rows)) {
        if (binaryKeys.has(address) || venueKernel?.programs.some(p => p.programdata === address))
            throw Error("Mutable capture overlaps deployed program");
        bank.declareLocal(address);
        if (!row) {
            bank.removeMutableAccount(address);
            continue;
        }
        const data = Buffer.from(row.data[0], "base64");
        if (row.data[1] !== "base64" || data.toString("base64") !== row.data[0])
            throw Error("Bad mutable encoding");
        if (!/^(0|[1-9][0-9]*)$/.test(String(row.lamports)) || BigInt(row.lamports) >= 1n << 64n)
            throw Error("Invalid mutable lamports");
        if (row.executable || row.owner === "NativeLoader1111111111111111111111111111111") {
            const installed = bank.vm.getAccount(bank.checkedAddress(address));
            if (!installed.exists || installed.programAddress !== row.owner || installed.executable !== row.executable ||
                installed.lamports !== BigInt(row.lamports) || !Buffer.from(installed.data).equals(data))
                throw Error("Captured executable differs from resident builtin " + address);
            continue;
        }
        bank.setMutableAccount({ address: bank.checkedAddress(address), programAddress: bank.checkedAddress(row.owner), data,
            lamports: kit.lamports(BigInt(row.lamports)), executable: false, space: BigInt(data.length) });
    }
    bank.setCapturedClock(new Clock(BigInt(s.slot), clock.readBigInt64LE(8), clock.readBigUInt64LE(16), clock.readBigUInt64LE(24), clock.readBigInt64LE(32)));
    const row = s.rows[CLOCK]!;
    bank.setMutableAccount({ address: bank.checkedAddress(CLOCK), programAddress: bank.checkedAddress(row.owner), data: clock,
        lamports: kit.lamports(BigInt(row.lamports)), executable: false, space: 40n });
}
export async function withCandidateCapture<T>(s: ShadowCapture, work: (bank: FixtureBank) => Promise<T>, view?: ResidentViewIdentity): Promise<T> {
    if (candidateMode() === "disposable")
        return work(applyCapture(s, true));
    const clock = captureClock(s), runtime = candidateRuntime();
    if (view?.registry && view.registry !== nativeRegistryIdentity().digest) {
        runtime.retire("Candidate runtime registry differs from installed programs");
        throw Error("Candidate runtime registry differs from installed programs");
    }
    return runtime.capture({ ...view, slot: s.slot, programSeal: sha256(manifestBytes),
        contentId: captureFingerprint(s.rows, s.slot, sha256(manifestBytes)) }, clock, bank => installCandidateCapture(bank, s, clock), work);
}
export async function withCandidateTrial<T>(source: FixtureBank, work: (bank: FixtureBank) => Promise<T>): Promise<T> {
    if (candidateMode() === "disposable")
        return work(source.clone());
    return candidateRuntime().trial(source, work);
}
export function applyCapture(s: ShadowCapture, fresh = false): FixtureBank {
    const exact = Buffer.from(s.rows[CLOCK]?.data[0] ?? "", "base64");
    if (exact.length !== 40 || exact.readBigUInt64LE() !== BigInt(s.slot))
        throw Error("Confirmed clock differs from capture");
    if (!fresh && (!healthKernel || s.slot < lastHealthSlot || Object.entries(s.rows).some(([k, row]) => {
        const previous = installedHealthRows.get(k);
        return previous && (!row || row.executable !== previous.executable || row.owner !== previous.owner);
    }))) {
        healthKernel = undefined;
        installedHealthRows.clear();
    }
    const earlierClock = s.slot < manifest.slot ? exact : undefined;
    const bank = fresh
        ? (earlierClock ? kernel(earlierClock) : spareCandidate ?? kernel())
        : (healthKernel && healthKernel.fixture.slot <= s.slot
            ? healthKernel : kernel(earlierClock));
    if (fresh)
        spareCandidate = undefined;
    if (!fresh) {
        healthKernel = undefined;
        bank.resetReadScope();
    }
    for (const [address, row] of Object.entries(s.rows)) {
        if (binaryKeys.has(address))
            throw Error("Mutable capture overlaps deployed program");
        bank.declareLocal(address);
        if (!fresh && sameRow(installedHealthRows.get(address), row))
            continue;
        if (!row) {
            if (!fresh && bank.vm.getAccount(bank.checkedAddress(address)).exists)
                throw Error("Missing mutable account " + address);
            continue;
        }
        if (row.executable ||
            row.owner === "NativeLoader1111111111111111111111111111111")
            continue;
        const data = Buffer.from(row.data[0], "base64");
        if (row.data[1] !== "base64" || data.toString("base64") !== row.data[0])
            throw Error("Bad mutable encoding");
        bank.vm.setAccount({
            address: bank.checkedAddress(address),
            programAddress: bank.checkedAddress(row.owner),
            data,
            lamports: kit.lamports(BigInt(row.lamports)),
            executable: false,
            space: BigInt(data.length),
        });
    }
    bank.vm.setClock(new Clock(BigInt(s.slot), exact.readBigInt64LE(8), exact.readBigUInt64LE(16), exact.readBigUInt64LE(24), exact.readBigInt64LE(32)));
    if (!fresh) {
        healthKernel = bank;
        lastHealthSlot = s.slot;
        for (const [k, row] of Object.entries(s.rows))
            installedHealthRows.set(k, row);
    }
    return bank;
}
export function preparedThreshold(band: Band | undefined, market: ShadowMarket, previous: ShadowCapture["rows"], next: ShadowCapture) {
    if (!band || band.marketId !== market.id || band.slot !== next.slot || band.h.slot !== next.slot ||
        band.h.classification !== "inside-liquidation-band")
        return;
    if (!marketKeys(market).every(key => previous[key] && sameRow(previous[key], next.rows[key])))
        return;
    return band.h.liquidationTick;
}
export type Band = Awaited<ReturnType<typeof assessHealth>>;
export function renewClockBand(v: ShadowMarket, band: Band, previous: ShadowCapture["rows"], next: ShadowCapture): Band | undefined {
    if (band.marketId !== v.id || band.slot !== band.h.slot || next.slot <= band.slot ||
        next.slot - band.slot > 32 || !Number.isSafeInteger(next.slot) || !v.sources.length)
        return;
    for (const k of marketKeys(v)) {
        const a = previous[k], b = next.rows[k];
        if (!a || !b || a.space !== b.space)
            return;
        if (k !== CLOCK) {
            if (!sameRow(a, b))
                return;
            continue;
        }
        if (a.executable || a.data[1] !== "base64" || b.data[1] !== "base64" ||
            !sameRow(a, { ...b, data: a.data }))
            return;
    }
    const before = Buffer.from(previous[CLOCK]!.data[0], "base64"), now = Buffer.from(next.rows[CLOCK]!.data[0], "base64");
    if (before.length !== 40 || now.length !== 40 || before.readBigUInt64LE() !== BigInt(band.slot) ||
        now.readBigUInt64LE() !== BigInt(next.slot) || !before.subarray(8).equals(now.subarray(8)) ||
        Number(now.readBigInt64LE(32)) !== band.bankClockUnix)
        return;
    try {
        const feeds = v.sources.map(src => {
            const row = next.rows[src.address]!;
            return sourceAge(src, new PublicKey(row.owner), Buffer.from(row.data[0], "base64"), next.slot, band.bankClockUnix, now.readBigUInt64LE(16));
        });
        return { ...band, slot: next.slot, h: { ...band.h, slot: next.slot }, feeds, processedMs: 0,
            captureToDecisionMs: Date.now() - next.capturedAt, spansMs: { clockRevalidated: 0 } };
    }
    catch {
        return;
    }
}
const oracleConfigs = new Map<string, {
    row: CaptureRow;
    sources: Awaited<ReturnType<typeof readOracleSources>>;
}>();
const vaultProgramAddress = String(borrowPda.getVaultsProgramId("main"));
export async function assessHealth(bank: FixtureBank, s: ShadowCapture, v: ShadowMarket, nativeActorHealth = false) {
    const started = Date.now(), mono = performance.now();
    const required = marketKeys(v);
    for (const k of required)
        if (!s.rows[k])
            throw Error("Missing health dependency " + k);
    const connection = bank.connection;
    const config = s.rows[required[0]]!, oracle = s.rows[v.oracle]!;
    if (config.owner !== vaultProgramAddress || oracle.owner !== String(getOracleProgramId()))
        throw Error("Health configuration owner changed " + v.id);
    const cfg = decodeVaultAccount("vaultConfig", Buffer.from(config.data[0], "base64"));
    assertT1Vault(cfg.vaultType);
    if (String(cfg.oracle) !== v.oracle ||
        String(cfg.supplyToken) !== v.col ||
        String(cfg.borrowToken) !== v.debt ||
        cfg.vaultId !== v.id)
        throw Error("Vault identity changed " + v.id);
    const configDone = performance.now();
    const getter = nativeActorHealth ? actorMarketGetter(v, oracle) : undefined;
    if (!getter) {
        const cached = oracleConfigs.get(v.oracle);
        const actual = cached && sameRow(cached.row, oracle) ? cached.sources : await readOracleSources(connection, cfg.oracle, s.slot);
        if (actual !== cached?.sources)
            oracleConfigs.set(v.oracle, { row: oracle, sources: actual });
        if (actual.length !== v.sources.length || actual.some((x, i) => String(x.source) !== v.sources[i].address ||
            x.invert !== v.sources[i].invert || Object.keys(x.sourceType)[0] !== v.sources[i].type))
            throw Error("Oracle source configuration changed " + v.id);
    }
    const oracleDone = performance.now();
    const clockUnix = Number(bank.vm.getClock().unixTimestamp);
    const feeds = v.sources.map((src) => {
        const row = s.rows[src.address]!;
        return sourceAge(src, new PublicKey(row.owner), Buffer.from(row.data[0], "base64"), s.slot, clockUnix, bank.vm.getClock().epoch);
    });
    const spansMs: Record<string, number> = { vaultConfig: configDone - mono, oracleConfig: oracleDone - configDone,
        oracleSourceAges: performance.now() - oracleDone };
    const h = await readLiquidationBand(connection, v.id, v, cfg.oracle, Buffer.from(s.rows[v.oracle]!.data[0], "base64"), v.sources.map(x => new PublicKey(x.address)), s.slot, spansMs, getter ? String(bank.vm.latestBlockhash()) : undefined, getter);
    if (h.slot !== s.slot)
        throw Error("Mixed bank health");
    return {
        h,
        feeds,
        spansMs,
        marketId: v.id,
        bankClockUnix: clockUnix,
        slot: s.slot,
        processedMs: Date.now() - started,
        captureToDecisionMs: Date.now() - s.capturedAt,
    };
}
