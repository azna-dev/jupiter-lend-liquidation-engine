import { startExecutionSpan, executionMilestone } from "./execution-latency.ts";
import * as kit from "@solana/kit";
import { createHash } from "node:crypto";
import { Ledger } from "./ledger.ts";
import type { RaceWire, SenderRoute, SenderRaceJournal } from "./sender-race.ts";
import { evaluateEquity, ingestReceipt, type EquitySnapshot, type SettlementEvent, } from "./settlement.ts";
export class FixtureSigner {
    #keys: CryptoKeyPair;
    readonly address: kit.Address;
    private constructor(keys: CryptoKeyPair, address: kit.Address) {
        this.#keys = keys;
        this.address = address;
    }
    static async create() {
        const signer = await kit.generateKeyPairSigner(false);
        return new FixtureSigner(signer.keyPair, signer.address);
    }
    async sign(tx: kit.Transaction) {
        return kit.signTransaction([this.#keys], tx);
    }
}
export type Candidate = {
    opportunity: string;
    unsignedWire: Uint8Array;
    blockhash: string;
    lastValidBlockHeight: number;
    blockhashStartSlot: number;
    quoteExpiresAtMs: number;
    policySha256: string;
    dependencySha256: string;
    maxSpendMicroUsd: bigint;
    maxDownsideMicroUsd: bigint;
};
export type Review = {
    accepted: boolean;
    messageSha256: string;
    policySha256: string;
    dependencySha256: string;
    slot: number;
    blockhash: string;
    blockhashStartSlot: number;
    lastValidBlockHeight: number;
    blockHeight: number;
    equity: EquitySnapshot;
};
export type Lookup = {
    state: "unknown" | "processed" | "confirmed";
    signature: string;
} | {
    state: "finalized";
    signature: string;
    event: SettlementEvent;
} | {
    state: "missing";
    signature: string;
    blockhash: string;
    blockhashValid: boolean;
    finalizedHeight: number;
    finalizedSlot: number;
    completeHistory: {
        fromSlot: number;
        throughSlot: number;
    } | null;
};
export interface LifecycleTransport {
    readonly senderJournal?: SenderRaceJournal;
    readonly kind: "isolated-bank" | "scripted-local" | "mainnet-rpc";
    readonly bankId: string;
    review(wire: Uint8Array): Promise<Review>;
    lookup(signature: string, blockhash: string): Promise<Lookup>;
    submitSameBytes(wire: Uint8Array): Promise<string>;
}
export interface FixtureTransport extends LifecycleTransport {
    readonly kind: "isolated-bank" | "scripted-local";
}
interface TransactionSigner {
    readonly address: kit.Address;
    sign(tx: kit.Transaction): Promise<kit.Transaction>;
}
export interface SenderRaceSigner {
    readonly address: kit.Address;
    readonly account: string;
    readonly nonce: string;
    signVariants(tx: kit.Transaction): Promise<RaceWire[]>;
    reviewVariants(wires: RaceWire[]): Promise<Review>;
    authorize(): void;
    claim(signature: string): void;
    send(route: SenderRoute, wire: Uint8Array, signature: string): Promise<string>;
}
type Row = {
    signature: string;
    opportunity: string;
    session: string;
    wire: Uint8Array;
    message_hash: string;
    wire_hash: string;
    policy_hash: string;
    dependency_hash: string;
    blockhash: string;
    first_slot: number;
    last_height: number;
    quote_deadline: number;
    attempts: number;
    next_ms: number;
    phase: string;
    terminal: number;
    detail: string;
};
export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export class DispatchPrevented extends Error {
}
const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
const isHash = (s: string) => /^[a-f0-9]{64}$/.test(s);
function inspectWire(wire: Uint8Array, payer: string, blockhash: string) {
    if (!wire.length || wire.length > 4096)
        throw Error("Outside v1 wire-size limit");
    const tx = kit.getTransactionDecoder().decode(wire);
    const message = kit
        .getCompiledTransactionMessageDecoder()
        .decode(tx.messageBytes);
    if (message.version !== 1 ||
        message.lifetimeToken !== blockhash ||
        message.header.numSignerAccounts !== 1 ||
        message.staticAccounts[0] !== payer ||
        message.numStaticAccounts > 64 ||
        !message.numInstructions) {
        throw Error("Invalid v1 payer, blockhash, signer count or account count");
    }
    const canonical = kit.getCompiledTransactionMessageEncoder().encode(message);
    if (!Buffer.from(canonical).equals(Buffer.from(tx.messageBytes)) ||
        !Buffer.from(kit.getTransactionEncoder().encode(tx)).equals(wire))
        throw Error("Noncanonical wire");
    return tx;
}
export abstract class LifecycleCore {
    private readonly ledger: Ledger;
    private readonly transport: LifecycleTransport;
    private readonly now: () => number;
    protected constructor(ledger: Ledger, transport: LifecycleTransport, now = Date.now) {
        this.ledger = ledger;
        this.transport = transport;
        this.now = now;
        ledger.db.exec(`
      CREATE TABLE IF NOT EXISTS lifecycle_history(seq INTEGER PRIMARY KEY, signature TEXT NOT NULL, phase TEXT NOT NULL, detail TEXT NOT NULL, at_ms INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lifecycle_bank (id INTEGER PRIMARY KEY CHECK(id=1), kind TEXT NOT NULL, bank TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lifecycle (
        signature TEXT PRIMARY KEY, opportunity TEXT NOT NULL UNIQUE, session TEXT NOT NULL,
        wire BLOB NOT NULL, message_hash TEXT NOT NULL, wire_hash TEXT NOT NULL,
        policy_hash TEXT NOT NULL, dependency_hash TEXT NOT NULL, blockhash TEXT NOT NULL,
        first_slot INTEGER NOT NULL, last_height INTEGER NOT NULL, quote_deadline INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_ms INTEGER NOT NULL DEFAULT 0,
        phase TEXT NOT NULL DEFAULT 'signed', terminal INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT ''
      );
    `);
        ledger.atomic(() => {
            ledger.db
                .prepare("INSERT OR IGNORE INTO lifecycle_bank VALUES (1,?,?)")
                .run(transport.kind, transport.bankId);
            const bank = ledger.db
                .prepare("SELECT * FROM lifecycle_bank WHERE id=1")
                .get()!;
            if (bank.bank !== transport.bankId || bank.kind !== transport.kind)
                throw Error("Fixture bank identity mismatch");
        });
    }
    private row(signature: string) {
        const row = this.ledger.db
            .prepare("SELECT * FROM lifecycle WHERE signature=?")
            .get(signature);
        if (!row)
            throw Error("Unrecognized signature");
        return row as Row;
    }
    protected beforeRisk() { }
    protected unresolved(_hash: string, _session: string, _detail: string) { }
    protected terminal(_id: string, _phase: string, _event?: SettlementEvent) { }
    private audit(id: string, phase: string, detail: string) {
        this.ledger.db
            .prepare("INSERT INTO lifecycle_history(signature,phase,detail,at_ms) VALUES(?,?,?,?)")
            .run(id, phase, detail, this.now());
    }
    private note(id: string, phase: string, detail = "", terminal = false) {
        return this.ledger.atomic(() => {
            const old = this.row(id);
            if (old.terminal || (old.phase === phase && old.detail === detail))
                return old.phase;
            if (phase === "unresolved")
                this.unresolved(old.message_hash, old.session, detail);
            this.ledger.db
                .prepare("UPDATE lifecycle SET phase=?,detail=?,terminal=? WHERE signature=? AND terminal=0")
                .run(phase, detail, terminal ? 1 : 0, id);
            this.audit(id, phase, detail);
            return this.row(id).phase;
        });
    }
    private reviewMatches(r: Review, hash: string, policy: string, deps: string, blockhash: string, first: number, last: number) {
        return (r.accepted &&
            r.messageSha256 === hash &&
            r.policySha256 === policy &&
            r.dependencySha256 === deps &&
            r.blockhash === blockhash &&
            r.blockhashStartSlot === first &&
            r.lastValidBlockHeight === last &&
            natural(r.slot) &&
            r.slot >= first &&
            natural(r.blockHeight) &&
            r.blockHeight <= last);
    }
    protected async reserveSigned(c: Candidate, signer: TransactionSigner | SenderRaceSigner) {
        c = Object.freeze({ ...c });
        if (signer.address !== this.ledger.context.owner ||
            !c.opportunity ||
            !natural(c.lastValidBlockHeight) ||
            !natural(c.blockhashStartSlot) ||
            !natural(c.quoteExpiresAtMs) ||
            !isHash(c.policySha256) ||
            !isHash(c.dependencySha256) ||
            c.maxSpendMicroUsd <= 0n ||
            c.maxDownsideMicroUsd < c.maxSpendMicroUsd)
            throw Error("Invalid candidate");
        const wire = Uint8Array.from(c.unsignedWire);
        const tx = inspectWire(wire, signer.address, c.blockhash);
        if (tx.signatures[signer.address] !== null)
            throw Error("Expected unsigned transaction");
        const hash = sha256(Uint8Array.from(tx.messageBytes));
        const session = this.ledger.context.session;
        if (this.ledger.db
            .prepare("SELECT 1 FROM lifecycle WHERE opportunity=?")
            .get(c.opportunity) ||
            this.ledger.db.prepare("SELECT 1 FROM pending").get())
            throw Error("Reconcile prior opportunity first");
        if (this.now() > c.quoteExpiresAtMs || this.ledger.active())
            throw Error("Signing paused or candidate stale");
        const review = await this.transport.review(Uint8Array.from(wire));
        if (!this.reviewMatches(review, hash, c.policySha256, c.dependencySha256, c.blockhash, c.blockhashStartSlot, c.lastValidBlockHeight) ||
            this.now() > c.quoteExpiresAtMs)
            throw Error("Fixture simulation or policy review failed");
        const risk = startExecutionSpan("riskAndEquity");
        if (!this.ledger.checkBudget(session, c.maxSpendMicroUsd, c.maxDownsideMicroUsd))
            throw Error("Signing budget denied");
        const sol = BigInt(review.equity.marks.prices.SOL);
        if (sol <= 0n)
            throw Error("Missing native valuation");
        const reservedLamports = (c.maxSpendMicroUsd * 1000000000n + sol - 1n) / sol;
        const projectedFloor = BigInt(review.equity.minimumEquityMicroUsd) + c.maxDownsideMicroUsd;
        const equity = evaluateEquity(this.ledger, review.equity, this.now(), reservedLamports);
        if (!equity.ok || !equity.conservativeEquityMicroUsd)
            throw Error("Insufficient equity or native float");
        if (BigInt(equity.conservativeEquityMicroUsd) < projectedFloor) {
            this.ledger.halt("Projected downside crosses approved equity floor", session);
            throw Error("Insufficient equity for new reservation");
        }
        this.beforeRisk();
        risk();
        const signSpan = startExecutionSpan("sign");
        const race = "signVariants" in signer ? signer : undefined;
        const journal = this.transport.senderJournal;
        if (race && !journal)
            throw Error("Sender race recovery unavailable");
        const variants = race ? await race.signVariants(tx) : undefined;
        if (variants && !variants.length)
            throw Error("No signed sender wires");
        const signed = variants ? inspectWire(variants[0].wire, signer.address, race!.nonce) : await (signer as TransactionSigner).sign(tx);
        const lifetime = race?.nonce ?? c.blockhash;
        signSpan();
        const signature = kit.getSignatureFromTransaction(signed);
        executionMilestone("signed-ready", { signature, opportunity: c.opportunity });
        const bytes = Uint8Array.from(kit.getTransactionEncoder().encode(signed));
        const wireHash = sha256(bytes);
        const persist = startExecutionSpan("persistSignedBytesAndRisk");
        const reserved = this.ledger.atomic(() => {
            this.beforeRisk();
            if (this.now() > c.quoteExpiresAtMs ||
                this.ledger.db.prepare("SELECT 1 FROM pending").get())
                return false;
            if (!this.ledger.reserve(signature, session, c.maxSpendMicroUsd, c.maxDownsideMicroUsd))
                return false;
            this.ledger.db
                .prepare(`INSERT INTO lifecycle(signature,opportunity,session,wire,message_hash,wire_hash,
        policy_hash,dependency_hash,blockhash,first_slot,last_height,quote_deadline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(signature, c.opportunity, session, bytes, hash, wireHash, c.policySha256, c.dependencySha256, lifetime, c.blockhashStartSlot, c.lastValidBlockHeight, c.quoteExpiresAtMs);
            if (variants)
                journal!.enroll(signature, race!.account, lifetime, variants, 100);
            this.audit(signature, "signed", "signed bytes and reservation persisted");
            return true;
        });
        persist();
        if (!reserved)
            throw Error("Reservation denied");
        let started = false;
        const freshMatches = (r: Row) => r.phase === "signed" && !r.terminal &&
            r.attempts === 0 && r.next_ms === 0 && r.signature === signature &&
            r.opportunity === c.opportunity && r.session === session &&
            r.message_hash === hash && r.wire_hash === wireHash && sha256(r.wire) === wireHash &&
            r.policy_hash === c.policySha256 && r.dependency_hash === c.dependencySha256 &&
            r.blockhash === lifetime && r.first_slot === c.blockhashStartSlot &&
            r.last_height === c.lastValidBlockHeight && r.quote_deadline === c.quoteExpiresAtMs &&
            !!this.ledger.db.prepare("SELECT 1 FROM pending WHERE id=? AND session=? AND cost=? AND downside=?")
                .get(signature, session, String(c.maxSpendMicroUsd), String(c.maxDownsideMicroUsd));
        const dispatchFreshSigned = async () => {
            if (started)
                throw Error("Fresh dispatch already entered");
            started = true;
            this.beforeRisk();
            const row = this.row(signature);
            if (!freshMatches(row))
                return this.integrity(row, "fresh reservation mismatch");
            if (this.ledger.active() || this.now() > row.quote_deadline)
                return row.phase;
            if (race && variants) {
                const verified = await race.reviewVariants(variants);
                if (!this.reviewMatches(verified, hash, c.policySha256, c.dependencySha256, c.blockhash, c.blockhashStartSlot, c.lastValidBlockHeight))
                    throw Error("Signed sender variants failed economic review");
                const wireHashes = new Map(variants.map(v => [v.route, sha256(v.wire)]));
                const authorized = () => {
                    this.beforeRisk();
                    if (this.now() > row.quote_deadline || this.ledger.active())
                        throw Error("Sender race authority expired");
                    race.authorize();
                };
                const result = await journal!.dispatch(signature, authorized, race.send, stored => {
                    if (!freshMatches(this.row(signature)) || wireHashes.size !== stored.length ||
                        !stored.every(v => wireHashes.get(v.route) === sha256(v.wire)) || !this.ledger.checkBudget(session) ||
                        !evaluateEquity(this.ledger, verified.equity, this.now()).ok)
                        throw Error("Sender race claim no longer valid");
                    race.claim(signature);
                    this.ledger.db.prepare("UPDATE lifecycle SET attempts=1,phase='dispatching' WHERE signature=?").run(signature);
                    this.audit(signature, "dispatching", "sender variants claimed");
                }, claim => this.ledger.atomic(claim));
                return this.note(signature, result.some(r => r.outcome === "acknowledged") ? "submitted" : "unresolved", "sender fanout");
            }
            return this.reviewAndDispatch(row, freshMatches);
        };
        return { signature, dispatchFreshSigned };
    }
    async recoverAll() {
        const rows = this.ledger.db
            .prepare("SELECT signature FROM lifecycle WHERE terminal=0 ORDER BY rowid")
            .all();
        const orphans = this.ledger.db
            .prepare("SELECT p.id,p.session FROM pending p LEFT JOIN lifecycle l ON l.signature=p.id AND l.terminal=0 WHERE l.signature IS NULL")
            .all();
        for (const orphan of orphans)
            this.ledger.halt("Lifecycle integrity: reservation missing signed journal " + orphan.id, String(orphan.session));
        const outcomes = orphans.map((p) => ({
            signature: String(p.id),
            phase: "unresolved",
        }));
        for (const row of rows)
            outcomes.push({
                signature: String(row.signature),
                phase: await this.poll(String(row.signature), false),
            });
        return outcomes;
    }
    private integrity(row: Row, reason: string) {
        return this.ledger.atomic(() => {
            this.ledger.halt("Lifecycle integrity: " + reason, row.session);
            return this.note(row.signature, "unresolved", reason);
        });
    }
    async poll(id: string, rebroadcast = false): Promise<string> {
        const row = this.row(id);
        if (row.terminal)
            return row.phase;
        const integrity = (reason: string) => this.integrity(row, reason);
        let seen: Lookup;
        const races = this.transport.senderJournal;
        const race = races?.contains(id) ?? false;
        if (race && this.now() > row.quote_deadline && row.attempts === 0) {
            const unsent = this.ledger.atomic(() => {
                if (!races!.abandonUnsent(id))
                    return false;
                if (!this.ledger.db.prepare("DELETE FROM pending WHERE id=? AND session=?").run(id, row.session).changes)
                    throw Error("Missing unsent race reservation");
                this.terminal(id, "unsent");
                this.note(id, "unsent", "no route was claimed before deadline", true);
                return true;
            });
            if (unsent)
                return "unsent";
        }
        try {
            seen = await this.transport.lookup(id, row.blockhash);
        }
        catch {
            return this.note(id, "unresolved", "lookup unavailable");
        }
        const winner = race && seen.state === "finalized" ? races!.finalizedVariant(id) : undefined;
        if (seen.signature !== (winner?.signature ?? id) || (race && seen.state === "finalized" && !winner))
            return integrity("signature lookup mismatch");
        if (seen.state === "finalized") {
            const event = seen.event;
            executionMilestone("finalization-observed", { signature: id, slot: event.receipt.slot, failed: event.receipt.meta.err !== null });
            try {
                const tx = inspectWire(winner?.wire ?? row.wire, this.ledger.context.owner, row.blockhash);
                const message = kit
                    .getCompiledTransactionMessageDecoder()
                    .decode(tx.messageBytes);
                const { receipt } = event;
                const keys = receipt.transaction.message.accountKeys;
                if (sha256(row.wire) !== row.wire_hash ||
                    kit.getSignatureFromTransaction(tx) !== seen.signature ||
                    (!race && sha256(Uint8Array.from(tx.messageBytes)) !== row.message_hash) ||
                    (winner && (winner.slot !== receipt.slot || (winner.outcome === "success") !== (receipt.meta.err === null))) ||
                    receipt.transaction.signatures.length !== 1 ||
                    receipt.transaction.signatures[0] !== seen.signature ||
                    receipt.version !== 1 ||
                    !natural(receipt.slot) ||
                    receipt.slot < row.first_slot ||
                    keys.length !== message.staticAccounts.length ||
                    keys.some((k, i) => k.pubkey !== message.staticAccounts[i]) ||
                    event.session !== row.session)
                    return integrity("finalized receipt mismatch");
                if (winner) {
                    const payer = kit.address(this.ledger.context.owner), signature = tx.signatures[payer];
                    if (!signature || !await kit.verifySignature(await kit.getPublicKeyFromAddress(payer), signature, tx.messageBytes))
                        return integrity("invalid finalized sender signature");
                }
                return this.ledger.atomic(() => {
                    if (this.row(id).terminal)
                        return this.row(id).phase;
                    const alias = winner && winner.signature !== id;
                    if (alias && !this.ledger.db.prepare("UPDATE pending SET id=? WHERE id=? AND session=?").run(winner.signature, id, row.session).changes)
                        return integrity("missing sender race reservation");
                    const outcome = ingestReceipt(this.ledger, event);
                    if (outcome.status === "blocked") {
                        if (alias)
                            this.ledger.db.prepare("UPDATE pending SET id=? WHERE id=? AND session=?").run(id, winner.signature, row.session);
                        return this.note(id, "unresolved", outcome.reason ?? "settlement blocked");
                    }
                    const success = receipt.meta.err === null;
                    this.terminal(id, success ? "finalized-success" : "finalized-error", event);
                    return this.note(id, success ? "finalized-success" : "finalized-error", "receipt settled", true);
                });
            }
            catch {
                return integrity("invalid finalized receipt or journal");
            }
        }
        if (seen.state !== "missing") {
            return this.note(id, seen.state === "unknown" ? "unresolved" : "observed", seen.state);
        }
        if (race)
            return this.note(id, "unresolved", "no finalized sender variant");
        if (seen.blockhash !== row.blockhash ||
            !natural(seen.finalizedSlot) ||
            !natural(seen.finalizedHeight))
            return integrity("invalid blockhash evidence");
        if (!seen.blockhashValid || seen.finalizedHeight > row.last_height) {
            const h = seen.completeHistory;
            if (seen.blockhashValid ||
                seen.finalizedHeight <= row.last_height ||
                !h ||
                !natural(h.fromSlot) ||
                !natural(h.throughSlot) ||
                h.fromSlot > row.first_slot ||
                h.throughSlot < seen.finalizedSlot ||
                seen.finalizedSlot < row.first_slot) {
                return this.note(id, "unresolved", "expiry lacks complete finalized history");
            }
            return this.ledger.atomic(() => {
                if (this.row(id).terminal)
                    return this.row(id).phase;
                if (!this.ledger.db
                    .prepare("DELETE FROM pending WHERE id=? AND session=?")
                    .run(id, row.session).changes)
                    return integrity("missing reservation at expiry");
                this.terminal(id, "expired");
                return this.note(id, "expired", JSON.stringify(seen), true);
            });
        }
        if (!rebroadcast ||
            this.ledger.active() ||
            row.attempts >= 3 ||
            this.now() < row.next_ms ||
            this.now() > row.quote_deadline)
            return row.phase;
        return this.reviewAndDispatch(row);
    }
    private async reviewAndDispatch(row: Row, freshMatches?: (current: Row) => boolean): Promise<string> {
        const id = row.signature;
        const integrity = (reason: string) => this.integrity(row, reason);
        let reviewed: Review;
        try {
            if (sha256(row.wire) !== row.wire_hash)
                return integrity("stored wire checksum mismatch");
            const payer = kit.address(this.ledger.context.owner);
            const tx = inspectWire(row.wire, payer, row.blockhash);
            const signature = tx.signatures[payer];
            if (!signature ||
                kit.getSignatureFromTransaction(tx) !== id ||
                sha256(Uint8Array.from(tx.messageBytes)) !== row.message_hash ||
                !(await kit.verifySignature(await kit.getPublicKeyFromAddress(payer), signature, tx.messageBytes)))
                return integrity("stored signature verification failed");
        }
        catch {
            return integrity("stored wire cannot be verified");
        }
        try {
            reviewed = await this.transport.review(Uint8Array.from(row.wire));
        }
        catch {
            return this.note(id, "unresolved", "review unavailable");
        }
        if (!this.reviewMatches(reviewed, row.message_hash, row.policy_hash, row.dependency_hash, row.blockhash, row.first_slot, row.last_height))
            return this.note(id, "unresolved", "stale or failed simulation on replay");
        const claim = startExecutionSpan("persistDispatchClaim");
        const dispatch = this.ledger.atomic(() => {
            const current = this.row(id);
            if (current.terminal ||
                this.ledger.active() ||
                this.now() > row.quote_deadline)
                return false;
            if (freshMatches && !freshMatches(current)) {
                integrity("fresh reservation changed during review");
                return false;
            }
            if (!this.ledger.db
                .prepare("SELECT 1 FROM pending WHERE id=? AND session=?")
                .get(id, row.session)) {
                integrity("missing reservation before dispatch");
                return false;
            }
            if (!this.ledger.checkBudget(row.session) ||
                !evaluateEquity(this.ledger, reviewed.equity, this.now()).ok)
                return false;
            this.beforeRisk();
            const claimed = !!this.ledger.db
                .prepare(`UPDATE lifecycle SET phase='dispatching',attempts=attempts+1,next_ms=?
        WHERE signature=? AND attempts=? AND attempts<3 AND next_ms<=? AND terminal=0`)
                .run(this.now() + 1000, id, row.attempts, this.now()).changes;
            if (claimed)
                this.audit(id, "dispatching", String(row.attempts + 1));
            return claimed;
        });
        claim();
        if (!dispatch)
            return this.row(id).phase;
        try {
            executionMilestone("submit-invocation", { signature: id, attempt: Number(row.attempts) + 1 });
            const ack = await this.transport.submitSameBytes(Uint8Array.from(row.wire));
            if (ack !== id)
                return integrity("transport acknowledged another signature");
            return this.note(id, "submitted");
        }
        catch (error) {
            if (freshMatches && error instanceof DispatchPrevented) {
                return this.ledger.atomic(() => {
                    const current = this.row(id);
                    if (current.phase !== "dispatching" || current.attempts !== 1 || current.terminal ||
                        current.wire_hash !== row.wire_hash)
                        return integrity("unexpected pre-transport claim");
                    if (!this.ledger.db.prepare("DELETE FROM pending WHERE id=? AND session=?").run(id, row.session).changes)
                        return integrity("missing unsent reservation");
                    this.terminal(id, "unsent");
                    return this.note(id, "unsent", "transport gate prevented first send", true);
                });
            }
            return this.note(id, "unresolved", "ambiguous submission acknowledgment");
        }
    }
}
export class FixtureLifecycle extends LifecycleCore {
    constructor(ledger: Ledger, transport: FixtureTransport, now = Date.now) {
        if (ledger.context.mode !== "controlled_protocol_fixture" ||
            !["isolated-bank", "scripted-local"].includes(transport.kind) ||
            !transport.bankId)
            throw Error("Only isolated fixture execution is available");
        super(ledger, transport, now);
    }
    async signAndReserve(c: Candidate, signer: FixtureSigner) {
        return (await this.reserveSigned(c, signer)).signature;
    }
}
