import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { AddressLookupTableAccount, Connection, PublicKey, } from "@solana/web3.js";
import * as kit from "@solana/kit";
import { WorkerAccountVM } from "./worker-account-vm.ts";
import { LiteSVM, Clock, FailedTransactionMetadata, type TransactionMetadata, } from "litesvm-v1";
export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const LOADER = "BPFLoaderUpgradeab1e11111111111111111111111";
export const CLOCK = "SysvarC1ock11111111111111111111111111111111";
export type SnapshotAccount = {
    address: string;
    slot: number;
    exists: boolean;
    owner?: string;
    executable?: boolean;
    lamports?: string;
    rentEpoch?: string;
    dataLength?: number;
    dataHash?: string;
};
export type FixtureManifest = {
    schema: 1;
    discoveryOnlySupplement?: {
        address: string;
        slot: number;
        originalManifestHash: string;
        reason: string;
    };
    capturedAt: string;
    genesisHash: string;
    commitment: "confirmed";
    slot: number;
    slotRange: number[];
    accounts: SnapshotAccount[];
    programs: {
        address: string;
        programdata: string | null;
        deploymentSlot: string | null;
        elfHash: string;
        loader: string;
        authority: string | null;
    }[];
    routeHash: string;
    policyHash: string;
    borrowerPlan: unknown;
    methods: Record<string, number>;
    [key: string]: unknown;
};
export type FixtureBankLease = {
    assertActive(): void;
    beforeWrite(address: string, next?: kit.EncodedAccount): void;
    beforeClock(clock: Clock): void;
    missing(addresses: string[]): void;
    retire(reason: string): void;
    readonly identity: Readonly<Record<string, unknown>>;
};
const runtimeCounters = { vmCreates: 0, programLoads: 0 };
export function fixtureRuntimeCounters() { return { ...runtimeCounters }; }
const runtimeLoaderCapabilities = new Set([
    "NativeLoader1111111111111111111111111111111",
    "BPFLoader1111111111111111111111111111111111",
    "BPFLoader2111111111111111111111111111111111",
    "BPFLoaderUpgradeab1e11111111111111111111111",
    "LoaderV411111111111111111111111111111111111",
]);
function loadContent(directory: string, row: SnapshotAccount) {
    if (!row.dataHash || !/^[0-9a-f]{64}$/.test(row.dataHash))
        throw Error("Invalid account digest " + row.address);
    const bytes = gunzipSync(readFileSync(join(directory, "blobs", row.dataHash + ".gz")));
    if (bytes.length !== row.dataLength || sha256(bytes) !== row.dataHash)
        throw Error("Corrupt account " + row.address);
    return bytes;
}
function serializeMeta(meta: TransactionMetadata) {
    const text = meta.toString();
    return {
        logs: meta.logs(),
        unitsConsumed: Number(meta.computeUnitsConsumed()),
        feeLamports: text.match(/\bfee: (\d+)/)?.[1] ?? null,
        loadedAccountsDataSize: Number(text.match(/loaded_accounts_data_size: (\d+)/)?.[1] ?? NaN),
        innerInstructions: meta.innerInstructions().map((items, index) => ({
            index,
            instructions: items.map((item) => {
                const ix = item.instruction();
                return {
                    programIdIndex: ix.programIdIndex(),
                    accounts: [...ix.accounts()],
                    data: kit.getBase58Decoder().decode(ix.data()),
                    stackHeight: item.stackHeight(),
                };
            }),
        })),
        returnData: {
            programId: new PublicKey(meta.returnData().programId()).toBase58(),
            data: [
                Buffer.from(meta.returnData().data()).toString("base64"),
                "base64",
            ],
        },
    };
}
function decodedWire(bytes: Uint8Array) {
    const tx = kit.getTransactionDecoder().decode(bytes);
    if (!Buffer.from(kit.getTransactionEncoder().encode(tx)).equals(bytes))
        throw Error("Noncanonical transaction wire");
    return tx;
}
function jsonError(failure: FailedTransactionMetadata) {
    const err = failure.err();
    if (typeof err === "object" && "index" in err && "err" in err) {
        const ix = err.err();
        return {
            InstructionError: [
                err.index,
                typeof ix === "object" && "code" in ix
                    ? { Custom: ix.code }
                    : String(ix),
            ],
        };
    }
    return typeof err === "object" ? err.toString() : String(err);
}
export type NativeViewConfig = {
    encoding?: string;
    sigVerify?: boolean;
    replaceRecentBlockhash?: boolean;
    innerInstructions?: boolean;
    accounts?: {
        encoding?: string;
        addresses: string[];
    };
    minContextSlot?: number;
    commitment?: string;
};
export type NativeViewValue = ReturnType<FixtureBank["simulateReadOnly"]>;
const semanticOwners = new WeakMap<LiteSVM, object>();
export class MissingPlanningAccount extends Error {
    readonly address: string;
    constructor(address: string) {
        super("Uncaptured planning account " + address);
        this.address = address;
    }
}
export class UnsupportedPlanningCapability extends Error {
}
export class UnsupportedPlanningRpc extends Error {
    readonly method: string;
    constructor(method: string) {
        super("Unsupported sealed-bank RPC " + method);
        this.method = method;
    }
}
export class FixtureBank {
    readonly checkedAddress: (text: string) => kit.Address;
    private readonly workerCapture: boolean;
    private readonly nativeVm: LiteSVM;
    private readonly leasedVm?: LiteSVM;
    private readonly lease?: FixtureBankLease;
    readonly fixture: FixtureManifest;
    readonly directory: string;
    readonly connection: Connection;
    economicReads?: {
        observeMethod(method: string): void;
        observeRent(size: number, rent: number): void;
        observeView(wire: string, config: NativeViewConfig, value: NativeViewValue): void;
    };
    get semanticRuntimeOwner() {
        this.lease?.assertActive();
        if (!this.lease)
            return undefined;
        let owner = semanticOwners.get(this.nativeVm);
        if (!owner) {
            owner = Object.freeze({});
            semanticOwners.set(this.nativeVm, owner);
        }
        return owner;
    }
    readonly missing = new Set<string>();
    onMissingRead?: (addresses: string[]) => void;
    private readonly known: Set<string>;
    private readonly freshClone?: () => FixtureBank;
    private readonly capturedReadsOnly: boolean;
    constructor(directory: string, fixture: FixtureManifest, vm: LiteSVM, known?: Iterable<string>, freshClone?: () => FixtureBank, capturedReadsOnly = false, lease?: FixtureBankLease) {
        this.lease = lease;
        this.freshClone = freshClone;
        this.capturedReadsOnly = capturedReadsOnly;
        this.directory = directory;
        this.fixture = fixture;
        this.nativeVm = vm;
        this.workerCapture = capturedReadsOnly && vm instanceof WorkerAccountVM;
        this.checkedAddress = vm instanceof WorkerAccountVM ? vm.checkedAddress : kit.address;
        if (lease) {
            this.leasedVm = new Proxy(vm, {
                get: (target, property) => {
                    lease.assertActive();
                    if (typeof property !== "string" ||
                        !(["getAccount", "getBalance", "getClock", "getRent", "getTransaction"].includes(property) || property === "latestBlockhash" ||
                            property === "minimumBalanceForRentExemption"))
                        throw Error("Resident VM mutation requires the scoped bank API: " + String(property));
                    const value = Reflect.get(target, property, target);
                    if (typeof value !== "function")
                        throw Error("Unsupported resident VM access");
                    return (...args: unknown[]) => {
                        lease.assertActive();
                        if (property === "getAccount" || property === "getBalance")
                            this.checkAccess(String(args[0]));
                        return value.apply(target, args);
                    };
                },
                set: () => { throw Error("Resident VM mutation requires the scoped bank API"); },
            });
        }
        this.known = new Set(known ?? fixture.accounts.map((x) => x.address));
        this.connection = new Connection("http://sealed-fixture.invalid", {
            commitment: "confirmed",
            disableRetryOnRateLimit: true,
            fetch: async (_url, opts) => {
                const req = JSON.parse(String(opts?.body));
                let result;
                try {
                    result = await this.rpc(req.method, req.params ?? []);
                }
                catch (error) {
                    if (!this.onMissingRead || !this.missing.size)
                        throw error;
                    this.onMissingRead([...this.missing]);
                    return new Promise<Response>(() => { });
                }
                return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
            },
        });
        if (this.workerCapture) {
            const conn = this.connection;
            const original = Reflect.get(conn, "_rpcRequest");
            if (typeof original !== "function")
                throw Error("Unsupported web3.js worker transport");
            let sequence = 0;
            Reflect.set(conn, "_rpcRequest", async (method: string, params: unknown[]) => {
                if (method !== "getAccountInfo" && method !== "getMultipleAccounts")
                    return original.call(conn, method, params);
                try {
                    const result = await this.rpc(method, JSON.parse(JSON.stringify(params)));
                    return { jsonrpc: "2.0", id: String(++sequence), result };
                }
                catch (error) {
                    if (!this.onMissingRead || !this.missing.size)
                        throw error;
                    this.onMissingRead([...this.missing]);
                    return new Promise<never>(() => { });
                }
            });
        }
    }
    get vm() { this.lease?.assertActive(); return this.leasedVm ?? this.nativeVm; }
    get installedView() { this.lease?.assertActive(); return this.lease?.identity; }
    setMutableAccount(account: kit.EncodedAccount) {
        this.lease?.assertActive();
        if (this.lease && account.lamports <= 0n) {
            this.lease.retire("Non-null resident image has no lamports");
            throw Error("Non-null resident image requires positive lamports");
        }
        this.lease?.beforeWrite(String(account.address), account);
        this.nativeVm.setAccount(account);
        if (this.lease) {
            const actual = this.nativeVm.getAccount(account.address);
            if (!actual.exists || actual.programAddress !== account.programAddress || actual.lamports !== account.lamports ||
                actual.executable !== account.executable || !Buffer.from(actual.data).equals(Buffer.from(account.data))) {
                this.lease.retire("Resident account installation mismatch");
                throw Error("Resident account installation mismatch");
            }
        }
    }
    removeMutableAccount(address: string) {
        this.lease?.assertActive();
        if (this.lease && address === CLOCK) {
            this.lease.retire("Attempted installed Clock deletion");
            throw Error("Installed Clock cannot be deleted");
        }
        this.lease?.beforeWrite(address);
        this.nativeVm.setAccount({ address: kit.address(address), programAddress: kit.address("11111111111111111111111111111111"),
            data: new Uint8Array(), lamports: kit.lamports(0n), executable: false, space: 0n });
        if (this.lease && this.nativeVm.getAccount(kit.address(address)).exists) {
            this.lease.retire("Resident account deletion mismatch");
            throw Error("Resident account deletion mismatch");
        }
    }
    setCapturedClock(clock: Clock) {
        this.lease?.assertActive();
        this.lease?.beforeClock(clock);
        this.lease?.beforeWrite(CLOCK);
        this.nativeVm.setClock(clock);
    }
    fundFixtureAccount(address: string, amount: bigint) {
        this.lease?.assertActive();
        if (!this.known.has(address) || this.nativeVm.getAccount(kit.address(address)).exists || amount <= 0n)
            throw Error("Fixture funding requires a declared absent account and positive amount");
        this.setMutableAccount({ address: kit.address(address), programAddress: kit.address("11111111111111111111111111111111"),
            data: new Uint8Array(), lamports: kit.lamports(amount), executable: false, space: 0n });
    }
    residentMutableState() {
        this.lease?.assertActive();
        const immutable = new Set(this.fixture.programs.flatMap(p => [p.address, ...(p.programdata ? [p.programdata] : [])]));
        return [...this.known].filter(key => !immutable.has(key)).map(address => {
            const a = this.nativeVm.getAccount(kit.address(address));
            return { address, account: a.exists ? { ...a, data: Uint8Array.from(a.data) } : null };
        });
    }
    clone() {
        if (this.lease)
            throw Error("Resident trials require withCandidateTrial");
        const copy = this.freshClone ? this.freshClone() : loadBank(this.directory);
        copy.onMissingRead = this.onMissingRead;
        const immutable = new Set(this.fixture.programs.flatMap((p) => [
            p.address,
            ...(p.programdata ? [p.programdata] : []),
        ]));
        copy.vm.setClock(this.vm.getClock());
        for (const key of this.known) {
            copy.declareLocal(key);
            if (immutable.has(key))
                continue;
            const a = this.vm.getAccount(kit.address(key));
            const original = copy.vm.getAccount(kit.address(key));
            if (a.exists && !a.executable)
                copy.vm.setAccount(a);
            else if (!a.exists && original.exists)
                throw Error("Clone cannot restore closed captured account " + key);
        }
        if (copy.vm.latestBlockhash() !== this.vm.latestBlockhash())
            throw Error("Clone does not support mutated blockhash history");
        return copy;
    }
    declareLocal(address: string) {
        this.lease?.assertActive();
        this.known.add(this.checkedAddress(address));
    }
    resetReadScope() {
        if (this.lease)
            throw Error("Resident read scope is owned by its lease");
        if (!this.capturedReadsOnly)
            throw Error("Read scope reset requires a sealed shadow bank");
        this.known.clear();
        this.missing.clear();
        for (const account of this.fixture.accounts)
            this.known.add(account.address);
    }
    missingDependency(address: string): never {
        this.lease?.assertActive();
        this.missing.add(address);
        this.lease?.missing([...this.missing]);
        this.onMissingRead?.([...this.missing]);
        throw Error("Uncaptured fixture dependency " + address);
    }
    private account(address: string) {
        this.lease?.assertActive();
        const value = this.nativeVm.getAccount(this.checkedAddress(address));
        if ((this.capturedReadsOnly || !value.exists) && !this.known.has(address)) {
            this.missingDependency(address);
        }
        return value.exists ? value : null;
    }
    private checkAccess(address: string) {
        if (!this.workerCapture) {
            this.account(address);
            return;
        }
        this.lease?.assertActive();
        const key = this.checkedAddress(address);
        if (!this.known.has(key))
            this.missingDependency(key);
    }
    private encode(a: kit.EncodedAccount | null | undefined, slice?: {
        offset: number;
        length: number;
    }) {
        if (!a)
            return null;
        const bytes = Buffer.from(a.data);
        const body = slice
            ? bytes.subarray(slice.offset, slice.offset + slice.length)
            : bytes;
        return {
            lamports: Number(a.lamports),
            owner: a.programAddress,
            executable: a.executable,
            rentEpoch: 0,
            space: Number(a.space),
            data: [body.toString("base64"), "base64"],
        };
    }
    private resolveTransaction(bytes: Uint8Array, committing: boolean) {
        this.lease?.assertActive();
        const tx = decodedWire(bytes);
        const msg = kit
            .getCompiledTransactionMessageDecoder()
            .decode(tx.messageBytes);
        const addresses = [...msg.staticAccounts];
        const writable: string[] = [];
        if (committing && this.lease) {
            const header = msg.header;
            for (let i = 0; i < msg.staticAccounts.length; i++) {
                if (i === 0 || (i < header.numSignerAccounts
                    ? i < header.numSignerAccounts - header.numReadonlySignerAccounts
                    : i < msg.staticAccounts.length - header.numReadonlyNonSignerAccounts))
                    writable.push(msg.staticAccounts[i]);
            }
        }
        if (msg.version === 0) {
            for (const lookup of msg.addressTableLookups ?? []) {
                const table = this.account(lookup.lookupTableAddress);
                if (!table)
                    throw Error("Missing lookup table " + lookup.lookupTableAddress);
                const entries = AddressLookupTableAccount.deserialize(Buffer.from(table.data)).addresses;
                for (const index of [
                    ...lookup.writableIndexes,
                    ...lookup.readonlyIndexes,
                ]) {
                    if (!entries[index])
                        throw Error("Invalid sealed lookup-table index " + index);
                    addresses.push(kit.address(String(entries[index])));
                }
                if (committing && this.lease)
                    for (const index of lookup.writableIndexes)
                        writable.push(String(entries[index]));
            }
        }
        const discoveryOnly = this.fixture.discoveryOnlySupplement?.address;
        if (this.lease && addresses.some(address => runtimeLoaderCapabilities.has(address))) {
            this.lease.retire("Transaction carries a runtime-loader capability");
            throw Error("Resident transactions cannot carry runtime-loader capabilities");
        }
        for (const address of addresses) {
            if (committing && address === discoveryOnly)
                throw Error("Later-slot discovery account cannot participate in a committing transaction");
            this.checkAccess(address);
        }
        for (const address of new Set(writable))
            this.lease?.beforeWrite(address);
        return tx;
    }
    send(bytes: Uint8Array) {
        const tx = this.resolveTransaction(bytes, true);
        const result = this.nativeVm.sendTransaction(tx);
        const failure = result instanceof FailedTransactionMetadata;
        return {
            success: !failure,
            error: failure ? JSON.stringify(jsonError(result)) : null,
            ...serializeMeta(failure ? result.meta() : result),
            wireSha256: sha256(bytes),
            wireBytes: bytes.length,
        };
    }
    simulateReadOnly(wire: string, config: NativeViewConfig) {
        if (config.encoding !== "base64")
            throw Error("Expected base64 simulation");
        const tx = this.resolveTransaction(Buffer.from(wire, "base64"), false);
        this.nativeVm.withSigverify(config.sigVerify === true);
        try {
            const result = this.nativeVm.simulateTransaction(tx);
            const failed = result instanceof FailedTransactionMetadata;
            const meta = serializeMeta(result.meta());
            const post = new Map(failed || (this.workerCapture && !config.accounts?.addresses?.length)
                ? []
                : result.postAccounts().map((a) => [String(a.address), a]));
            return {
                ...meta,
                innerInstructions: config.innerInstructions
                    ? meta.innerInstructions
                    : null,
                err: failed ? jsonError(result) : null,
                fee: meta.feeLamports === null ? null : Number(meta.feeLamports),
                accounts: config.accounts?.addresses?.map((a: string) => this.encode(post.get(a) ?? this.account(a))) ?? null,
            };
        }
        finally {
            this.nativeVm.withSigverify(true);
        }
    }
    async rpc(method: string, params: any[]): Promise<any> {
        this.economicReads?.observeMethod(method);
        this.lease?.assertActive();
        const context = { slot: Number(this.vm.getClock().slot) };
        const config = params[method === "getLatestBlockhash" ||
            method === "getSlot" ||
            method === "getBlockHeight"
            ? 0
            : 1] ?? {};
        if (config.minContextSlot > context.slot)
            throw Error("minContextSlot exceeds sealed bank");
        switch (method) {
            case "getAccountInfo":
                return {
                    context,
                    value: this.encode(this.account(params[0]), config.dataSlice),
                };
            case "getMultipleAccounts":
                return {
                    context,
                    value: params[0].map((a: string) => this.encode(this.account(a), config.dataSlice)),
                };
            case "getLatestBlockhash":
                return {
                    context,
                    value: {
                        blockhash: this.vm.latestBlockhash(),
                        lastValidBlockHeight: context.slot + 150,
                    },
                };
            case "getSlot":
            case "getBlockHeight":
                return context.slot;
            case "getBalance":
                return {
                    context,
                    value: Number(this.account(params[0])?.lamports ?? 0n),
                };
            case "getMinimumBalanceForRentExemption": {
                const rent = Number(this.vm.minimumBalanceForRentExemption(BigInt(params[0])));
                this.economicReads?.observeRent(params[0], rent);
                return rent;
            }
            case "getGenesisHash":
                return this.fixture.genesisHash;
            case "simulateTransaction": {
                const value = this.simulateReadOnly(params[0], config);
                this.economicReads?.observeView(params[0], config, value);
                return { context, value };
            }
            default:
                throw new UnsupportedPlanningRpc(method);
        }
    }
}
export function loadBank(directory: string) {
    const bytes = readFileSync(join(directory, "manifest.json"));
    if (sha256(bytes) !==
        readFileSync(join(directory, "manifest.sha256"), "utf8").trim())
        throw Error("Fixture manifest digest mismatch");
    const fixture: FixtureManifest = JSON.parse(bytes.toString());
    if (fixture.schema !== 1 ||
        sha256(readFileSync(join(directory, "route.json"))) !== fixture.routeHash ||
        sha256(readFileSync(join(directory, "policy.json"))) !==
            fixture.policyHash ||
        sha256(readFileSync(join(directory, "borrower-plan.json"))) !==
            fixture.borrowerPlanHash)
        throw Error("Invalid sealed fixture");
    const data = new Map<string, Buffer>();
    for (const row of fixture.accounts.filter((a) => a.exists))
        data.set(row.address, loadContent(directory, row));
    return materializeBank(directory, fixture, data);
}
export function materializeBank(directory: string, fixture: FixtureManifest, data: ReadonlyMap<string, Buffer>, freshClone?: () => FixtureBank, strict = false, vm: LiteSVM = new LiteSVM()) {
    runtimeCounters.vmCreates++;
    const clock = data.get(CLOCK);
    if (!clock || clock.length !== 40)
        throw Error("Missing or invalid clock");
    vm.warpToSlot(clock.readBigUInt64LE());
    vm.setClock(new Clock(clock.readBigUInt64LE(), clock.readBigInt64LE(8), clock.readBigUInt64LE(16), clock.readBigUInt64LE(24), clock.readBigInt64LE(32)));
    const capturedRows = new Map(fixture.accounts.map((a) => [a.address, a]));
    const programAddresses = new Set<string>();
    const legacyLoaders = new Set([
        "BPFLoader1111111111111111111111111111111111",
        "BPFLoader2111111111111111111111111111111111",
    ]);
    for (const p of fixture.programs) {
        const account = capturedRows.get(p.address);
        if (programAddresses.has(p.address) ||
            fixture.accounts.filter((a) => a.address === p.address).length !== 1 ||
            !account?.exists || !account.executable || account.owner !== p.loader ||
            (p.programdata ? p.loader !== LOADER : !legacyLoaders.has(p.loader)))
            throw Error("Invalid captured program account or loader " + p.address);
        programAddresses.add(p.address);
        const binary = data.get(p.programdata ?? p.address);
        if (!binary)
            throw Error("Missing deployed program data " + p.address);
        if (p.programdata) {
            const programdata = capturedRows.get(p.programdata);
            if (fixture.accounts.filter((a) => a.address === p.programdata).length !== 1 ||
                !programdata?.exists || programdata.executable !== false || programdata.owner !== p.loader)
                throw Error("Invalid captured programdata account " + p.address);
            const descriptor = data.get(p.address);
            if (!descriptor ||
                descriptor.length !== 36 ||
                descriptor.readUInt32LE() !== 2 ||
                String(new PublicKey(descriptor.subarray(4))) !== p.programdata ||
                binary.length < 45 ||
                binary.readUInt32LE() !== 3)
                throw Error("Invalid deployed program descriptor " + p.address);
            const slot = binary.readBigUInt64LE(4);
            const authority = binary[12] === 1
                ? String(new PublicKey(binary.subarray(13, 45)))
                : null;
            if (slot > BigInt(fixture.slot) ||
                String(slot) !== p.deploymentSlot ||
                binary[12] > 1 ||
                authority !== p.authority)
                throw Error("Program deployment metadata differs from captured bank " + p.address);
        }
        const elf = p.programdata ? binary.subarray(45) : binary;
        if (sha256(elf) !== p.elfHash)
            throw Error("Wrong executable " + p.address);
    }
    const ordered = fixture.accounts
        .filter((a) => a.exists)
        .sort((a, b) => Number(a.executable) - Number(b.executable));
    for (const a of ordered) {
        if (a.owner === "NativeLoader1111111111111111111111111111111")
            continue;
        const bytes = data.get(a.address)!;
        vm.setAccount({
            address: kit.address(a.address),
            programAddress: kit.address(a.owner!),
            lamports: kit.lamports(BigInt(a.lamports!)),
            executable: !!a.executable,
            data: bytes,
            space: BigInt(bytes.length),
        });
        if (programAddresses.has(a.address))
            runtimeCounters.programLoads++;
    }
    return new FixtureBank(directory, fixture, vm, undefined, freshClone, strict);
}
