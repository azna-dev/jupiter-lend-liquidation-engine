import argparse
import json
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
MONTHLY_LIMIT = 200000000
GIB = 1 << 30

class MonthlyAllowanceExhausted(ValueError):
    pass

def triton_cost(billed_bytes, unary_calls=0):
    if billed_bytes < 0 or unary_calls < 0:
        raise ValueError('negative usage')
    return (80000 * billed_bytes + GIB - 1) // GIB + 10 * unary_calls

def closed_meter_cost(receipt):
    parts = [receipt['receivedProtobufBytes'], receipt['rpcResponseBytes'], (receipt.get('deshred') or {}).get('receivedProtobufBytes', 0), receipt['rpcCalls']]
    if any((type(n) is not int or n < 0 for n in parts)):
        raise ValueError('Invalid receipt counters')
    margin = 0
    if receipt.get('passed') is not True:
        if receipt.get('passed') is not False or receipt.get('meterCloseoutVersion') != 1:
            return None
        margin = (2 + parts[3]) * (4 << 20)
    observed = triton_cost(sum(parts[:3]), parts[3])
    if observed != receipt['estimatedMicroUsd']:
        raise ValueError('Triton meter does not reproduce')
    return triton_cost(sum(parts[:3]) + margin, parts[3])

@contextmanager
def transaction(path):
    with closing(sqlite3.connect(path, isolation_level=None, timeout=5)) as db:
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA synchronous=FULL')
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS costs\n            (id TEXT PRIMARY KEY, month TEXT NOT NULL, service TEXT NOT NULL, kind TEXT NOT NULL,\n             amount INTEGER NOT NULL CHECK(amount>=0), actual INTEGER CHECK(actual>=0))')
        db.execute('CREATE TABLE IF NOT EXISTS completed_meter\n            (id TEXT PRIMARY KEY REFERENCES costs(id), estimate INTEGER NOT NULL CHECK(estimate>=0),\n             receipt_sha256 TEXT NOT NULL)')
        try:
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise

def report(db, month):
    due, held, cash, accrued = db.execute("SELECT\n        coalesce(sum(CASE WHEN kind='expense' THEN amount WHEN kind='reserve' THEN actual END),0),\n        coalesce(sum(CASE WHEN kind='reserve' AND actual IS NULL AND estimate IS NULL THEN amount END),0),\n        coalesce(sum(CASE WHEN kind='prepay' THEN amount END),0),\n        coalesce(sum(CASE WHEN kind='reserve' AND actual IS NULL THEN estimate END),0)\n        FROM costs LEFT JOIN completed_meter USING(id) WHERE month=?", (month,)).fetchone()
    return dict(month=month, recordedExpenseMicroUsd=due, heldMicroUsd=held, provisionalMeteredMicroUsd=accrued, prepaidCashAddedMicroUsd=cash, remainingAfterRecordedCostsMicroUsd=MONTHLY_LIMIT - due - held - accrued)

def reconcile_meter(db, key, estimate, digest):
    import re
    if type(estimate) is not int or estimate < 0 or (not re.fullmatch('[a-f0-9]{64}', digest)):
        raise ValueError('invalid completed meter receipt')
    if not db.execute("SELECT 1 FROM costs WHERE id=? AND kind='reserve' AND service='triton'", (key,)).fetchone():
        raise ValueError('missing Triton reservation')
    prior = db.execute('SELECT estimate,receipt_sha256 FROM completed_meter WHERE id=?', (key,)).fetchone()
    if prior is not None and prior != (estimate, digest):
        raise ValueError('conflicting completed meter receipt')
    db.execute('INSERT OR IGNORE INTO completed_meter VALUES(?,?,?)', (key, estimate, digest))

def record(db, key, service, kind, amount, month):
    if not key or not service or len(key) > 160 or (kind not in ('expense', 'reserve', 'prepay')) or (amount < 0):
        raise ValueError('invalid cost event')
    existing = db.execute('SELECT month,service,kind,amount FROM costs WHERE id=?', (key,)).fetchone()
    wanted = (month, service, kind, amount)
    if existing:
        if existing != wanted:
            raise ValueError('cost event conflicts with previously recorded amount')
        return False
    if kind == 'reserve' and amount > report(db, month)['remainingAfterRecordedCostsMicroUsd']:
        raise MonthlyAllowanceExhausted('monthly allowance exhausted')
    db.execute('INSERT INTO costs VALUES(?,?,?,?,?,NULL)', (key, *wanted))
    return True

def settle(db, key, actual):
    row = db.execute("SELECT actual FROM costs WHERE id=? AND kind='reserve'", (key,)).fetchone()
    if not row or actual < 0 or row[0] not in (None, actual):
        raise ValueError('unknown reservation or inconsistent settlement')
    db.execute('UPDATE costs SET actual=? WHERE id=?', (actual, key))
if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('db', type=Path)
    p.add_argument('action', choices=['status', 'expense', 'prepay', 'reserve', 'settle'])
    p.add_argument('--id')
    p.add_argument('--service')
    p.add_argument('--micro-usd', type=int)
    p.add_argument('--month', default=datetime.now(timezone.utc).strftime('%Y-%m'))
    a = p.parse_args()
    datetime.strptime(a.month, '%Y-%m')
    with transaction(a.db) as db:
        if a.action != 'status':
            if not a.id or a.micro_usd is None:
                p.error('supply a stable ID and an integer micro-USD amount')
            if a.action == 'settle':
                settle(db, a.id, a.micro_usd)
            else:
                record(db, a.id, a.service, a.action, a.micro_usd, a.month)
        print(json.dumps(report(db, a.month)))
