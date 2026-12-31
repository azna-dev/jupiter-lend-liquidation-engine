import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, basename } from "node:path";
import * as kit from "@solana/kit";
import { Clock, type LiteSVM } from "litesvm-v1";
import { CLOCK, FixtureBank, fixtureRuntimeCounters, type FixtureBankLease } from "./fixture-bank.ts";
export type ResidentViewIdentity = {
    source?: string;
    generation?: string | number;
    bankId?: string;
    sequence?: number;
    registry?: string;
};
export type ResidentInstalledView = ResidentViewIdentity & {
    slot: number;
    contentId: string;
    programSeal: string;
    runtimeId: string;
    role: "primary" | "trial";
    lease: number;
    parentLease?: number;
    blockhash: string;
    nativeLoadSlot: number;
    clockSha256: string;
};
type ViewInput = Omit<ResidentInstalledView, "role" | "lease" | "runtimeId" | "blockhash" | "nativeLoadSlot" | "clockSha256">;
type Image = kit.EncodedAccount | null;
type SlotRole = "primary" | "trial";
const SYSVAR = "Sysvar1111111111111111111111111111111111111";
const RENT = "SysvarRent111111111111111111111111111111111";
function matchesRent(vm: LiteSVM, bytes: kit.EncodedAccount["data"]) {
    const data = Buffer.from(bytes), rent = vm.getRent();
    return data.length === 17 && data.readBigUInt64LE() === rent.lamportsPerByteYear &&
        data.readDoubleLE(8) === rent.exemptionThreshold && data[16] === rent.burnPercent;
}
function validRent(raw: kit.EncodedAccount["data"]) {
    const d = Buffer.from(raw);
    return d.length === 17 && d.readBigUInt64LE() > 0n && d.readBigUInt64LE() <= BigInt(Number.MAX_SAFE_INTEGER) &&
        Number.isFinite(d.readDoubleLE(8)) && d.readDoubleLE(8) > 0 && d[16] <= 100;
}
const SYSTEM = "11111111111111111111111111111111";
const HISTORY_CAPACITY = 1024n;
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;
const MAX_JOURNAL_ACCOUNTS = 1024;
const hash = (value: Readonly<Uint8Array> | string) => createHash("sha256")
    .update(typeof value === "string" ? value : Buffer.from(value)).digest("hex");
const copyClock = (c: Clock) => new Clock(c.slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp);
const clockText = (c: Clock) => [c.slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, c.unixTimestamp].join("/");
const image = (vm: LiteSVM, key: string): Image => {
    const a = vm.getAccount(kit.address(key));
    return a.exists ? { ...a, data: Uint8Array.from(a.data) } : null;
};
const sameImage = (a: Image, b: Image) => a === null ? b === null : !!b && a.programAddress === b.programAddress &&
    a.lamports === b.lamports && a.executable === b.executable && Buffer.from(a.data).equals(Buffer.from(b.data));
