import * as kit from "@solana/kit";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, } from "@solana/spl-token";
import { associatedTokenAddress as getAssociatedTokenAddressSync } from "./derived-address.ts";
import { marketTokenProgram, usdgMint } from "./market-token.ts";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { Ledger } from "./ledger.ts";
import { LifecycleCore, sha256, type LifecycleTransport, type Candidate, type Review, } from "./lifecycle.ts";
import { LiveRpc, lookupLive, mainnetGenesis } from "./live-delivery.ts";
import { verifyDeployments, signSetupReviewed } from "./live-signer.ts";
import { assertHostAuthority } from "./host-fence.ts";
import { capitalPreflight, policy as pilotPolicy } from "./pilot-preflight.ts";
import { getMarks, liveMints, readPortfolio, isPublishedFixtureIdentity, ownedAddresses, equitySnapshot, uint, type LiveMark, } from "./live-valuation.ts";
import type { Receipt } from "./receipt.ts";
import type { SettlementEvent } from "./settlement.ts";
import { scopeMints, referenceDecimals, type MarketScope } from "./market-registry.ts";
type Context = {
    owner: string;
    reserve: string;
    scope?: MarketScope;
};
type Lifetime = {
    blockhash: string;
    lastValidBlockHeight: number;
};
export type SetupPilotOptions = {
    maxRentLamports?: string;
    scope?: MarketScope;
    apply?: boolean;
    credential?: string;
    activationId?: string;
    policySha256?: string;
    assertAuthority?: () => void;
    minimumEquityMicroUsd?: string;
};
import { buildSetupTransaction, inspectSetupWire, setupInnerProgram, setupRoles as roles, setupComputeLimit as computeLimit, setupLoadLimit as loadLimit, } from "./pilot-account-wire.ts";
const publicKey = (s: string) => new PublicKey(s);
const identities = (ledger: Ledger, scope?: MarketScope): Context => {
    const { owner, reserve } = ledger.context;
    if (ledger.context.mode !== "live" ||
        isPublishedFixtureIdentity(owner) ||
        isPublishedFixtureIdentity(reserve ?? "") ||
        !reserve ||
        reserve === owner ||
        ![owner, reserve].every((k) => PublicKey.isOnCurve(publicKey(k).toBytes())))
        throw Error("Distinct enrolled live wallet identities required");
    return { owner, reserve, ...(scope && { scope }) };
};
export function reconcileSetupReceipt(ctx: Context, receipt: Receipt, expectedRent: number, maxFee: number, usdgRent?: number) {
    if (!uint(receipt.meta.fee) ||
        receipt.meta.fee > maxFee ||
        !uint(expectedRent) ||
        !expectedRent)
        throw Error("Unexpected setup fee or rent");
    const keys = receipt.transaction.message.accountKeys.map((k) => k.pubkey);
    if (keys[0] !== ctx.owner ||
        ![receipt.meta.preBalances, receipt.meta.postBalances].every((x) => x.length === keys.length && x.every(uint)))
        throw Error("Incomplete setup balances");
    const successful = receipt.meta.err === null;
    let rent = 0n;
    const changes = roles(ctx).map((r, i) => {
        const address = String(getAssociatedTokenAddressSync(publicKey(r.mint), publicKey(r.owner))), idx = keys.indexOf(address);
        if (idx < 0)
            throw Error("Missing setup ATA in receipt");
        const nativeBefore = BigInt(receipt.meta.preBalances[idx]), nativeAfter = BigInt(receipt.meta.postBalances[idx]);
        const token = (rows: Receipt["meta"]["preTokenBalances"]) => {
            const matches = rows.filter((t) => t.accountIndex === idx);
            if (matches.length > 1)
                throw Error("Duplicate setup token snapshot");
            const t = matches[0];
            if (t &&
                (t.mint !== r.mint ||
                    t.owner !== r.owner ||
                    t.uiTokenAmount.decimals !== referenceDecimals(r.mint) ||
                    !/^\d+$/.test(t.uiTokenAmount.amount)))
                throw Error("Unexpected setup token state");
            return t;
        };
        const before = token(receipt.meta.preTokenBalances), after = token(receipt.meta.postTokenBalances);
        if ((nativeBefore > 0n && !before) ||
            (successful && !after) ||
            (!successful && Boolean(before) !== Boolean(after)) ||
            (before?.uiTokenAmount.amount ?? "0") !==
                (after?.uiTokenAmount.amount ?? "0"))
            throw Error("Setup token movement or incomplete metadata");
        const change = nativeAfter - nativeBefore;
        if (change !== (successful && !before ? rentForMint(r.mint, expectedRent, usdgRent) : 0n))
            throw Error("Unexpected rent delta");
        rent += change;
        return {
            address,
            owner: r.owner,
            mint: r.mint,
            created: successful && !before,
            lockedLamports: String(change),
            existedBefore: !!before,
        };
    });
    const payerDebit = BigInt(receipt.meta.preBalances[0]) - BigInt(receipt.meta.postBalances[0]);
    if (payerDebit !== rent + BigInt(receipt.meta.fee))
        throw Error("Unexplained native debit");
    const mutable = new Set(changes.map((a) => a.address));
    if (keys.some((k, i) => i > 0 &&
        !mutable.has(k) &&
        receipt.meta.preBalances[i] !== receipt.meta.postBalances[i]))
        throw Error("Unexpected setup account movement");
    return {
        successful,
        feeLamports: receipt.meta.fee,
        recoverableRentLamports: String(rent),
        payerDebitLamports: String(payerDebit),
        accounts: changes,
    };
}
type Intent = {
    maxRentLamports?: string;
    context: Context;
    activation: string;
    policyHash: string;
    firstSlot: number;
    bh: Lifetime;
    rent: number;
    usdgRent?: number;
    marks: LiveMark;
    minimumEquity: string;
    fingerprint: string;
};
export function checkSetupRent(rent: bigint, cap: string | undefined) {
    if (cap !== undefined && (!/^(0|[1-9]\d{0,18})$/.test(cap) || rent > BigInt(cap)))
        throw Error("Account setup exceeds operator rent cap or the cap is invalid");
}
function rentForMint(mint: string, classic: number, usdg: number | undefined) {
    const amount = mint === usdgMint ? usdg : classic;
    if (amount === undefined || !uint(amount) || amount === 0)
        throw Error("Missing authorized setup rent for mint");
    return BigInt(amount);
}
const hash = (x: unknown) => sha256(Buffer.from(JSON.stringify(x)));
function schema(ledger: Ledger) {
    ledger.db.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pilot_account_setup(hash TEXT PRIMARY KEY,body TEXT NOT NULL,receipt TEXT); CREATE TABLE IF NOT EXISTS pilot_account_marks(hash TEXT NOT NULL,at_ms INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(hash,at_ms));");
}
function inFlight(ledger: Ledger) {
    if (!ledger.db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='lifecycle'")
        .get())
        return undefined;
    return ledger.db
        .prepare("SELECT l.signature,l.attempts,l.message_hash,s.body FROM lifecycle l JOIN pilot_account_setup s ON s.hash=l.message_hash WHERE l.terminal=0")
        .get();
}
function setupTransport(ledger: Ledger, rpc: LiveRpc, guard: () => void, scope?: MarketScope, invocationRentCap?: string): LifecycleTransport {
    const get = (h: string): Intent => {
        const row = ledger.db
            .prepare("SELECT body FROM pilot_account_setup WHERE hash=?")
            .get(h);
        if (!row)
            throw Error("Setup intent unavailable");
        return JSON.parse(String(row.body));
    };
    const row = (signature: string) => ledger.db
        .prepare("SELECT * FROM lifecycle WHERE signature=?")
        .get(signature)!;
    return {
        kind: "mainnet-rpc",
        bankId: mainnetGenesis,
        async review(wire): Promise<Review> {
            guard();
            const tx = kit.getTransactionDecoder().decode(wire), messageHash = sha256(Uint8Array.from(tx.messageBytes)), i = get(messageHash), ctx = identities(ledger, scope);
            const reviewed = inspectSetupWire(ctx, i.bh, wire);
            const capital = await capitalPreflight(ctx.owner, ctx.reserve, (m, p) => rpc.read(m, p), undefined, ctx.scope);
            if (capital.shortfallLamports ||
                !capital.tradeInventoryEmpty ||
                !capital.missingAtasIncludingReserve ||
                capital.rentPerAta !== i.rent ||
                capital.usdgRentPerAta !== i.usdgRent ||
                i.context.owner !== ctx.owner ||
                i.context.reserve !== ctx.reserve || i.context.scope !== ctx.scope)
                throw Error("Setup preflight changed or funding insufficient");
            const tokens = scopeMints(ctx.scope);
            const addresses = ownedAddresses(ctx.owner, ctx.reserve, tokens);
            const current = await rpc.read("getMultipleAccounts", [
                addresses,
                {
                    minContextSlot: i.firstSlot,
                    encoding: "base64",
                    commitment: "confirmed",
                },
            ]);
            if (!uint(current.context?.slot) ||
                current.context.slot < i.firstSlot ||
                current.context.slot - i.firstSlot > 48)
                throw Error("Stale native and token balance snapshot");
            const before = readPortfolio(current.value, ctx.owner, ctx.reserve, true, tokens);
            if (Object.values(before.inventory).some(n => n !== 0n) ||
                before.payer < BigInt(capital.minimumFreeLamports))
                throw Error("Strategy inventory or native funding changed");
            const opts = {
                commitment: "confirmed",
                minContextSlot: current.context.slot,
            };
            const [sim, fee, height, valid, marks] = await Promise.all([
                rpc.read("simulateTransaction", [
                    Buffer.from(wire).toString("base64"),
                    {
                        ...opts,
                        encoding: "base64",
                        sigVerify: !!reviewed.tx.signatures[kit.address(ctx.owner)],
                        replaceRecentBlockhash: false,
                        innerInstructions: true,
                        accounts: { addresses, encoding: "base64" },
                    },
                ]),
                rpc.read("getFeeForMessage", [
                    Buffer.from(tx.messageBytes).toString("base64"),
                    opts,
                ]),
                rpc.read("getBlockHeight", [opts]),
                rpc.read("isBlockhashValid", [i.bh.blockhash, opts]),
                getMarks(rpc, current.context.slot, liveMints.slice(0, 2)),
            ]);
            const v = sim.value;
            if (!uint(sim.context?.slot) ||
                sim.context.slot < current.context.slot ||
                !valid.value ||
                !uint(height) ||
                height > i.bh.lastValidBlockHeight ||
                v.err !== null ||
                !uint(v.unitsConsumed) ||
                !v.unitsConsumed ||
                v.unitsConsumed > computeLimit(ctx.scope) ||
                !uint(v.loadedAccountsDataSize) ||
                !v.loadedAccountsDataSize ||
                v.loadedAccountsDataSize > loadLimit ||
                fee.value !== pilotPolicy.baseFeeLamports ||
                !Array.isArray(v.innerInstructions))
                throw Error("Setup simulation, fee or lifetime check failed");
            const m = kit
                .getCompiledTransactionMessageDecoder()
                .decode(tx.messageBytes), programs = new Set([String(ASSOCIATED_TOKEN_PROGRAM_ID)]);
            for (const group of v.innerInstructions)
                for (const nested of group.instructions)
                    programs.add(setupInnerProgram(nested, m.staticAccounts));
            if ([...programs].some((p) => ![
                String(ASSOCIATED_TOKEN_PROGRAM_ID),
                ...tokens.map(m => String(marketTokenProgram(m))),
                String(SystemProgram.programId),
            ].includes(p)))
                throw Error("Unreviewed setup CPI");
            const pins = JSON.parse(readFileSync("config/eurc-route-identities.json", "utf8")).programs as {
                address: string;
                deploymentSlot: string;
            }[];
            await verifyDeployments(rpc, [...programs], Object.fromEntries(pins.map((p) => [p.address, Number(p.deploymentSlot)])), sim.context.slot);
            const expectedRents = roles(ctx).map(r => rentForMint(r.mint, i.rent, i.usdgRent));
            const after = readPortfolio(v.accounts, ctx.owner, ctx.reserve, false, tokens), newRent = before.tradeAccountLamports.reduce((n, k, index) => n + (k === 0n ? expectedRents[index] : 0n), 0n);
            checkSetupRent(newRent, i.maxRentLamports);
            checkSetupRent(newRent, invocationRentCap);
            if (tokens.some(m => after.inventory[m] !== before.inventory[m]) ||
                after.reserveUsdc !== before.reserveUsdc ||
                after.reserveNative !== before.reserveNative ||
                before.payer - after.payer !== newRent + BigInt(fee.value) ||
                after.native !== before.native - BigInt(fee.value) ||
                after.tradeAccountLamports.some((v, j) => v !== (before.tradeAccountLamports[j] || expectedRents[j])))
                throw Error("Setup simulated post-state disagrees with expected rent and fees");
            if (BigInt(marks.upperPrices.SOL) >
                (BigInt(i.marks.upperPrices.SOL) * 105n) / 100n)
                throw Error("Native valuation exceeds setup fee reservation");
            ledger.db
                .prepare("INSERT OR IGNORE INTO pilot_account_marks VALUES(?,?,?)")
                .run(messageHash, marks.atMs, JSON.stringify(marks));
            const remainingFloat = capital.minimumNativeAccountRent +
                capital.feeAllowanceLamports -
                (pilotPolicy.baseFeeLamports + pilotPolicy.maxPriorityFeeLamports);
            return {
                accepted: true,
                blockhash: i.bh.blockhash,
                blockhashStartSlot: i.firstSlot,
                lastValidBlockHeight: i.bh.lastValidBlockHeight,
                blockHeight: height,
                slot: sim.context.slot,
                policySha256: i.policyHash,
                messageSha256: reviewed.hash,
                dependencySha256: i.fingerprint,
                equity: equitySnapshot(before, marks, String(BigInt(remainingFloat) + newRent), i.minimumEquity),
            };
        },
        async lookup(signature, blockhash) {
            const l = row(signature), i = get(String(l.message_hash));
            const latest = ledger.db
                .prepare("SELECT max(at_ms) t FROM pilot_account_marks WHERE hash=?")
                .get(String(l.message_hash));
            if (Date.now() - Number(latest?.t ?? 0) > 20000 &&
                Date.now() - i.marks.atMs < 160000) {
                try {
                    const slot = await rpc.read("getSlot", [{ commitment: "confirmed" }]), m = await getMarks(rpc, slot, liveMints.slice(0, 2));
                    ledger.db
                        .prepare("INSERT OR IGNORE INTO pilot_account_marks VALUES(?,?,?)")
                        .run(String(l.message_hash), m.atMs, JSON.stringify(m));
                }
                catch {
                }
            }
            return lookupLive(rpc, signature, blockhash, i.firstSlot, i.bh.lastValidBlockHeight, (receipt) => {
                if (!uint(receipt.blockTime))
                    throw Error("Missing setup receipt time");
                try {
                    const confirmed = reconcileSetupReceipt(i.context, receipt, i.rent, pilotPolicy.baseFeeLamports, i.usdgRent);
                    checkSetupRent(BigInt(confirmed.recoverableRentLamports), i.maxRentLamports);
                }
                catch (e) {
                    ledger.halt("Finalized account setup disagrees with authorized fee or account movements", String(l.session));
                    throw e;
                }
                const eventMs = receipt.blockTime * 1000;
                const stored = ledger.db
                    .prepare("SELECT body FROM pilot_account_marks WHERE hash=? AND at_ms BETWEEN ? AND ? ORDER BY at_ms DESC LIMIT 1")
                    .get(String(l.message_hash), eventMs - 60000, eventMs);
                if (!stored) {
                    ledger.halt("Finalized setup lacks a transaction-time valuation", String(l.session));
                    throw Error("Missing archived transaction-time setup mark");
                }
                return {
                    owner: i.context.owner,
                    mode: "live",
                    experiment: ledger.context.experiment,
                    session: String(l.session),
                    receipt,
                    eventMs,
                    marks: JSON.parse(String(stored.body)),
                };
            });
        },
        async submitSameBytes(wire) {
            const tx = kit.getTransactionDecoder().decode(wire), i = get(sha256(Uint8Array.from(tx.messageBytes)));
            inspectSetupWire(i.context, i.bh, wire);
            const id = kit.getSignatureFromTransaction(tx);
            return rpc.deliver(wire, i.firstSlot, () => {
                guard();
                const journal = row(id);
                const pending = ledger.db.prepare("SELECT id FROM pending").get();
                if (ledger.active() ||
                    pending?.id !== id ||
                    journal?.terminal ||
                    journal?.phase !== "dispatching" ||
                    journal?.attempts !== 1)
                    throw Error("Setup dispatch authority lost");
            }, "rpc");
        },
    };
}
class SetupLifecycle extends LifecycleCore {
    constructor(privateLedger: Ledger, transport: LifecycleTransport, authority: () => void) {
        super(privateLedger, transport);
        this.db = privateLedger;
        this.authority = authority;
    }
    private readonly db: Ledger;
    private readonly authority: () => void;
    protected override beforeRisk() {
        this.authority();
    }
    protected override terminal(id: string, _phase: string, e?: SettlementEvent) {
        if (!e)
            return;
        const r = this.db.db
            .prepare("SELECT l.message_hash,s.body FROM lifecycle l JOIN pilot_account_setup s ON s.hash=l.message_hash WHERE signature=?")
            .get(id)!;
        const i: Intent = JSON.parse(String(r.body));
        const result = reconcileSetupReceipt(i.context, e.receipt, i.rent, pilotPolicy.baseFeeLamports, i.usdgRent);
        this.db.db
            .prepare("UPDATE pilot_account_setup SET receipt=? WHERE hash=?")
            .run(JSON.stringify(result), String(r.message_hash));
    }
    start(c: Candidate, ctx: Context, bh: Lifetime, credential: string) {
        return this.reserveSigned(c, {
            address: kit.address(ctx.owner),
            sign: (tx) => {
                return signSetupReviewed(tx, ctx, bh, credential, this.authority);
            },
        });
    }
}
export async function recoverPilotAccounts(ledger: Ledger) {
    identities(ledger);
    schema(ledger);
    const p = inFlight(ledger);
    if (!p)
        return null;
    assertHostAuthority();
    const rpc = new LiveRpc(process.env.HELIUS_RPC_URL ?? "");
    await rpc.genesis();
    const noSend = () => {
        throw Error("Receipt reconciliation only");
    };
    const core = new SetupLifecycle(ledger, setupTransport(ledger, rpc, noSend), noSend);
    return {
        signature: String(p.signature),
        phase: await core.poll(String(p.signature), false),
    };
}
export async function setupPilotAccounts(ledger: Ledger, options: SetupPilotOptions = {}) {
    const ctx = identities(ledger, options.scope), rpc = new LiveRpc(process.env.HELIUS_RPC_URL ?? "");
    if (!options.apply) {
        const capital = await capitalPreflight(ctx.owner, ctx.reserve, (m, p) => rpc.read(m, p), undefined, ctx.scope);
        return {
            mode: "preview",
            capital,
            requiredTransactions: capital.missingAtasIncludingReserve ? 1 : 0,
        };
    }
    schema(ledger);
    const recovery = await recoverPilotAccounts(ledger);
    const signed = recovery && inFlight(ledger);
    if (recovery &&
        (!signed || signed.attempts !== 0 || !options.assertAuthority))
        return { mode: "recovery", ...recovery };
    if (!options.assertAuthority ||
        !options.credential ||
        !options.activationId ||
        !/^[a-f0-9]{64}$/.test(options.policySha256 ?? "") ||
        !/^[1-9]\d*$/.test(options.minimumEquityMicroUsd ?? ""))
        throw Error("Explicit host, enrollment, policy, activation and equity floor required");
    const guard = () => {
        assertHostAuthority();
        options.assertAuthority!();
    };
    guard();
    const core = new SetupLifecycle(ledger, setupTransport(ledger, rpc, guard, options.scope, options.maxRentLamports), guard);
    if (recovery && signed) {
        const intent: Intent = JSON.parse(String(signed.body));
        if (intent.context.scope !== options.scope || intent.activation !== options.activationId ||
            intent.policyHash !== options.policySha256 ||
            intent.minimumEquity !== options.minimumEquityMicroUsd)
            return { mode: "recovery", ...recovery };
        return {
            mode: "recovery",
            signature: recovery.signature,
            phase: await core.poll(recovery.signature, true),
        };
    }
    if (ledger.active() || ledger.db.prepare("SELECT 1 FROM pending").get())
        throw Error("Reconcile pending actions and pilot halt before setup");
    const capital = await capitalPreflight(ctx.owner, ctx.reserve, (m, p) => rpc.read(m, p), undefined, ctx.scope);
    if (!capital.tradeInventoryEmpty)
        throw Error("Trading inventory exists before setup");
    if (!capital.missingAtasIncludingReserve)
        return { mode: "ready", capital, feeLamports: 0, newRentLamports: 0 };
    if (capital.shortfallLamports)
        throw Error("Native funding below rent and fee allowance");
    const authorizedRent = capital.assets.reduce((sum, a) => sum + (a.exists ? 0n : rentForMint(a.mint, capital.rentPerAta, capital.usdgRentPerAta)), 0n);
    checkSetupRent(authorizedRent, options.maxRentLamports);
    const b = await rpc.read("getLatestBlockhash", [
        { commitment: "confirmed", minContextSlot: capital.slot },
    ]);
    if (!uint(b.context?.slot) ||
        !uint(b.value?.lastValidBlockHeight) ||
        !b.value?.blockhash)
        throw Error("Missing blockhash");
    const [anchor, marks] = await Promise.all([
        rpc.read("getBlock", [
            b.context.slot,
            {
                commitment: "confirmed",
                transactionDetails: "none",
                rewards: false,
                maxSupportedTransactionVersion: 1,
            },
        ]),
        getMarks(rpc, b.context.slot, liveMints.slice(0, 2)),
    ]);
    if (anchor?.blockhash !== b.value.blockhash)
        throw Error("Unbound setup blockhash");
    const bh: Lifetime = b.value, tx = buildSetupTransaction(ctx, bh);
    const fingerprint = hash({
        ...(options.maxRentLamports !== undefined && { maxRentLamports: options.maxRentLamports }),
        ctx,
        bh,
        slot: b.context.slot,
        rent: capital.rentPerAta,
        ...(capital.usdgRentPerAta !== undefined && { usdgRent: capital.usdgRentPerAta }),
        activation: options.activationId,
        policy: options.policySha256,
        marks,
        minimumEquity: options.minimumEquityMicroUsd,
    });
    const i: Intent = {
        ...(options.maxRentLamports !== undefined && { maxRentLamports: options.maxRentLamports }),
        context: ctx,
        activation: options.activationId,
        policyHash: options.policySha256!,
        firstSlot: b.context.slot,
        bh,
        rent: capital.rentPerAta,
        ...(capital.usdgRentPerAta !== undefined && { usdgRent: capital.usdgRentPerAta }),
        marks,
        minimumEquity: options.minimumEquityMicroUsd!,
        fingerprint,
    };
    const wire = Buffer.from(tx.wire, "base64"), reviewed = inspectSetupWire(ctx, bh, wire);
    ledger.db
        .prepare("INSERT OR IGNORE INTO pilot_account_setup(hash,body) VALUES(?,?)")
        .run(reviewed.hash, JSON.stringify(i));
    ledger.db
        .prepare("INSERT OR IGNORE INTO pilot_account_marks VALUES(?,?,?)")
        .run(reviewed.hash, marks.atMs, JSON.stringify(marks));
    const max = (BigInt(pilotPolicy.baseFeeLamports) *
        BigInt(marks.upperPrices.SOL) *
        105n +
        99999999999n) /
        100000000000n;
    const c: Candidate = {
        unsignedWire: wire,
        blockhash: bh.blockhash,
        blockhashStartSlot: i.firstSlot,
        lastValidBlockHeight: bh.lastValidBlockHeight,
        opportunity: "pilot-account-setup/" + options.activationId,
        quoteExpiresAtMs: Date.now() + 25000,
        policySha256: i.policyHash,
        dependencySha256: fingerprint,
        maxSpendMicroUsd: max,
        maxDownsideMicroUsd: max,
    };
    const { signature } = await core.start(c, ctx, bh, options.credential);
    let phase = await core.poll(signature, true);
    const until = Date.now() + 30000;
    while (Date.now() < until &&
        !phase.startsWith("finalized") &&
        phase !== "expired") {
        await sleep(1000);
        phase = await core.poll(signature, false);
    }
    const row = ledger.db
        .prepare("SELECT receipt FROM pilot_account_setup WHERE hash=?")
        .get(reviewed.hash);
    return {
        mode: "apply",
        signature,
        phase,
        receipt: row?.receipt ? JSON.parse(String(row.receipt)) : null,
    };
}
