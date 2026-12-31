import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, } from "@solana/kit";
import { Ledger } from "./ledger.ts";
import { ingestReceipt } from "./settlement.ts";
import type { Receipt } from "./receipt.ts";
import { branchProfileId } from "./eurc-branch.ts";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const integer = (n: string | number | bigint) => BigInt(n);
const asJson = (_key: string, v: unknown) => typeof v === "bigint" ? String(v) : v;
type Units = bigint | string;
type CompositeEvidence = {
    provenance: string;
    status: string;
    virtual: boolean;
    slot: number;
    fixtureDigest: string;
    clock: {
        unixTimestamp: string;
    };
    transaction: {
        wireBase64: string;
        sha256: string;
        policy: {
            nativeCostAllowanceLamports: number;
        };
    };
    marks: {
        slot: number;
        solUpperMicroUsd: Units;
        collateralLowerMicroUsd: Units;
        debtLowerMicroUsd: Units;
        debtUpperMicroUsd: Units;
        source: string;
    };
    accounting: {
        netMicroUsd: Units;
        netAfterSetupMicroUsd: Units;
        setupFeeLamports: Units;
        oneTimeStrategyAccountRentLamports: Units;
    };
};
type Owners = {
    feePayer: string;
    reserve: string;
};
export function fixtureLedgerContext(owners: Owners, digest: string, profile = "controlled-sol-usdc") {
    return {
        mode: "controlled_protocol_fixture" as const,
        owner: owners.feePayer,
        reserve: owners.reserve,
        experiment: digest,
        session: "local-composite-receipt",
        profile,
        timezone: "UTC",
        subscriptions: "sealed fixture bank, no provider calls",
    };
}
export function requireFixtureAdmission(db: Ledger) {
    const admitted = db.db.prepare("SELECT count(*) n FROM local_signed s WHERE NOT EXISTS (SELECT 1 FROM cleanup_journal c WHERE c.signature=s.signature)").get();
    assert(Number(admitted!.n) < 3, "Fixture pilot opportunity cap reached");
}
export function reserveFixtureWire(wire: Uint8Array, owners: Owners, digest: string, costLamports: number, solUpperMicroUsd: Units, ledgerPath = ":memory:", riskMicroUsd = 0n, cleanupCycle?: number, retryOf?: string, profile = "controlled-sol-usdc", programExpenseLamports = 0n) {
    const decoded = getTransactionDecoder().decode(wire);
    const [[signer, bytes]] = Object.entries(decoded.signatures);
    assert.equal(signer, owners.feePayer);
    assert.equal(Object.keys(decoded.signatures).length, 1);
    assert(bytes);
    const id = getBase58Decoder().decode(bytes);
    const ctx = fixtureLedgerContext(owners, digest, profile);
    const db = new Ledger(ledgerPath, ctx, {});
    try {
        const allowance = (integer(costLamports) * integer(solUpperMicroUsd) + 999999999n) /
            1000000000n;
        assert(programExpenseLamports >= 0n);
        const programExpense = (programExpenseLamports * integer(solUpperMicroUsd) + 999999999n) / 1000000000n;
        const priorPnl = db.summary(ctx.session).pnl;
        db.db.exec("CREATE TABLE IF NOT EXISTS local_signed(signature TEXT PRIMARY KEY,wire BLOB NOT NULL,state TEXT NOT NULL)");
        db.db.exec("CREATE TABLE IF NOT EXISTS cleanup_journal(signature TEXT PRIMARY KEY, cycle INTEGER NOT NULL, state TEXT NOT NULL, evidence TEXT, attempt INTEGER NOT NULL, previous TEXT, UNIQUE(cycle,attempt))");
        db.db.exec("CREATE TABLE IF NOT EXISTS treasury_cycle(singleton INTEGER PRIMARY KEY CHECK(singleton=1), state TEXT NOT NULL, protected_id TEXT NOT NULL, evidence TEXT NOT NULL)");
        db.atomic(() => {
            if (profile === branchProfileId && cleanupCycle === undefined)
                requireFixtureAdmission(db);
            const treasury = db.db
                .prepare("SELECT state FROM treasury_cycle WHERE singleton=1")
                .get();
            if (cleanupCycle === undefined)
                assert(!treasury || treasury.state === "ready", "Previous trade still has unresolved treasury exposure");
            else
                assert(treasury &&
                    (treasury.state === "needsCleanup" ||
                        (retryOf && treasury.state === "pausedInventory")), "Cleanup requires a reconciled position");
            if (retryOf) {
                const prior = db.db
                    .prepare("SELECT * FROM cleanup_journal WHERE signature=?")
                    .get(retryOf);
                assert(prior &&
                    prior.cycle === cleanupCycle &&
                    prior.state === "pausedInventory" &&
                    prior.attempt === 1 &&
                    prior.signature !== id, "Recovery needs one terminal failed receipt");
                db.db
                    .prepare("UPDATE cleanup_journal SET state='recoveryReserved' WHERE signature=?")
                    .run(retryOf);
            }
            const blocked = db.db
                .prepare("SELECT state FROM cleanup_journal WHERE state NOT IN ('ready','recovered') AND signature!=? LIMIT 1")
                .get(retryOf ?? "");
            assert(!blocked, "Previous cleanup requires reconciliation or inventory review");
            assert(db.reserve(id, ctx.session, allowance + programExpense, 2n * allowance + riskMicroUsd + programExpense), "Risk halt or outstanding reservation");
            db.db
                .prepare("INSERT INTO local_signed VALUES(?,?,?) ON CONFLICT(signature) DO NOTHING")
                .run(id, wire, "reserved");
            const retained = db.db
                .prepare("SELECT wire FROM local_signed WHERE signature=?")
                .get(id);
            assert(Buffer.from(retained!.wire as Uint8Array).equals(wire), "Signed bytes changed");
            if (cleanupCycle !== undefined)
                db.db
                    .prepare("INSERT INTO cleanup_journal VALUES(?,?,?,NULL,?,?)")
                    .run(id, cleanupCycle, "dispatching", retryOf ? 2 : 1, retryOf ?? null);
        });
        return {
            db,
            id,
            priorPnl,
            wireSha256: createHash("sha256").update(wire).digest("hex"),
            [Symbol.dispose]: () => db.db.close(),
        };
    }
    catch (e) {
        db.db.close();
        throw e;
    }
}
export function recordTradingInventory(db: Ledger, receipt: Receipt, mints: readonly string[]) {
    const owned = receipt.meta.postTokenBalances.filter((t) => t.owner === db.context.owner);
    const actual = owned.map((t) => t.mint).sort();
    assert.deepEqual(actual, [...mints].sort(), "Missing or unexpected strategy mint");
    const state = owned.every((t) => t.uiTokenAmount.amount === "0")
        ? "ready"
        : "needsCleanup";
    db.db
        .prepare("INSERT INTO treasury_cycle VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET state=excluded.state,protected_id=excluded.protected_id,evidence=excluded.evidence")
        .run(state, receipt.transaction.signatures[0], JSON.stringify(owned));
    return state;
}
export function replayFixtureSettlement(receipt: Receipt, evidence: CompositeEvidence, prepared: Owners, reservation?: ReturnType<typeof reserveFixtureWire>) {
    const { marks, transaction, accounting } = evidence;
    assert.equal(evidence.provenance, "controlled_protocol_fixture");
    assert.equal(evidence.status, "passed");
    assert.equal(evidence.virtual, true);
    assert.equal(receipt.meta.err, null);
    assert.equal(evidence.slot, receipt.slot);
    assert.equal(marks.slot, receipt.slot);
    assert.equal(evidence.clock.unixTimestamp, String(receipt.blockTime));
    const wire = Buffer.from(transaction.wireBase64, "base64");
    assert.equal(createHash("sha256").update(wire).digest("hex"), transaction.sha256);
    const message = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(wire).messageBytes);
    assert.equal(message.version, 1);
    assert.deepEqual(receipt.transaction.message.accountKeys.map((k) => k.pubkey), message.staticAccounts);
    assert.equal(receipt.version, message.version);
    const replay = !reservation;
    const active = reservation ??
        reserveFixtureWire(wire, prepared, evidence.fixtureDigest, transaction.policy.nativeCostAllowanceLamports, marks.solUpperMicroUsd);
    const { db, id } = active;
    assert.equal(id, receipt.transaction.signatures[0]);
    const ctx = db.context;
    assert.equal(active.wireSha256, transaction.sha256);
    assert.equal(ctx.experiment, evidence.fixtureDigest);
    assert.equal(ctx.reserve, prepared.reserve);
    try {
        const eventMs = receipt.blockTime! * 1000;
        const event = {
            mode: ctx.mode,
            owner: ctx.owner,
            session: ctx.session,
            experiment: ctx.experiment,
            receipt,
            eventMs,
            marks: {
                atMs: eventMs,
                source: marks.source,
                prices: {
                    SOL: String(marks.collateralLowerMicroUsd),
                    [usdc]: String(marks.debtLowerMicroUsd),
                },
                upperPrices: {
                    SOL: String(marks.solUpperMicroUsd),
                    [usdc]: String(marks.debtUpperMicroUsd),
                },
            },
        };
        const pendingAtIngestion = db.db
            .prepare("select id,session,cost,downside from pending")
            .get();
        db.atomic(() => {
            assert.equal(ingestReceipt(db, event).status, "settled");
            recordTradingInventory(db, receipt, [
                "So11111111111111111111111111111111111111112",
                usdc,
            ]);
        });
        const duplicate = ingestReceipt(db, event);
        assert.equal(duplicate.status, "duplicate");
        const ledger = db.summary(ctx.session, eventMs);
        assert.equal(ledger.pnl - active.priorPnl, integer(accounting.netMicroUsd));
        const auditedSetupFee = (integer(accounting.setupFeeLamports) * integer(marks.solUpperMicroUsd) +
            999999999n) /
            1000000000n;
        assert.equal(ledger.pnl - active.priorPnl - auditedSetupFee, integer(accounting.netAfterSetupMicroUsd));
        const stored = db.db
            .prepare("select event_ms,ingested_ms,details from receipts where id=?")
            .get(id)!;
        const rows = db.db.prepare("select * from entries order by at,rowid").all();
        assert(rows.some((row) => row.id === id));
        db.db
            .prepare("UPDATE local_signed SET state=? WHERE signature=?")
            .run("settled", id);
        assert.equal(db.db.prepare("select count(*) n from pending").get()?.n, 0);
        assert(!db.active());
        return {
            mode: ctx.mode,
            experiment: ctx.experiment,
            method: replay
                ? "Replayed the sealed bank's signed composite receipt through an isolated risk ledger; reservation reconstructed from the signed policy before ingesting the archived receipt."
                : "Reserved the signed composite before execution on the sealed bank, then settled its observed receipt and replayed the duplicate.",
            receipt: "receipt.json",
            signedTransaction: "composite-success.json",
            signature: id,
            wireSha256: transaction.sha256,
            eventTimeMs: stored.event_ms,
            ingestionTimeMs: stored.ingested_ms,
            pendingAtIngestion,
            duplicate,
            settlement: JSON.parse(String(stored.details)),
            ledger,
            entries: rows,
            pendingAfter: 0,
            incident: null,
            setupFeeMicroUsd: auditedSetupFee,
            setupSource: "Treasury setup transaction charged separately from the composite in borrower-preparation.json",
            oneTimeRecoverableAccountBackingLamports: accounting.oneTimeStrategyAccountRentLamports,
            netAfterSetupMicroUsd: ledger.pnl - active.priorPnl - auditedSetupFee,
            realSubmissions: 0,
        };
    }
    finally {
        if (replay)
            active[Symbol.dispose]();
    }
}
if (import.meta.main) {
    const dir = process.argv[2] ?? "reports/protocol-integration";
    const input = (name: string) => JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
    const report = replayFixtureSettlement(input("receipt"), input("composite-success"), input("borrower-preparation"));
    const output = JSON.stringify(report, asJson, 2) + "\n";
    if (process.argv[3])
        writeFileSync(process.argv[3], output, { flag: "wx" });
    else
        process.stdout.write(output);
}