function remove(vm: LiteSVM, key: string) {
    vm.setAccount({ address: kit.address(key), programAddress: kit.address(SYSTEM), data: new Uint8Array(),
        lamports: kit.lamports(0n), executable: false, space: 0n });
}
let adapterPin: Readonly<Record<string, unknown>> | undefined;
export function residentAdapterPin() {
    if (adapterPin)
        return adapterPin;
    const require = createRequire(import.meta.url), entry = require.resolve("litesvm-v1");
    const info = JSON.parse(readFileSync(join(dirname(entry), "../package.json"), "utf8"));
    if (info.name !== "litesvm" || info.version !== "1.6.2")
        throw Error("Unsupported resident LiteSVM adapter pin");
    const nativeRequire = createRequire(entry);
    const binaries = Object.keys(info.optionalDependencies ?? {}).filter(name => name.startsWith("litesvm-")).flatMap(name => {
        try {
            const file = nativeRequire.resolve(name);
            return nativeRequire.cache[file] ? [{ name, file }] : [];
        }
        catch {
            return [];
        }
    });
    if (binaries.length !== 1)
        throw Error("Cannot identify the loaded resident native adapter");
    const binary = binaries[0];
    adapterPin = Object.freeze({ package: "litesvm-v1", version: info.version, nativePackage: binary.name,
        nativeArtifact: basename(binary.file), nativeSha256: hash(readFileSync(binary.file)),
        platform: process.platform, arch: process.arch,
        nodeVersion: process.version, moduleAbi: process.versions.modules, napiVersion: process.versions.napi,
        lockfileSha256: hash(readFileSync(new URL("../package-lock.json", import.meta.url))),
        featureConfiguration: "LiteSVM 1.6.2 standard-constructor defaults; immutable during jobs",
        sysvarConfiguration: "captured Clock and verified Rent; other sysvar data must match",
        accountProjection: "owner/data/lamports/executable; pinned LiteSVM JS adapter projects rentEpoch to zero",
        accountFields: Object.freeze(["owner", "data", "lamports", "executable"]),
        unavailableNativeFields: Object.freeze(["rentEpoch"]), rpcRentEpochProjection: "0",
        signatureVerification: true, blockhashVerification: true,
        transactionHistoryCapacity: String(HISTORY_CAPACITY), journalAccountLimit: MAX_JOURNAL_ACCOUNTS,
        journalByteLimit: MAX_JOURNAL_BYTES });
    return adapterPin;
}
type Frame = {
    installing: boolean;
    active: boolean;
    identity: Readonly<ResidentInstalledView>;
    journal: Map<string, Image>;
    bytes: number;
    clock: Clock;
    rawClock: Image;
    blockhash: string;
    wrapper: FixtureBank;
};
type Slot = {
    kernel: FixtureBank;
    vm: LiteSVM;
    loadSlot: number;
    active?: Frame;
    completed: number;
    builtinKeys: string[];
};
export type ResidentRuntimeOptions = {
    create(clock?: Buffer): FixtureBank;
    programSeal: string;
    programs: readonly {
        address: string;
        programdata: string | null;
        elfHash: string;
        deploymentSlot: string | null;
    }[];
    expectedVersion?: string;
};
export class ResidentBankRuntime {
    private readonly options: ResidentRuntimeOptions;
    private readonly immutable: Set<string>;
    private readonly slots: Partial<Record<SlotRole, Slot>> = {};
    private readonly frames = new WeakMap<FixtureBank, {
        slot: Slot;
        role: SlotRole;
        frame: Frame;
    }>();
    private readonly descriptor: Readonly<Record<string, unknown>>;
    private readonly runtimeId: string;
    private sequence = 0;
    private retired = false;
    private retirementReason: string | undefined;
    private readonly last: Partial<Record<SlotRole, Readonly<ResidentInstalledView>>> = {};
    private readonly counters = { vmCreates: 0, programLoads: 0, startupCreates: 0, recoveryCreates: 0,
        earlierClockReplacements: 0, leases: 0, reuses: 0, rollbacks: 0, restoredAccounts: 0, deletedAccounts: 0,
        retiredLeases: 0, peakJournalBytes: 0, peakJournalAccounts: 0 };
    constructor(options: ResidentRuntimeOptions) {
        this.options = options;
        const pin = residentAdapterPin();
        if (options.expectedVersion !== undefined && options.expectedVersion !== pin.version)
            throw Error("Unsupported resident runtime version request");
        this.immutable = new Set(options.programs.flatMap(p => [p.address, ...(p.programdata ? [p.programdata] : [])]));
        this.descriptor = Object.freeze({ ...pin, programSeal: options.programSeal,
            programs: Object.freeze(options.programs.map(p => Object.freeze({ ...p }))) });
        this.runtimeId = hash(JSON.stringify(this.descriptor));
    }
    retire(reason: string) {
        this.retired = true;
        this.retirementReason ??= reason;
        for (const slot of Object.values(this.slots))
            if (slot?.active?.active) {
                slot.active.active = false;
                this.counters.retiredLeases++;
            }
    }
    status() {
        return { mode: "resident" as const, retirementRequired: this.retired, reason: this.retirementReason,
            runtime: { ...this.descriptor, id: this.runtimeId }, counters: { ...this.counters },
            activeLeases: Object.values(this.slots).filter(s => s?.active?.active).length,
            retiringLeases: Object.values(this.slots).filter(s => s?.active && !s.active.active).length,
            installed: { ...this.last } };
    }
    private ready() { if (this.retired)
        throw Error("Resident worker retirement required: " + this.retirementReason); }
    private create(role: SlotRole, clock?: Buffer, recovery = false) {
        this.ready();
        const before = fixtureRuntimeCounters();
        const kernel = this.options.create(clock), after = fixtureRuntimeCounters(), vm = kernel.vm;
        vm.withSigverify(true).withBlockhashCheck(true).withTransactionHistory(HISTORY_CAPACITY);
        this.counters.vmCreates += after.vmCreates - before.vmCreates;
        this.counters.programLoads += after.programLoads - before.programLoads;
        if (recovery)
            this.counters.recoveryCreates++;
        else
            this.counters.startupCreates++;
        const builtinKeys = vm.getProgramAccounts(kit.address("NativeLoader1111111111111111111111111111111"))
            .filter(account => account.executable).map(account => String(account.address));
        const slot: Slot = { kernel, vm, loadSlot: Number(vm.getClock().slot), completed: 0, builtinKeys };
        this.slots[role] = slot;
        return slot;
    }
    warm(trial = false, primaryClock?: Buffer) {
        this.ready();
        this.slots.primary ??= this.create("primary", primaryClock);
        if (trial)
            this.slots.trial ??= this.create("trial");
    }
    private slot(role: SlotRole, at: number, clock: Buffer) {
        this.ready();
        let slot = this.slots[role];
        if (slot?.active)
            throw Error("Resident bank slot is occupied");
        if (slot && slot.loadSlot > at) {
            this.counters.earlierClockReplacements++;
            slot = this.create(role, clock, true);
        }
        return slot ?? this.create(role, clock);
    }
    private begin(role: SlotRole, view: ViewInput, clock: Buffer) {
        const slot = this.slot(role, view.slot, clock), vm = slot.vm;
        vm.withTransactionHistory(0n).withTransactionHistory(HISTORY_CAPACITY);
        const identity = Object.freeze({ ...view, role, lease: ++this.sequence, runtimeId: this.runtimeId,
            blockhash: String(vm.latestBlockhash()), nativeLoadSlot: slot.loadSlot, clockSha256: hash(clock) });
        const frame = {} as Frame;
        const assertActive = () => {
            if (!frame.active || slot.active !== frame || this.retired)
                throw Error("Revoked resident bank lease");
        };
        const guard: FixtureBankLease = {
            identity,
            assertActive,
            beforeWrite: (key, next) => {
                assertActive();
                if (this.immutable.has(key)) {
                    this.retire("Attempted runtime program mutation");
                    throw Error("Resident program material is immutable");
                }
                if (next && (next.executable || next.programAddress === "NativeLoader1111111111111111111111111111111")) {
                    this.retire("Attempted executable/cache mutation");
                    throw Error("Resident executable installation is forbidden");
                }
                const previous = frame.journal.has(key) ? frame.journal.get(key)! : image(vm, key);
                if (key === CLOCK && next && (next.programAddress !== SYSVAR || !Buffer.from(next.data).equals(clock))) {
                    this.retire("Changed installed Clock identity");
                    throw Error("Clock differs from the installed view");
                }
                if (previous?.executable || previous?.programAddress === "NativeLoader1111111111111111111111111111111") {
                    this.retire("Attempted builtin/cache mutation");
                    throw Error("Resident builtin material is immutable");
                }
                const installingRent = key === RENT && frame.installing && previous?.programAddress === SYSVAR &&
                    next?.programAddress === SYSVAR && validRent(next.data) && !frame.journal.has(key);
                if (key === RENT && !frame.installing && frame.journal.has(key) && !sameImage(next ?? null, image(vm, RENT))) {
                    this.retire("Changed installed Rent");
                    throw Error("Rent differs from installed view");
                }
                if (!installingRent && key !== CLOCK && (previous?.programAddress === SYSVAR || next?.programAddress === SYSVAR) &&
                    (!previous || !next || previous.programAddress !== SYSVAR || next.programAddress !== SYSVAR ||
                        !Buffer.from(previous.data).equals(Buffer.from(next.data)))) {
                    this.retire("Changed resident sysvar configuration");
                    throw Error("Unsupported resident sysvar data change at " + key);
                }
                if (frame.journal.has(key))
                    return;
                const bytes = previous?.data.length ?? 0;
                if (frame.journal.size >= MAX_JOURNAL_ACCOUNTS || frame.bytes + bytes > MAX_JOURNAL_BYTES) {
                    this.retire("Resident rollback journal bound exceeded");
                    throw Error("Resident rollback journal bound exceeded");
                }
                frame.journal.set(key, previous);
                frame.bytes += bytes;
                this.counters.peakJournalBytes = Math.max(this.counters.peakJournalBytes, frame.bytes);
                this.counters.peakJournalAccounts = Math.max(this.counters.peakJournalAccounts, frame.journal.size);
            },
            beforeClock: next => {
                assertActive();
                if (next.slot !== clock.readBigUInt64LE() || next.epochStartTimestamp !== clock.readBigInt64LE(8) ||
                    next.epoch !== clock.readBigUInt64LE(16) || next.leaderScheduleEpoch !== clock.readBigUInt64LE(24) ||
                    next.unixTimestamp !== clock.readBigInt64LE(32)) {
                    this.retire("Changed installed Clock identity");
                    throw Error("Clock differs from the installed view");
                }
            },
            missing: () => this.retire("Unresolved resident account read"),
            retire: reason => this.retire(reason),
        };
        const wrapper = new FixtureBank(slot.kernel.directory, slot.kernel.fixture, vm, [...this.immutable, ...slot.builtinKeys, CLOCK], undefined, true, guard);
        Object.assign(frame, { active: true, installing: true, identity, journal: new Map<string, Image>(), bytes: 0,
            clock: copyClock(vm.getClock()), rawClock: image(vm, CLOCK), blockhash: String(vm.latestBlockhash()), wrapper });
        slot.active = frame;
        this.frames.set(wrapper, { slot, role, frame });
        this.last[role] = identity;
        this.counters.leases++;
        if (slot.completed)
            this.counters.reuses++;
        return { slot, frame, wrapper };
    }
    private sealInstall(frame: Frame, slot: Slot) {
        frame.installing = false;
        if (frame.journal.has(RENT)) {
            const rent = image(slot.vm, RENT);
            if (!rent || !matchesRent(slot.vm, rent.data))
                throw Error("Resident Rent sysvar cache differs from captured bytes");
        }
    }
    private finish(slot: Slot, frame: Frame) {
        if (this.retired) {
            frame.active = false;
            return;
        }
        try {
            if (String(slot.vm.latestBlockhash()) !== frame.blockhash)
                throw Error("Resident blockhash history changed");
            slot.vm.setClock(copyClock(frame.clock));
            for (const [key, previous] of [...frame.journal].reverse()) {
                if (previous) {
                    slot.vm.setAccount(previous);
                    this.counters.restoredAccounts++;
                }
                else {
                    remove(slot.vm, key);
                    this.counters.deletedAccounts++;
                }
            }
            if (frame.rawClock)
                slot.vm.setAccount(frame.rawClock);
            else
                remove(slot.vm, CLOCK);
            slot.vm.withSigverify(true).withBlockhashCheck(true).withTransactionHistory(0n).withTransactionHistory(HISTORY_CAPACITY);
            for (const [key, previous] of frame.journal)
                if (!sameImage(previous, image(slot.vm, key)))
                    throw Error("Resident account rollback mismatch " + key);
            const oldRent = frame.journal.get(RENT);
            if (oldRent && !matchesRent(slot.vm, oldRent.data))
                throw Error("Resident Rent cache rollback mismatch");
            if (clockText(slot.vm.getClock()) !== clockText(frame.clock) ||
                String(slot.vm.latestBlockhash()) !== frame.blockhash)
                throw Error("Resident runtime context rollback mismatch");
            this.counters.rollbacks++;
            slot.completed++;
            slot.active = undefined;
            frame.journal.clear();
            frame.active = false;
        }
        catch (error) {
            this.retire("Resident rollback failed: " + String(error));
            throw error;
        }
    }
    async capture<T>(view: ViewInput, clock: Buffer, install: (bank: FixtureBank) => void, work: (bank: FixtureBank) => Promise<T>): Promise<T> {
        this.ready();
        if (view.programSeal !== this.options.programSeal || !Number.isSafeInteger(view.slot) || view.slot < 0 ||
            !/^[0-9a-f]{64}$/.test(view.contentId) || clock.length !== 40 || clock.readBigUInt64LE() !== BigInt(view.slot)) {
            this.retire("Invalid resident installed-view identity");
            throw Error("Invalid resident installed-view identity");
        }
        const { slot, frame, wrapper } = this.begin("primary", view, clock);
        try {
            install(wrapper);
            this.sealInstall(frame, slot);
            return await work(wrapper);
        }
        catch (error) {
            this.retire("Resident job failed: " + String(error));
            throw error;
        }
        finally {
            if (this.slots.trial?.active)
                this.retire("Unsettled resident trial");
            this.finish(slot, frame);
        }
    }
    async trial<T>(source: FixtureBank, work: (bank: FixtureBank) => Promise<T>): Promise<T> {
        const outer = this.frames.get(source);
        if (!outer || outer.role !== "primary" || !outer.frame.active || outer.slot.active !== outer.frame)
            throw Error("Trial requires the active primary resident bank");
        this.ready();
        const rows = source.residentMutableState(), currentClock = source.vm.getClock();
        const raw = source.vm.getAccount(kit.address(CLOCK));
        if (!raw.exists)
            throw Error("Resident trial lacks Clock");
        const view = { ...outer.frame.identity, parentLease: outer.frame.identity.lease,
            contentId: hash(JSON.stringify(rows.map(r => [r.address, r.account ? {
                    owner: r.account.programAddress, lamports: String(r.account.lamports), executable: r.account.executable,
                    data: hash(r.account.data)
                } : null]))) };
        const { slot, frame, wrapper } = this.begin("trial", view, Buffer.from(raw.data));
        wrapper.onMissingRead = source.onMissingRead;
        try {
            for (const row of rows) {
                wrapper.declareLocal(row.address);
                if (!row.account) {
                    wrapper.removeMutableAccount(row.address);
                    continue;
                }
                if (row.account.executable || row.account.programAddress === "NativeLoader1111111111111111111111111111111")
                    continue;
                wrapper.setMutableAccount(row.account);
            }
            wrapper.setCapturedClock(copyClock(currentClock));
            wrapper.setMutableAccount({ ...raw, data: Uint8Array.from(raw.data) });
            this.sealInstall(frame, slot);
            return await work(wrapper);
        }
        catch (error) {
            this.retire("Resident trial failed: " + String(error));
            throw error;
        }
        finally {
            this.finish(slot, frame);
        }
    }
}
