import { createHash } from "node:crypto";
import { Ledger, pilot, type Limits } from "./ledger.ts";
import type { LedgerMode } from "./ledger-context.ts";
import { branchReceiptExpense, reconcile, type BranchInitialization, type Receipt } from "./receipt.ts";
const NATIVE = "So11111111111111111111111111111111111111112";
type Marks = {
    atMs: number;
    prices: Record<string, string>;
    upperPrices?: Record<string, string>;
    source?: string;
};
export type SettlementEvent = {
    mode: LedgerMode;
    experiment: string;
    session: string;
    owner: string;
    eventMs: number;
    receipt: Receipt;
    kind?: "execution" | "native_capital" | "token_capital";
    marks: Marks;
    tipLamports?: string;
    setupLamports?: string;
    branchInitialization?: BranchInitialization;
};
function canonical(value: unknown): unknown {
    if (Array.isArray(value))
        return value.map(canonical);
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, v]) => [key, canonical(v)]));
    return value;
}
function digest(x: unknown) {
    return createHash("sha256")
        .update(JSON.stringify(canonical(x)))
        .digest("hex");
}
function counted(value: string) {
    if (!/^\d+$/.test(value))
        throw Error("Expected unsigned integer units");
    return BigInt(value);
}
function marked(value: bigint, mint: string, decimals: number, marks: Marks) {
    if (value === 0n)
        return 0n;
    const lower = counted(marks.prices[mint] ?? "");
    const upper = marks.upperPrices
        ? counted(marks.upperPrices[mint] ?? "")
        : lower;
    if (upper < lower || lower === 0n)
        throw Error("Invalid transaction mark bounds");
    const price = value < 0n ? upper : lower;
    if (price === 0n ||
        !Number.isInteger(decimals) ||
        decimals < 0 ||
        decimals > 255)
        throw Error("Missing or invalid asset mark");
    const divisor = 10n ** BigInt(decimals), product = price * value;
    return product < 0n
        ? -((-product + divisor - 1n) / divisor)
        : product / divisor;
}
const maxMarkAgeMs = 60000;
function fresh(atMs: number, now: number) {
    return (Number.isSafeInteger(atMs) &&
        atMs >= 0 &&
        atMs <= now &&
        now - atMs <= maxMarkAgeMs);
}
function nativeCapital(event: SettlementEvent, reserve: string | null) {
    const r = event.receipt, tx = r.transaction.message;
    const ix = tx.instructions?.[0], info = ix?.parsed?.info;
    if (tx.instructions?.length !== 1 ||
        ix?.programId !== "11111111111111111111111111111111" ||
        ix.parsed?.type !== "transfer" ||
        !info ||
        typeof info.source !== "string" ||
        typeof info.destination !== "string" ||
        !Number.isSafeInteger(info.lamports) ||
        Number(info.lamports) <= 0)
        throw Error("Unsupported capital flow instruction");
    const owned = (s: string) => s === event.owner || s === reserve;
    if (!owned(info.source) && !owned(info.destination))
        throw Error("Unrelated capital receipt");
    if (info.source === reserve ||
        tx.accountKeys[0]?.pubkey !== info.source ||
        r.meta.preTokenBalances.length ||
        r.meta.postTokenBalances.length)
        throw Error("Invalid capital source or balances");
    const amount = BigInt(Number(info.lamports));
    return r.meta.err === null
        ? (owned(info.destination) ? amount : 0n) -
            (owned(info.source) ? amount : 0n)
        : 0n;
}
function tokenCapital(event: SettlementEvent, reserve: string | null) {
    const { meta, transaction } = event.receipt;
    const { accountKeys, instructions } = transaction.message;
    const ix = instructions?.[0], info = ix?.parsed?.info;
    if (instructions?.length !== 1 ||
        ix?.programId !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" ||
        ix.parsed?.type !== "transferChecked" ||
        !info ||
        !info.tokenAmount ||
        typeof info.tokenAmount !== "object" ||
        !("amount" in info.tokenAmount) ||
        typeof info.tokenAmount.amount !== "string" ||
        !("decimals" in info.tokenAmount))
        throw Error("Expected a decoded SPL TransferChecked capital flow");
    const decimals = Number(info.tokenAmount.decimals);
    const amount = counted(info.tokenAmount.amount);
    if (!amount ||
        typeof info.mint !== "string" ||
        info.source === info.destination ||
        !Number.isSafeInteger(decimals) ||
        decimals < 0 ||
        decimals > 255)
        throw Error("Invalid token capital transfer");
    const moved = meta.err === null ? amount : 0n;
    const endpoints = [info.source, info.destination].map((address, i) => {
        const index = accountKeys.findIndex((k) => k.pubkey === address);
        const before = meta.preTokenBalances.find((t) => t.accountIndex === index);
        const after = meta.postTokenBalances.find((t) => t.accountIndex === index);
        if (!before?.owner ||
            !after ||
            before.owner !== after.owner ||
            before.mint !== info.mint ||
            after.mint !== info.mint ||
            before.uiTokenAmount.decimals !== decimals ||
            after.uiTokenAmount.decimals !== decimals ||
            counted(after.uiTokenAmount.amount) -
                counted(before.uiTokenAmount.amount) !==
                (i === 0 ? -moved : moved))
            throw Error("SPL capital flow does not match receipt balances");
        return before.owner;
    });
    const owned = (s: string) => s === event.owner || s === reserve;
    if ((!owned(endpoints[0]) && !owned(endpoints[1])) ||
        endpoints[0] === reserve ||
        accountKeys[0]?.pubkey !== endpoints[0] ||
        info.authority !== endpoints[0])
        throw Error("Unrelated or unsupported SPL capital source");
    return {
        mint: info.mint === NATIVE ? "SOL" : info.mint,
        decimals,
        units: (owned(endpoints[1]) ? moved : 0n) - (owned(endpoints[0]) ? moved : 0n),
    };
}
export function ingestReceipt(db: Ledger, event: SettlementEvent, limits = pilot): {
    status: "settled" | "duplicate" | "blocked";
    reason?: string;
} {
    const ctx = db.context, receipt = event.receipt;
    if ((event.kind !== undefined &&
        !["execution", "native_capital", "token_capital"].includes(event.kind)) ||
        ctx.mode !== event.mode ||
        ctx.experiment !== event.experiment ||
        ctx.owner !== event.owner ||
        ((event.kind === undefined || event.kind === "execution") &&
            receipt.transaction.message.accountKeys[0]?.pubkey !== event.owner))
        throw Error("Foreign receipt or fee payer");
    const id = receipt.transaction.signatures[0];
    if (!id ||
        !event.session ||
        !Number.isSafeInteger(receipt.slot) ||
        receipt.slot < 0 ||
        !Number.isSafeInteger(event.eventMs) ||
        event.eventMs < 0 ||
        event.eventMs > Date.now())
        throw Error("Incomplete settlement identity/time");
    if ((receipt.blockTime != null ||
        ctx.mode === "live" ||
        ctx.mode === "reference_wallet") &&
        (receipt.blockTime == null || receipt.blockTime * 1000 !== event.eventMs))
        throw Error("Block time mismatch");
    const isCapital = event.kind === "native_capital" || event.kind === "token_capital";
    const capital = event.kind === "token_capital"
        ? tokenCapital(event, ctx.reserve)
        : {
            mint: "SOL",
            decimals: 9,
            units: event.kind === "native_capital"
                ? nativeCapital(event, ctx.reserve)
                : 0n,
        };
    const nativeCapitalUnits = capital.mint === "SOL" ? capital.units : 0n;
    const externalDeposit = isCapital &&
        receipt.transaction.message.accountKeys[0]?.pubkey !== event.owner;
    const fingerprint = digest(event);
    return db.atomic(() => {
        const block = (reason: string) => {
            db.halt(reason, event.session, limits);
            return { status: "blocked" as const, reason };
        };
        const prev = db.db
            .prepare("select digest from receipts where id=?")
            .get(id);
        if (prev)
            return prev.digest === fingerprint
                ? { status: "duplicate" }
                : block("Conflicting receipt for signature " + id);
        const reservation = db.db
            .prepare("select session from pending where id=?")
            .get(id);
        if (ctx.mode !== "reference_wallet" &&
            !externalDeposit &&
            (!reservation || reservation.session !== event.session))
            return block("Receipt has no matching signed reservation");
        if (!fresh(event.marks.atMs, event.eventMs))
            return block("Stale transaction-time marks");
        const tip = counted(event.tipLamports ?? "0"), setup = counted(event.setupLamports ?? "0");
        if (receipt.meta.err !== null && (tip !== 0n || setup !== 0n))
            return block("Failed transaction contains committed setup or tip");
        if (isCapital && (tip || setup))
            return block("Unexpected capital-flow cost");
        let branchExpense = 0n;
        if (event.branchInitialization) {
            if (isCapital || setup || event.branchInitialization.address === ctx.reserve)
                return block("Unexpected branch expense for settlement");
            try {
                branchExpense = branchReceiptExpense(receipt, event.branchInitialization, tip);
            }
            catch (error) {
                return block(error instanceof Error ? error.message : "Invalid branch receipt");
            }
        }
        const scopes = [reconcile(receipt, ctx.owner, externalDeposit)];
        if (ctx.reserve)
            scopes.push(reconcile(receipt, ctx.reserve, true));
        let native = 0n, backing = 0n;
        const tokens = new Map<string, {
            units: bigint;
            decimals: number;
        }>();
        for (const owner of scopes) {
            native += BigInt(owner.walletDeltaLamportsAfterFee);
            backing += BigInt(owner.tokenAccountBackingDeltaLamports);
            for (const [mint, balance] of Object.entries(owner.tokenDeltas)) {
                const prior = tokens.get(mint) ?? {
                    units: 0n,
                    decimals: balance.decimals,
                };
                if (balance.decimals !== prior.decimals)
                    return block("Inconsistent decimals between owners");
                prior.units += BigInt(balance.units);
                tokens.set(mint, prior);
            }
        }
        if (tokens.has(NATIVE) && tokens.get(NATIVE)!.decimals !== 9)
            return block("Invalid WSOL decimals");
        native += tokens.get(NATIVE)?.units ?? 0n;
        tokens.delete(NATIVE);
        const fee = counted(scopes[0].ownerFeeLamports);
        if (isCapital) {
            if (native !== nativeCapitalUnits - fee ||
                backing !== 0n ||
                [...tokens.entries()].some(([mint, t]) => t.units !== (mint === capital.mint ? capital.units : 0n)))
                return block("Capital-flow balance mismatch");
            tokens.delete(capital.mint);
        }
        let net: bigint, cost: bigint, capitalValue: bigint;
        try {
            net = marked(native + backing - nativeCapitalUnits, "SOL", 9, event.marks);
            for (const [mint, token] of tokens)
                net += marked(token.units, mint, token.decimals, event.marks);
            capitalValue = marked(capital.units, capital.mint, capital.decimals, event.marks);
            cost = -marked(-(fee + tip + setup + branchExpense), "SOL", 9, event.marks);
        }
        catch {
            return block("Missing or invalid transaction-time asset mark");
        }
        const details = {
            kind: event.kind ?? "execution",
            capitalLamports: String(nativeCapitalUnits),
            ...(isCapital && {
                capitalFlow: {
                    mint: capital.mint,
                    decimals: capital.decimals,
                    units: String(capital.units),
                },
            }),
            mode: ctx.mode,
            experiment: ctx.experiment,
            session: event.session,
            slot: receipt.slot,
            succeeded: receipt.meta.err === null,
            eventMs: event.eventMs,
            scopes,
            marks: event.marks,
            feeLamports: String(fee),
            committedTipLamports: String(tip),
            nonrecoverableSetupLamports: String(setup),
            ...(event.branchInitialization && {
                branchInitialization: event.branchInitialization,
                programOwnedBranchExpenseLamports: String(branchExpense),
            }),
            netMicroUsd: String(net),
            grossCostMicroUsd: String(cost),
        };
        db.db
            .prepare("insert into receipts values(?,?,?,?,?)")
            .run(id, event.eventMs, Date.now(), fingerprint, JSON.stringify(details));
        if (ctx.mode !== "reference_wallet") {
            if (capital.units)
                db.record({
                    id: id + "/capital",
                    session: event.session,
                    kind: "capital",
                    amount: capitalValue,
                    cost: 0n,
                    mint: capital.mint,
                    units: capital.units,
                    eventMs: event.eventMs,
                }, limits);
            if (!externalDeposit)
                db.record({
                    id,
                    session: event.session,
                    kind: "execution",
                    amount: net + cost,
                    cost,
                    mint: "SOL",
                    units: native - nativeCapitalUnits,
                    eventMs: event.eventMs,
                }, limits);
            if (backing)
                db.record({
                    id: id + "/rent",
                    session: event.session,
                    kind: "rent",
                    amount: marked(backing, "SOL", 9, event.marks),
                    cost: 0n,
                    mint: "SOL",
                    units: backing,
                    eventMs: event.eventMs,
                }, limits);
        }
        return { status: "settled" };
    });
}
export type EquitySnapshot = {
    asOfMs: number;
    scope: string;
    payerLamports: string;
    holdings: {
        mint: string;
        decimals: number;
        units: string;
    }[];
    operatorReportedMicroUsd: string;
    marks: Marks;
    minimumFreeLamports: string;
    minimumEquityMicroUsd: string;
};
export function evaluateEquity(db: Ledger, e: EquitySnapshot, now = Date.now(), reserveLamports = 0n) {
    return db.atomic(() => {
        if (!e.scope || !fresh(e.asOfMs, now) || !fresh(e.marks.atMs, now)) {
            db.halt("Stale or missing current equity/float snapshot");
            return { ok: false, reason: "stale marks or balances" };
        }
        if (db.context.mode === "reference_wallet")
            throw Error("Reference research has no risk equity scope");
        if (!e.marks.prices.SOL ||
            !/^\d+$/.test(e.marks.prices.SOL) ||
            BigInt(e.marks.prices.SOL) === 0n) {
            db.halt("Missing current native mark");
            return { ok: false, reason: "missing native mark" };
        }
        const existing = db.db
            .prepare("select * from equity_marks where scope=? and at=?")
            .get(e.scope, e.asOfMs);
        const fingerprint = digest(e);
        if (existing && existing.digest !== fingerprint) {
            db.halt("Conflicting equity snapshot");
            return { ok: false, reason: "conflicting snapshot" };
        }
        const prev = db.db
            .prepare("select at,details from equity_marks where scope=? and at<? order by at desc limit 1")
            .get(e.scope, e.asOfMs);
        if (db.db
            .prepare("select 1 from equity_marks where scope=? and at>? limit 1")
            .get(e.scope, e.asOfMs)) {
            db.halt("Out-of-order current equity snapshot");
            return { ok: false, reason: "out-of-order snapshot" };
        }
        const pending = db.db.prepare("select cost,downside from pending").get();
        const price = counted(e.marks.prices.SOL ?? "");
        if (!price || reserveLamports < 0n)
            throw Error("Invalid native mark or float reserve");
        const heldMicro = BigInt(String(pending?.cost ?? 0));
        const minFloat = counted(e.minimumFreeLamports);
        const float = counted(e.payerLamports) -
            reserveLamports -
            (heldMicro * 1000000000n + price - 1n) / price;
        const seen = new Set<string>();
        let observed = 0n;
        if (e.holdings.length === 0 ||
            !e.holdings.some((h) => h.mint === "SOL" &&
                h.decimals === 9 &&
                counted(h.units) >= counted(e.payerLamports))) {
            db.halt("Incomplete native equity coverage");
            return { ok: false, reason: "incomplete native equity scope" };
        }
        for (const h of e.holdings) {
            if (seen.has(h.mint))
                throw Error("Duplicate equity asset");
            seen.add(h.mint);
            try {
                observed += marked(counted(h.units), h.mint, h.decimals, e.marks);
            }
            catch {
                db.halt("Missing current holdings mark");
                return { ok: false, reason: "missing holdings mark" };
            }
        }
        const details = JSON.stringify({ holdings: e.holdings, marks: e.marks });
        let revaluation: bigint | null = null;
        if (prev) {
            const prior = JSON.parse(String(prev.details)) as Pick<EquitySnapshot, "holdings" | "marks">;
            const flow = db.db
                .prepare("select 1 from entries where kind in ('execution','capital','rent','infrastructure') and at>? and at<=? limit 1")
                .get(prev.at, e.asOfMs);
            if (!flow &&
                e.holdings.length === prior.holdings.length &&
                e.holdings.every((h) => prior.holdings.some((p) => p.mint === h.mint &&
                    p.units === h.units &&
                    p.decimals === h.decimals))) {
                const old = prior.holdings.reduce((sum, h) => sum + marked(counted(h.units), h.mint, h.decimals, prior.marks), 0n);
                revaluation = observed - old;
            }
        }
        if (!existing) {
            db.db
                .prepare("insert into equity_marks values(?,?,?,?)")
                .run(e.scope, e.asOfMs, fingerprint, details);
            if (revaluation !== null && revaluation !== 0n)
                db.record({
                    id: "equity/" + fingerprint,
                    session: db.context.session,
                    kind: "inventory",
                    amount: revaluation,
                    cost: 0n,
                    mint: "portfolio",
                    units: 0n,
                    eventMs: e.asOfMs,
                });
        }
        const reported = counted(e.operatorReportedMicroUsd);
        const available = observed + reported - BigInt(String(pending?.downside ?? 0));
        const reason = float < minFloat
            ? "Insufficient uncommitted native float"
            : available < counted(e.minimumEquityMicroUsd)
                ? "Approved capital floor breached"
                : null;
        if (reason)
            db.halt(reason);
        return {
            ok: !reason,
            reason,
            scope: e.scope,
            inventoryRevaluationMicroUsd: revaluation === null ? null : String(revaluation),
            observedMicroUsd: String(observed),
            operatorReportedMicroUsd: String(reported),
            uncommittedLamports: String(float),
            conservativeEquityMicroUsd: String(available),
        };
    });
}
