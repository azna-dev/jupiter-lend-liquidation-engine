import { createHash } from "node:crypto";
import * as kit from "@solana/kit";
import { validatePolicy, type CompositePolicy } from "./composite-policy.ts";
import { referenceMarket, referenceDecimals } from "./market-registry.ts";
import { repaymentPath, repaymentSteps, debtFirstPath } from "./market-repayment.ts";
import { mints, twoHopDisc, whirlpoolProgram } from "./eurc-pool-wire.ts";
import type { buildMarketAtomic } from "./market-composite.ts";
import type { LiveMark } from "./live-valuation.ts";
type Trade = Extract<Awaited<ReturnType<typeof buildMarketAtomic>>, {
    status: "built";
}>;
type ReadonlyData<T> = T extends readonly (infer E)[] ? readonly ReadonlyData<E>[] : T extends object ? {
    readonly [K in keyof T]: ReadonlyData<T[K]>;
} : T;
export type PreparedOpportunityContext = {
    owner: string;
    reserve: string;
    marketId: number;
    activation: string;
    policySha256: string;
    opportunity: string;
    cycle: string;
    requestedPrincipal: string;
    sourceSlot: number;
    observedAtMs: number;
    maxCandidateAgeMs: number;
    firstSlot: number;
    lastValidBlockHeight: number;
    blockhash: string;
    portfolioSlot: number;
    addresses: readonly string[];
    accountRows: readonly unknown[];
    marks: LiveMark;
    policy: CompositePolicy;
    allowedPrincipals: readonly string[];
    programDeployments: Readonly<Record<string, number>>;
};
type RentEpoch = {
    kind: "exact";
    units: string;
} | {
    kind: "unqualified-rpc-number";
    observed: string;
} | {
    kind: "missing";
};
type Account = {
    address: string;
    exists: false;
} | {
    address: string;
    exists: true;
    owner: string;
    executable: boolean;
    lamports: string;
    rentEpoch: RentEpoch;
    dataBase64: string;
};
type Role = 0 | 1 | 2 | 3;
type Route = {
    messageBase64: string;
    messageSha256: string;
    version: 1;
    blockhash: string;
    accounts: {
        address: string;
        role: Role;
    }[];
    config: {
        mask: number;
        values: {
            kind: string;
            value: string;
        }[];
    };
    instructions: {
        program: string;
        programRole: Role;
        accounts: {
            address: string;
            role: Role;
        }[];
        dataHex: string;
    }[];
};
type Terms = {
    principal: string;
    debtUsed: string;
    collateral: string;
    flashFee: string;
    minimumSeized: string;
    collateralPerDebt: string;
    reserveUsdcFloor: string;
    maximumCollateralIn: string;
    borrowIndex: number;
    usedProposal: boolean;
    bindThreshold: boolean;
    assets: {
        collateral: {
            mint: string;
            decimals: number;
        };
        debt: {
            mint: string;
            decimals: number;
        };
        reserve: {
            mint: string;
            decimals: 6;
        };
    };
    swaps: {
        amountOut: string;
        maximumIn: string;
    }[];
    branch: null | {
        profile: string;
        marketId: number | null;
        branchId: number;
        address: string;
        rentLamports: string;
        slot: number;
    };
};
type Content = {
    schema: 1;
    kind: "owner-reference-construction";
    episode: {
        marketId: number;
        routeFamily: "reference-markets";
        action: "liquidation";
        opportunity: string;
        cycle: string;
        requestedPrincipal: string;
    };
    actor: {
        trader: string;
        reserve: string;
        portfolioSlot: number;
        accounts: Account[];
    };
    authority: {
        activation: string;
        policySha256: string;
        policy: CompositePolicy;
        allowedPrincipals: string[];
        artifactGrantsAuthority: false;
    };
    witness: {
        kind: "rpc-construction";
        reusable: false;
        implicitReads: "untracked";
        sourceSlot: number;
        markSlot: number;
        opaqueDependencies: readonly string[];
    };
    terms: Terms;
    route: Route;
    messageContext: {
        blockhash: string;
        firstSlot: number;
        lastValidBlockHeight: number;
        tipLamports: "0";
    };
    validity: {
        observedAtMs: number;
        expiresAtMs: number;
        maxCandidateAgeMs: number;
    };
    marks: LiveMark;
    runtimeContext: {
        kind: "rpc-simulation-required";
        runtimeIdentity: null;
        deploymentPins: {
            address: string;
            slot: number;
        }[];
    };
    liability: {
        status: "requires-current-simulation-and-owner-reservation";
        residualBoundsQualified: false;
    };
};
export type OwnerPreparedOpportunity = ReadonlyData<Content & {
    contentDigest: string;
}>;
const maxContentBytes = 131072, u64 = 1n << 64n, usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function demand(ok: unknown, reason: string): asserts ok { if (!ok)
    throw Error("Prepared opportunity: " + reason); }
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function decimal(value: unknown, bound = u64): string {
    demand(typeof value === "bigint" || typeof value === "string" || integer(value), "unsafe integer quantity");
    const s = String(value);
    demand(/^(0|[1-9][0-9]*)$/.test(s) && s.length <= 78 && BigInt(s) < bound, "invalid integer quantity");
    return s;
}
function address(value: string) { demand(kit.isAddress(value), "invalid account address"); return value; }
function canonical(value: unknown, omitRootDigest = false): string {
    let count = 0, bytes = 0;
    const emit = (text: string) => {
        bytes += Buffer.byteLength(text);
        demand(bytes <= maxContentBytes, "content exceeds byte bound");
        return text;
    };
    const string = (value: string) => {
        demand(value.length <= maxContentBytes, "oversized string");
        return emit(JSON.stringify(value));
    };
    const encode = (v: unknown, depth: number): string => {
        demand(++count <= 20000 && depth <= 24, "content exceeds structural bounds");
        if (v === null || typeof v === "boolean")
            return emit(JSON.stringify(v));
        if (typeof v === "string")
            return string(v);
        if (typeof v === "number") {
            demand(integer(v) && !Object.is(v, -0), "noncanonical number");
            return emit(String(v));
        }
        demand(typeof v === "object", "non-data content");
        if (Array.isArray(v)) {
            demand(Object.keys(v).length === v.length && Object.getOwnPropertySymbols(v).length === 0 &&
                Object.getPrototypeOf(v) === Array.prototype, "sparse or decorated array");
            return emit("[") + Array.from({ length: v.length }, (_, i) => {
                const d = Object.getOwnPropertyDescriptor(v, String(i));
                demand(d && "value" in d, "array accessor");
                return (i ? emit(",") : "") + encode(d.value, depth + 1);
            }).join("") + emit("]");
        }
        demand(Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null, "non-data prototype");
        demand(Object.getOwnPropertySymbols(v).length === 0, "symbol content");
        let written = 0;
        return emit("{") + Object.keys(v).sort().map((k, i) => {
            const d = Object.getOwnPropertyDescriptor(v, k)!;
            demand("value" in d, "content accessor");
            if (i)
                emit(",");
            const entry = string(k) + emit(":") + encode(d.value, depth + 1);
            if (omitRootDigest && depth === 0 && k === "contentDigest")
                return "";
            return (written++ ? "," : "") + entry;
        }).join("") + emit("}");
    };
    return encode(value, 0);
}
function freeze<T>(value: T): ReadonlyData<T> {
    if (value && typeof value === "object") {
        for (const child of Object.values(value))
            freeze(child);
        Object.freeze(value);
    }
    return value as ReadonlyData<T>;
}
function same(actual: unknown, expected: unknown, reason: string) {
    let visited = 0;
    const equal = (a: unknown, b: unknown, depth: number): boolean => {
        if (++visited > 20000 || depth > 24)
            return false;
        if (a === null || typeof a !== "object")
            return Object.is(a, b);
        if (b === null || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
            return false;
        if (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length || Object.getPrototypeOf(b) !== Array.prototype))
            return false;
        if (!Array.isArray(b) && Object.getPrototypeOf(b) !== Object.prototype && Object.getPrototypeOf(b) !== null)
            return false;
        const keys = Object.keys(a);
        if (keys.length !== Object.keys(b).length || Object.getOwnPropertySymbols(b).length)
            return false;
        return keys.every(key => {
            const left = Object.getOwnPropertyDescriptor(a, key), right = Object.getOwnPropertyDescriptor(b, key);
            return left && right && right.enumerable && "value" in left && "value" in right && equal(left.value, right.value, depth + 1);
        });
    };
    demand(equal(actual, expected, 0), reason);
}
function rentEpoch(value: unknown): RentEpoch {
    if (value === undefined)
        return { kind: "missing" };
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
        demand(Number.isFinite(value) && Number.isInteger(value) && value >= 0, "invalid RPC rent epoch");
        return { kind: "unqualified-rpc-number", observed: String(value) };
    }
    return { kind: "exact", units: decimal(value) };
}
function accountRecords(c: PreparedOpportunityContext): Account[] {
    demand(c.addresses.length === c.accountRows.length && c.addresses.length > 2 && c.addresses.length <= 64 &&
        new Set(c.addresses).size === c.addresses.length && c.addresses[0] === c.owner && c.addresses[1] === c.reserve, "incomplete actor snapshot");
    return c.addresses.map((key, i) => {
        address(key);
        const row = c.accountRows[i] as {
            owner: string;
            executable: boolean;
            lamports: unknown;
            rentEpoch?: unknown;
            data?: unknown;
        } | null;
        if (row === null)
            return { address: key, exists: false };
        demand(row && typeof row.executable === "boolean" && Array.isArray(row.data) && row.data.length === 2 &&
            row.data[1] === "base64" && typeof row.data[0] === "string", "invalid actor account record");
        const data = Buffer.from(row.data[0], "base64");
        demand(data.toString("base64") === row.data[0], "noncanonical account bytes");
        return { address: key, exists: true, owner: address(row.owner), executable: row.executable,
            lamports: decimal(row.lamports), rentEpoch: rentEpoch(row.rentEpoch),
            dataBase64: data.toString("base64") };
    });
}
function contextFields(c: PreparedOpportunityContext) {
    address(c.owner);
    address(c.reserve);
    address(c.blockhash);
    referenceMarket(c.marketId);
    demand(c.owner !== c.reserve && c.activation.length > 0 && c.opportunity.length > 0 && c.cycle.length > 0 &&
        /^[a-f0-9]{64}$/.test(c.policySha256), "invalid actor/authority scope");
    demand([c.sourceSlot, c.firstSlot, c.portfolioSlot, c.lastValidBlockHeight, c.observedAtMs, c.maxCandidateAgeMs,
        c.marks.slot, c.marks.atMs].every(integer) && c.sourceSlot > 0 && c.firstSlot >= c.sourceSlot &&
        c.portfolioSlot >= c.firstSlot && c.maxCandidateAgeMs > 0 && c.maxCandidateAgeMs <= 60000 &&
        Number.isSafeInteger(c.observedAtMs + c.maxCandidateAgeMs), "invalid time or source context");
    demand(c.allowedPrincipals.length > 0 && c.allowedPrincipals.length <= 32 &&
        new Set(c.allowedPrincipals).size === c.allowedPrincipals.length, "invalid principal choices");
    c.allowedPrincipals.forEach(p => demand(BigInt(decimal(p)) > 0n, "zero allowed principal"));
    demand(BigInt(decimal(c.requestedPrincipal)) > 0n && c.allowedPrincipals.includes(c.requestedPrincipal), "requested principal is not qualified");
    for (const prices of [c.marks.prices, c.marks.upperPrices])
        for (const value of Object.values(prices))
            demand(BigInt(decimal(value)) > 0n, "unpriced mark");
    const policy = validatePolicy(c.policy);
    return {
        schema: 1 as const, kind: "owner-reference-construction" as const,
        episode: { marketId: c.marketId, routeFamily: "reference-markets" as const, action: "liquidation" as const,
            opportunity: c.opportunity, cycle: c.cycle, requestedPrincipal: c.requestedPrincipal },
        actor: { trader: c.owner, reserve: c.reserve, portfolioSlot: c.portfolioSlot, accounts: accountRecords(c) },
        authority: { activation: c.activation, policySha256: c.policySha256, policy,
            allowedPrincipals: [...c.allowedPrincipals], artifactGrantsAuthority: false as const },
        witness: { kind: "rpc-construction" as const, reusable: false as const, implicitReads: "untracked" as const,
            sourceSlot: c.sourceSlot, markSlot: c.marks.slot, opaqueDependencies: ["rpc-getter-implicit-reads",
                "separate-portfolio-and-market-banks", "rpc-runtime-identity", "unreserved-liabilities"] },
        messageContext: { blockhash: c.blockhash, firstSlot: c.firstSlot, lastValidBlockHeight: c.lastValidBlockHeight, tipLamports: "0" as const },
        validity: { observedAtMs: c.observedAtMs, expiresAtMs: c.observedAtMs + c.maxCandidateAgeMs, maxCandidateAgeMs: c.maxCandidateAgeMs },
        marks: c.marks,
        runtimeContext: { kind: "rpc-simulation-required" as const, runtimeIdentity: null,
            deploymentPins: Object.entries(c.programDeployments).sort(([a], [b]) => a.localeCompare(b)).map(([key, slot]) => {
                demand(integer(slot), "invalid deployment slot");
                return { address: address(key), slot };
            }) },
        liability: { status: "requires-current-simulation-and-owner-reservation" as const, residualBoundsQualified: false as const },
    };
}
export function termsFor(trade: Trade, id: number): Terms {
    const market = referenceMarket(id), branch = trade.branch;
    demand(trade.debt > 0n, "zero discovered debt");
    return {
        principal: decimal(trade.principal), debtUsed: decimal(trade.debt), collateral: decimal(trade.collateral),
        flashFee: decimal(trade.fee), minimumSeized: decimal(trade.minimumSeized),
        collateralPerDebt: decimal(trade.minimumSeized * 10n ** 15n / trade.debt, 1n << 128n),
        reserveUsdcFloor: decimal(trade.surplus), maximumCollateralIn: decimal(trade.repayment.maximumCollateralIn),
        borrowIndex: trade.borrowIndex, usedProposal: trade.usedProposal, bindThreshold: trade.bindThreshold,
        assets: { collateral: { mint: market.col, decimals: referenceDecimals(market.col) },
            debt: { mint: market.debt, decimals: referenceDecimals(market.debt) }, reserve: { mint: usdc, decimals: 6 } },
        swaps: trade.repayment.swaps.map(sw => ({ amountOut: decimal(sw.quote.tokenOut), maximumIn: decimal(sw.quote.tokenMaxIn) })),
        branch: branch ? { profile: branch.profile, marketId: branch.marketId ?? null, branchId: branch.branchId, address: branch.address,
            rentLamports: decimal(branch.rentLamports), slot: branch.slot } : null,
    };
}
export function routeFor(input: Uint8Array): Route {
    const bytes = Uint8Array.from(input), decoder = kit.getCompiledTransactionMessageDecoder(), [m, end] = decoder.read(bytes, 0);
    demand(bytes.length <= 4032 && end === bytes.length && m.version === 1 && m.header.numSignerAccounts === 1 &&
        m.header.numReadonlySignerAccounts === 0 && m.numStaticAccounts === m.staticAccounts.length &&
        new Set(m.staticAccounts).size === m.staticAccounts.length, "unsupported compiled message");
    const role = (i: number): Role => {
        demand(integer(i) && i < m.staticAccounts.length, "invalid message account index");
        return (i < m.header.numSignerAccounts ? 2 + Number(i < m.header.numSignerAccounts - m.header.numReadonlySignerAccounts) :
            Number(i < m.numStaticAccounts - m.header.numReadonlyNonSignerAccounts)) as Role;
    };
    const accounts = m.staticAccounts.map((key, i) => ({ address: String(key), role: role(i) }));
    demand(m.numInstructions === m.instructionHeaders.length && m.numInstructions === m.instructionPayloads.length, "invalid message instruction count");
    return { messageBase64: Buffer.from(bytes).toString("base64"), messageSha256: hash(bytes), version: 1, blockhash: m.lifetimeToken,
        accounts, config: { mask: m.configMask, values: m.configValues.map(v => ({ kind: String(v.kind), value: String(v.value) })) },
        instructions: m.instructionHeaders.map((h, i) => ({ program: String(m.staticAccounts[h.programAccountIndex]),
            programRole: role(h.programAccountIndex),
            accounts: Array.from(m.instructionPayloads[i].instructionAccountIndices, k => ({ ...accounts[k], role: role(k) })),
            dataHex: Buffer.from(m.instructionPayloads[i].instructionData).toString("hex") })) };
}
export function planDigest(content: unknown) { return hash(Buffer.from(canonical(content))); }
export function preparedOpportunityContentBytes(value: OwnerPreparedOpportunity): Uint8Array {
    return Uint8Array.from(Buffer.from(canonical(value, true)));
}
export function prepareOwnerOpportunity(trade: Trade, context: PreparedOpportunityContext): OwnerPreparedOpportunity {
    const content: Content = { ...contextFields(context), terms: termsFor(trade, context.marketId), route: routeFor(Uint8Array.from(trade.tx.messageBytes)) };
    const encoded = canonical(content);
    return freeze({ ...JSON.parse(encoded), contentDigest: hash(Buffer.from(encoded)) }) as OwnerPreparedOpportunity;
}
export function inspectPreparedOpportunity(input: OwnerPreparedOpportunity, wire: Uint8Array, independentlyBuilt: Trade, context: PreparedOpportunityContext) {
    const encoded = canonical(input, true), content = JSON.parse(encoded) as Content;
    const descriptor = input && typeof input === "object" ? Object.getOwnPropertyDescriptor(input, "contentDigest") : undefined;
    const contentDigest = descriptor && descriptor.enumerable && "value" in descriptor ? descriptor.value : undefined;
    demand(typeof contentDigest === "string" && /^[a-f0-9]{64}$/.test(contentDigest) &&
        contentDigest === hash(Buffer.from(encoded)), "content digest mismatch");
    const { terms, route, ...scope } = content;
    same(scope, contextFields(context), "actor, policy, source, lifetime or authority changed");
    same(terms, termsFor(independentlyBuilt, context.marketId), "economic authorization differs from current owner construction");
    demand(wire.length <= context.policy.maxWireBytes, "transaction wire exceeds policy byte bound");
    const ownedWire = Uint8Array.from(wire), tx = kit.getTransactionDecoder().decode(ownedWire);
    demand(Buffer.from(kit.getTransactionEncoder().encode(tx)).equals(Buffer.from(ownedWire)), "noncanonical transaction wire");
    demand(Buffer.from(tx.messageBytes).equals(Buffer.from(independentlyBuilt.tx.messageBytes)), "wire differs from independently reconstructed route");
    same(route, routeFor(Uint8Array.from(tx.messageBytes)), "message, account, privilege or instruction changed");
    demand(route.accounts[0].address === context.owner && route.accounts[0].role === 3 &&
        route.accounts.every(a => a.address !== context.reserve) && route.blockhash === context.blockhash, "wrong actual actor or blockhash");
    const p = BigInt(terms.principal), debt = BigInt(terms.debtUsed), collateral = BigInt(terms.collateral), minimum = BigInt(terms.minimumSeized), floor = BigInt(terms.collateralPerDebt), fee = BigInt(terms.flashFee), reserve = BigInt(terms.reserveUsdcFloor), maximum = BigInt(terms.maximumCollateralIn);
    demand(context.requestedPrincipal === terms.principal && context.allowedPrincipals.includes(terms.principal) &&
        p > 0n && debt > 0n && debt <= p && collateral > 0n &&
        fee + p < u64 && reserve > 0n && minimum === collateral * BigInt(10000 - context.policy.collateralHaircutBps) / 10000n &&
        minimum > 0n && floor === minimum * 10n ** 15n / debt && floor > 0n && maximum > 0n && maximum <= minimum, "inconsistent principal, collateral protection or repayment bounds");
    const instructions = route.instructions, borrow = Buffer.from(instructions[terms.borrowIndex]?.dataHex ?? "", "hex"), liq = Buffer.from(instructions[terms.borrowIndex + 1]?.dataHex ?? "", "hex"), repay = Buffer.from(instructions.at(-2)?.dataHex ?? "", "hex"), sweep = Buffer.from(instructions.at(-1)?.dataHex ?? "", "hex");
    demand(borrow.length === 16 && repay.length === 16 && borrow.toString("hex", 0, 8) === "67134e18f009873f" &&
        repay.toString("hex", 0, 8) === "d52f998954f35ee8" && borrow.readBigUInt64LE(8) === p && repay.readBigUInt64LE(8) === p, "flash instruction differs from principal");
    demand(liq.length === 43 && liq.toString("hex", 0, 8) === "dfb3e27d302e274a" && liq.readBigUInt64LE(8) === p &&
        liq.readBigUInt64LE(16) + (liq.readBigUInt64LE(24) << 64n) === floor, "liquidation floor differs from terms");
    demand(sweep.length === 10 && sweep[0] === 12 && sweep[9] === 6 && sweep.readBigUInt64LE(1) === reserve, "reserve transfer differs from terms");
    const market = referenceMarket(context.marketId), path = repaymentPath(market.col, market.debt);
    const steps = repaymentSteps(path), cashLast = debtFirstPath(path);
    demand([1, 2].includes(steps.length) && terms.swaps.length === steps.length && instructions.length === terms.borrowIndex + 4 + steps.length, "unsupported repayment schedule");
    let needed = cashLast ? reserve : p + fee;
    for (let index = terms.swaps.length - 1; index >= 0; index--) {
        if (index === 0)
            needed += cashLast ? p + fee : reserve;
        const sw = terms.swaps[index], instruction = instructions[terms.borrowIndex + 2 + index];
        const { leg, via } = steps[index], data = Buffer.from(instruction.dataHex, "hex");
        const keys = instruction.accounts.map(a => a.address);
        demand(instruction.program === String(whirlpoolProgram), "unreviewed swap program");
        if (via) {
            demand(keys.length === 24 && keys[0] === via.pool && keys[1] === leg.pool && keys[2] === market.col &&
                keys[3] === mints[0] && keys[4] === usdc && data.length === 60 && data.subarray(0, 8).equals(twoHopDisc) &&
                data[24] === 0 && data[25] === Number(via.aToB) && data[26] === Number(leg.aToB) &&
                data.subarray(27).every(byte => byte === 0), "unreviewed two-hop repayment");
        }
        else {
            demand(keys.length === 15 && keys[4] === leg.pool && data.length === 43 &&
                data.toString("hex", 0, 8) === "2b04ed0b1ac91e62" && data[40] === 0 && data[41] === Number(leg.aToB) &&
                data[42] === 0, "unreviewed single-pool repayment");
        }
        demand(BigInt(sw.amountOut) === needed && BigInt(sw.maximumIn) > 0n && data.readBigUInt64LE(8) === needed &&
            data.readBigUInt64LE(16) === BigInt(sw.maximumIn), "swap constraints differ from terms");
        needed = BigInt(sw.maximumIn);
    }
    demand(needed === maximum, "repayment maximum differs from quote bounds");
    return Object.freeze({ contentDigest, messageSha256: route.messageSha256, reusable: false as const });
}
