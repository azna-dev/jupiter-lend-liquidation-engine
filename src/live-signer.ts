import { reviewedTip } from "./tip-recipients.ts";
import { openSync, closeSync, constants, fstatSync, readFileSync, } from "node:fs";
import { resolve, dirname } from "node:path";
import * as kit from "@solana/kit";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, } from "@solana/spl-token";
import { inspectSetupWire, type SetupContext, type SetupLifetime, } from "./pilot-account-wire.ts";
import { isPublishedFixtureIdentity, liveMints, ownedAddresses, } from "./live-valuation.ts";
import type { LiveRpc } from "./live-delivery.ts";
import { validatePolicy, type CompositePolicy } from "./composite-policy.ts";
import { sha256 } from "./lifecycle.ts";
import { branchProfileId, branchPrincipal, verifyBranchInstruction, type BranchAuthorization } from "./eurc-branch.ts";
import { verifyReferenceWire, verifyReferencePrivileges } from "./market-wire.ts";
import { referenceMarket, monitoredMarket } from "./market-registry.ts";
import type { SenderRoute } from "./sender-race.ts";
import { buildFittedEqualTipRace, senderTipExposure } from "./sender-race-wire.ts";
import { senderNonceAddress } from "./sender-race-nonce.ts";
const lending = "jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS", vault = "jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi", orca = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
type RaceScope = Pick<CompositePolicy, "maxWireBytes" | "maxAccounts" | "maxTrace" | "nativeCostAllowanceLamports" | "priorityFeeLamports">;
export const deliveryMinimum = {
    rpc: 0,
    "triton-jet": 0,
    "sender-swqos": 5000,
    "sender-max": 1000000,
};
export type DeliveryPath = keyof typeof deliveryMinimum;
const authorizedReviews = new WeakMap<object, {
    owner: string;
    hash: string;
    raceScope?: RaceScope;
}>();
export async function signSetupReviewed(tx: kit.Transaction, context: SetupContext, lifetime: SetupLifetime, credential: string, assertAuthority: () => void) {
    if (isPublishedFixtureIdentity(context.owner) ||
        isPublishedFixtureIdentity(context.reserve))
        throw Error("Published fixture keys cannot access the live signer");
    const wire = Uint8Array.from(kit.getTransactionEncoder().encode(tx));
    const inspected = Object.freeze(inspectSetupWire(context, lifetime, wire));
    authorizedReviews.set(inspected, {
        owner: context.owner,
        hash: inspected.hash,
    });
    return signReviewed(tx, context.owner, inspected, credential, assertAuthority);
}
type WireReview = {
    owner: string;
    reserve: string;
    kind: "liquidation" | "cleanup";
    tip: number;
    minUsdc: bigint;
    policy: CompositePolicy;
    allowedPrincipals?: readonly string[];
    requestedPrincipal?: string;
    marketId?: number;
    repaymentBank?: import("./eurc-pool-wire.ts").Capture;
    fixtureVenue?: {
        engine: import("./venue-repayment-plan.ts").VenueEvaluator;
        minimumSeized: bigint;
        debtUsed: bigint;
    };
    branchProfile?: typeof branchProfileId;
    branch?: BranchAuthorization | null;
};
export function inspectLiveWire(wire: Uint8Array, expected: kit.Transaction, args: WireReview) {
    return inspectWire(wire, expected, args, false);
}
export function inspectFixtureMarketWire(wire: Uint8Array, expected: kit.Transaction, args: WireReview) {
    if (args.marketId === undefined || args.owner === args.reserve || !isPublishedFixtureIdentity(args.owner) ||
        !isPublishedFixtureIdentity(args.reserve))
        throw Error("Expected isolated public fixture accounts");
    return inspectWire(wire, expected, args, true);
}
function inspectWire(wire: Uint8Array, expected: kit.Transaction, args: WireReview, fixture: boolean) {
    if (args.fixtureVenue && (!fixture || args.kind !== "liquidation" || args.marketId === undefined))
        throw Error("Venue trial review is restricted to isolated fixture liquidations");
    const tx = kit.getTransactionDecoder().decode(wire);
    if (!Buffer.from(tx.messageBytes).equals(Buffer.from(expected.messageBytes)) ||
        !Buffer.from(kit.getTransactionEncoder().encode(tx)).equals(wire))
        throw Error("Final wire differs from independently reconstructed route");
    const m = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (m.version !== 1 ||
        m.header.numSignerAccounts !== 1 ||
        m.staticAccounts[0] !== args.owner ||
        m.staticAccounts.some((k) => k === args.reserve) ||
        new Set(m.staticAccounts).size !== m.staticAccounts.length)
        throw Error("Unexpected signer, reserve or account table");
    const policy = validatePolicy(args.policy);
    const raceScope = args.kind === "liquidation" && args.tip === 0 ? {
        maxWireBytes: policy.maxWireBytes, maxAccounts: policy.maxAccounts, maxTrace: policy.maxTrace,
        nativeCostAllowanceLamports: policy.nativeCostAllowanceLamports, priorityFeeLamports: policy.priorityFeeLamports,
    } : undefined;
    const config = kit.decompileTransactionConfig(m.configMask, m.configValues);
    if (args.minUsdc <= 0n ||
        args.tip < 0 ||
        wire.length > policy.maxWireBytes ||
        m.numStaticAccounts > policy.maxAccounts ||
        config.heapSize !== undefined ||
        config.computeUnitLimit !== policy.computeUnitLimit ||
        config.loadedAccountsDataSizeLimit !== policy.loadedAccountsDataSizeLimit ||
        (config.priorityFeeLamports ?? 0n) !== BigInt(policy.priorityFeeLamports) ||
        args.tip + 5000 + policy.priorityFeeLamports >
            policy.nativeCostAllowanceLamports)
        throw Error("Unsigned resource, absolute fee or tip policy mismatch");
    const keys = ownedAddresses(args.owner, args.reserve);
    const wireRole = (index: number) => index < m.header.numSignerAccounts
        ? 2 + Number(index < m.header.numSignerAccounts - m.header.numReadonlySignerAccounts)
        : Number(index < m.numStaticAccounts - m.header.numReadonlyNonSignerAccounts);
    const ix = m.instructionHeaders.map((h, i) => ({
        program: String(m.staticAccounts[h.programAccountIndex]),
        accounts: m.instructionPayloads[i].instructionAccountIndices.map((k) => String(m.staticAccounts[k])),
        data: Buffer.from(m.instructionPayloads[i].instructionData),
        roles: Array.from(m.instructionPayloads[i].instructionAccountIndices, wireRole),
    }));
    if (args.branchProfile !== undefined && (args.branchProfile !== branchProfileId || args.tip !== 0 ||
        (args.kind === "liquidation" && args.requestedPrincipal !== String(branchPrincipal))))
        throw Error("Unexpected branch-qualified wire scope");
    if (args.branch) {
        if (args.kind !== "liquidation" || (args.marketId === undefined && args.branchProfile !== branchProfileId) || !ix[0])
            throw Error("Branch initializer lacks a matching qualified scope");
        verifyBranchInstruction(ix[0], args.owner, args.branch, args.marketId === undefined ? branchPrincipal : BigInt(args.requestedPrincipal ?? 0), args.marketId);
    }
    const system = String(SystemProgram.programId), token = String(TOKEN_PROGRAM_ID), ata = String(ASSOCIATED_TOKEN_PROGRAM_ID);
    const native = ix.filter((i) => i.program === system);
    if (native.length !== (args.tip ? 1 : 0) ||
        native.some((i) => i.accounts.join(",") !== [args.owner, reviewedTip("helius")].join(",") ||
            i.data.length !== 12 ||
            i.data.readUInt32LE(0) !== 2 ||
            i.data.readBigUInt64LE(4) !== BigInt(args.tip)))
        throw Error("Unexpected native debit or tip");
    if (args.marketId !== undefined) {
        const resolveMarket = fixture ? monitoredMarket : referenceMarket;
        if (args.tip !== 0 || args.branchProfile)
            throw Error("Unsupported reference-market delivery or maintenance");
        const checked = verifyReferenceWire(ix.slice(args.branch ? 1 : 0), { id: args.marketId, kind: args.kind, owner: args.owner, reserve: args.reserve, minUsdc: args.minUsdc,
            principal: args.requestedPrincipal ?? "", repaymentBank: args.repaymentBank, allowedPrincipals: args.allowedPrincipals ?? [], fixtureVenue: args.fixtureVenue }, resolveMarket);
        verifyReferencePrivileges(ix, args.owner, args.marketId, m.staticAccounts, wireRole, resolveMarket, checked?.venueInstructions);
        if (args.branch && !ix.some(i => i.program === vault && i.data.toString("hex", 0, 8) === "dfb3e27d302e274a" && i.accounts[9] === args.branch!.address))
            throw Error("Market liquidation uses a different branch");
        const inspected = Object.freeze({ tx, message: m, programs: ix.map(i => i.program) });
        if (!fixture)
            authorizedReviews.set(inspected, { owner: args.owner, hash: sha256(Uint8Array.from(tx.messageBytes)), raceScope });
        return inspected;
    }
    const steps = ix.slice(args.branch ? 1 : 0).filter((i) => i.program !== system);
    const final = steps.at(-1);
    if (!final ||
        final.program !== token ||
        final.data.length !== 10 ||
        final.data[0] !== 12 ||
        final.data[9] !== 6 ||
        final.data.readBigUInt64LE(1) < args.minUsdc ||
        final.accounts.join(",") !==
            [keys[3], liveMints[1], keys[5], args.owner].join(",") ||
        steps.slice(0, -1).some((s) => s.accounts.includes(keys[5])))
        throw Error("Invalid protected reserve transfer");
    if (args.kind === "liquidation") {
        for (let i = 0; i < 3; i++) {
            const close = steps[2 * i], create = steps[2 * i + 1];
            if (close?.program !== token ||
                close.data.toString("hex") !== "09" ||
                close.accounts.join(",") !==
                    [keys[2 + i], args.owner, args.owner].join(",") ||
                create?.program !== ata ||
                create.accounts[0] !== args.owner ||
                create.accounts[1] !== keys[2 + i] ||
                create.accounts[2] !== args.owner ||
                create.accounts[3] !== liveMints[i])
                throw Error("Unreviewed strategy reset");
        }
        const ops = steps.slice(6, -1).map((i) => i.program);
        if (ops.length !== 5 ||
            ops[0] !== lending ||
            ops.at(-1) !== lending ||
            ops.at(-2) !== orca ||
            ops.at(-3) !== orca ||
            ops.slice(1, -3).some((p) => p !== vault))
            throw Error("Invalid flash, liquidation or swap order");
        const borrow = steps[6], repay = steps.at(-2)!;
        if (borrow.data.length !== 16 || repay.data.length !== 16 ||
            borrow.data.subarray(0, 8).toString("hex") !== "67134e18f009873f" ||
            repay.data.subarray(0, 8).toString("hex") !== "d52f998954f35ee8")
            throw Error("Unrecognized final flash terms");
        const principal = borrow.data.readBigUInt64LE(8);
        if (!principal || repay.data.readBigUInt64LE(8) !== principal ||
            args.requestedPrincipal !== String(principal) ||
            !args.allowedPrincipals?.includes(String(principal)))
            throw Error("Final wire principal outside qualified scope");
        const liq = steps[7];
        if (liq.data.length !== 43 || liq.data.subarray(0, 8).toString("hex") !== "dfb3e27d302e274a" ||
            liq.data.readBigUInt64LE(8) !== principal || (args.branch && liq.accounts[9] !== args.branch.address))
            throw Error("Final liquidation does not consume the verified principal and branch");
    }
    else {
        if (steps.length !== 3 || args.tip !== 0)
            throw Error("Invalid cleanup instruction count");
        for (const [idx, mint] of [0, 2].entries()) {
            const op = steps[idx], source = keys[2 + mint];
            if (op.program === token) {
                if (op.accounts.join(",") !==
                    [source, liveMints[mint], source, args.owner].join(",") ||
                    op.data.length !== 10 ||
                    op.data[0] !== 12 ||
                    op.data[9] !== (mint === 0 ? 9 : 6) ||
                    op.data.readBigUInt64LE(1) !== 0n)
                    throw Error("Unauthorized cleanup token debit");
            }
            else if (op.program !== orca ||
                op.accounts.length !== 15 ||
                op.accounts[3] !== args.owner ||
                op.accounts[4] !==
                    [
                        "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
                        "ArisQNcbjXPJD7RgPRvysatX3xcfHPTbcTkfD8kDoZ9i",
                    ][idx] ||
                op.accounts[mint === 0 ? 7 : 9] !== source ||
                op.accounts[mint === 0 ? 9 : 7] !== keys[3] ||
                op.data.length !== 43 ||
                op.data.subarray(0, 8).toString("hex") !== "2b04ed0b1ac91e62" ||
                op.data[40] !== 1 ||
                op.data[41] !== Number(mint === 0) ||
                op.data[42] !== 0 ||
                op.data.readBigUInt64LE(8) === 0n ||
                op.data.readBigUInt64LE(16) === 0n)
                throw Error("Invalid cleanup swap destination or terms");
        }
    }
    const inspected = Object.freeze({
        tx,
        message: m,
        programs: ix.map((i) => i.program),
    });
    authorizedReviews.set(inspected, {
        owner: args.owner,
        hash: sha256(Uint8Array.from(tx.messageBytes)),
        raceScope,
    });
    return inspected;
}
const programDataAddresses = new Map<string, string>((JSON.parse(readFileSync(new URL("../config/eurc-route-identities.json", import.meta.url), "utf8")).programs as {
    address: string;
    programdata: string;
}[]).map(p => [p.address, p.programdata]));
programDataAddresses.set("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "HZcJwcJ2njPDxZtpPoKnF8v2w9QAx2rS7TdJPSRkbEhu");
programDataAddresses.set("MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms", "G92J4ZFggKZ9LbsQ2zBpajRvRto7ed7uRuJJqWsX4BhJ");
export async function verifyDeployments(rpc: LiveRpc, programs: string[], pins: Record<string, number>, minContextSlot: number) {
    const trustedImmutable = new Set([
        String(SystemProgram.programId),
        String(TOKEN_PROGRAM_ID),
        String(ASSOCIATED_TOKEN_PROGRAM_ID),
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    ]);
    const list = [...new Set(programs)];
    const batch = [...new Set([...list, ...list.flatMap(key => programDataAddresses.get(key) ?? [])])];
    const prefetch = batch.length <= 100;
    const keys = prefetch ? batch : list;
    const rows = await rpc.read("getMultipleAccounts", [
        keys,
        {
            encoding: "base64",
            commitment: "confirmed",
            minContextSlot,
            dataSlice: { offset: 0, length: 36 },
        },
    ]);
    if (!rows ||
        !Number.isSafeInteger(rows.context?.slot) || rows.context.slot < minContextSlot ||
        rows.value.length !== keys.length)
        throw Error("Missing program identities");
    const dataKeys: string[] = [], expected: number[] = [];
    for (const [i, addr] of list.entries()) {
        const p = rows.value[i];
        if (!p?.executable)
            throw Error("Invoked program is not executable");
        if (p.owner === "BPFLoaderUpgradeab1e11111111111111111111111") {
            const data = Buffer.from(p.data[0], "base64"), slot = pins[addr];
            if (data.length !== 36 ||
                data.readUInt32LE() !== 2 ||
                !Number.isSafeInteger(slot) ||
                slot <= 0)
                throw Error("Missing qualified program deployment " + addr);
            const pointer = String(new PublicKey(data.subarray(4)));
            const registered = programDataAddresses.get(addr);
            if (registered && pointer !== registered)
                throw Error("ProgramData pointer differs from qualified deployment");
            dataKeys.push(pointer);
            expected.push(slot);
        }
        else if (!trustedImmutable.has(addr) ||
            ![
                "NativeLoader1111111111111111111111111111111",
                "BPFLoader2111111111111111111111111111111111",
                "BPFLoader1111111111111111111111111111111111",
            ].includes(p.owner))
            throw Error("Unreviewed loader or program");
    }
    if (dataKeys.length) {
        const inBank = prefetch && dataKeys.every(key => keys.includes(key));
        const r = inBank ? { context: rows.context, value: dataKeys.map(key => rows.value[keys.indexOf(key)]) } : await rpc.read("getMultipleAccounts", [
            dataKeys,
            {
                encoding: "base64",
                commitment: "confirmed",
                minContextSlot: rows.context.slot,
                dataSlice: { offset: 0, length: 12 },
            },
        ]);
        if (r.context.slot < rows.context.slot ||
            r.value.length !== dataKeys.length)
            throw Error("Missing program deployment");
        for (const [i, p] of r.value.entries()) {
            const data = Buffer.from(p?.data?.[0] ?? "", "base64");
            if (!p ||
                p.owner !== "BPFLoaderUpgradeab1e11111111111111111111111" ||
                p.executable ||
                (inBank ? data.length < 12 : data.length !== 12) ||
                data.readUInt32LE() !== 3 ||
                data.readBigUInt64LE(4) !== BigInt(expected[i]))
                throw Error("Program upgrade invalidates route qualification");
        }
    }
}
export async function signReviewed(tx: kit.Transaction, owner: string, inspected: ReturnType<typeof inspectLiveWire>, credential: string, assertAuthority: () => void) {
    const grant = authorizedReviews.get(inspected);
    if (!grant ||
        grant.owner !== owner ||
        sha256(Uint8Array.from(tx.messageBytes)) !== grant.hash ||
        Object.keys(tx.signatures).join(",") !== owner ||
        tx.signatures[kit.address(owner)] !== null)
        throw Error("Final signer review mismatch");
    authorizedReviews.delete(inspected);
    return withSigningKeys(owner, credential, assertAuthority, keys => kit.signTransaction([keys], tx));
}
export async function signSenderRaceReviewed(inspected: ReturnType<typeof inspectLiveWire>, owner: string, nonce: kit.Nonce, routes: readonly SenderRoute[], credential: string, assertAuthority: () => void) {
    const grant = authorizedReviews.get(inspected), scope = grant?.raceScope;
    if (!scope || grant.owner !== owner || grant.hash !== sha256(Uint8Array.from(inspected.tx.messageBytes)) ||
        Object.keys(inspected.tx.signatures).join(",") !== owner || inspected.tx.signatures[kit.address(owner)] !== null ||
        !routes.length || new Set(routes).size !== routes.length || routes.some(r => !["jet", "helius", "jito", "astralane"].includes(r)))
        throw Error("Sender race requires a reviewed unsigned liquidation and distinct enrolled routes");
    authorizedReviews.delete(inspected);
    if (5000 + scope.priorityFeeLamports + senderTipExposure(routes) > scope.nativeCostAllowanceLamports)
        throw Error("Economic review did not budget both sender tips");
    const nonceAccount = kit.address(String(await senderNonceAddress(new PublicKey(owner))));
    const variants = buildFittedEqualTipRace(inspected.tx, nonceAccount, nonce, reviewedTip("helius"), reviewedTip("jito"), scope.maxAccounts, routes.includes("astralane")).filter(v => routes.includes(v.route));
    for (const { transaction } of variants) {
        const msg = kit.getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
        if (msg.version !== 1 || msg.numStaticAccounts > scope.maxAccounts || msg.numInstructions > scope.maxTrace ||
            kit.getTransactionEncoder().getSizeFromValue(transaction) > Math.min(scope.maxWireBytes, kit.getTransactionSizeLimit(transaction)))
            throw Error("Sender instructions exceed approved transaction resources");
    }
    return withSigningKeys(owner, credential, assertAuthority, keys => Promise.all(variants.map(async (v) => {
        const tx = await kit.signTransaction([keys], v.transaction);
        return { route: v.route, wire: Uint8Array.from(kit.getTransactionEncoder().encode(tx)) };
    })));
}
async function withSigningKeys<T>(owner: string, credential: string, assertAuthority: () => void, action: (keys: CryptoKeyPair) => Promise<T>) {
    const dir = process.env.CREDENTIALS_DIRECTORY;
    if (!dir ||
        dirname(resolve(credential)) !== resolve(dir) ||
        !credential.startsWith("/"))
        throw Error("Dedicated systemd credential required");
    assertAuthority();
    const fd = openSync(credential, constants.O_RDONLY | constants.O_NOFOLLOW);
    let raw: Buffer | undefined, keyBytes: Uint8Array | undefined;
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() ||
            stat.size > 1024 ||
            stat.size < 64 ||
            (stat.mode & 0o077) !== 0 ||
            ![0, process.getuid?.()].includes(stat.uid))
            throw Error("Unsafe signer credential");
        raw = readFileSync(fd);
        let j: unknown;
        try {
            j = JSON.parse(raw.toString());
        }
        catch {
            throw Error("Invalid signer credential format");
        }
        if (!Array.isArray(j) ||
            j.length !== 64 ||
            !j.every((x) => Number.isInteger(x) && x >= 0 && x <= 255))
            throw Error("Invalid keypair format");
        keyBytes = Uint8Array.from(j);
        j.fill(0);
        const signer = await kit.createKeyPairSignerFromBytes(keyBytes, false);
        if (signer.address !== owner)
            throw Error("Trading signer does not match enrollment");
        assertAuthority();
        return await action(signer.keyPair);
    }
    finally {
        raw?.fill(0);
        keyBytes?.fill(0);
        closeSync(fd);
    }
}
