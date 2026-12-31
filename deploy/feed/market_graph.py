import hashlib
import json
import struct
import sqlite3
import time
from contextlib import closing
MARKETS = (1, 3, 11, 25, 27, 37, 39, 40, 51, 53)
SINGLE = (1, 11, 25, 40)
NODE = struct.Struct('<BBQ')
MAX_EXTRA = 64
EXPANDED_EXTRA = 256

def extra_limit(markets):
    return EXPANDED_EXTRA if len(markets) > len(MARKETS) else MAX_EXTRA

class ClosureRequests:

    def __init__(self, path, roles, actor_keys=(), markets=MARKETS):
        self.markets = tuple(markets)
        self.actor_keys = frozenset(actor_keys)
        self.limit = extra_limit(self.markets)
        self.path = path
        self.contract = hashlib.sha256(roles.read_bytes()).hexdigest()
        self.first_new_binding_at = None
        with closing(sqlite3.connect(path)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS required (contract TEXT,market INTEGER,key BLOB,PRIMARY KEY(contract,market,key))')

    def request(self, market, key):
        if market not in self.markets or len(key) != 32:
            raise ValueError('invalid closure dependency')
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            present = db.execute('SELECT 1 FROM required WHERE contract=? AND market=? AND key=?', (self.contract, market, key)).fetchone()
            if present and (market, key) in self._bindings(db):
                return
            if self.limit == MAX_EXTRA:
                unique = {row[0] for row in db.execute('SELECT DISTINCT key FROM required WHERE contract=?', (self.contract,))}
                if len(unique | self.actor_keys | {key}) > self.limit:
                    raise ValueError('closure request capacity reached')
            db.execute('INSERT OR REPLACE INTO required VALUES(?,?,?)', (self.contract, market, key))
        if self.first_new_binding_at is None:
            self.first_new_binding_at = time.monotonic()

    def refresh_due(self, started, now):
        return self.first_new_binding_at is not None and now >= max(started + 60, self.first_new_binding_at + 2)

    def _bindings(self, db):
        rows = db.execute('SELECT market,key FROM required WHERE contract=? ORDER BY rowid DESC', (self.contract,))
        selected = set(self.actor_keys)
        active = []
        for market, key in rows:
            if key in selected or len(selected) < self.limit:
                selected.add(key)
                active.append((market, key))
        return tuple(sorted(active))

    def bindings(self):
        with closing(sqlite3.connect(self.path)) as db:
            return self._bindings(db)

class MarketGraph:

    def __init__(self, role_file, subscription_file, registry, decode, extra=(), actor_keys=(), coverage=None):
        roles = role_file.read_bytes()
        self.identity = hashlib.sha256(roles).hexdigest()
        spec = json.loads(roles)
        raw = subscription_file.read_bytes()
        if spec.get('schema') != 1 or spec.get('subscriptionSha256') != hashlib.sha256(raw).hexdigest():
            raise ValueError('market graph subscription identity mismatch')
        markets = json.loads(raw)['markets']
        self.markets = tuple(sorted((m['id'] for m in markets)))
        expanded = coverage is not None and self.markets == tuple(sorted(coverage.markets))
        if self.markets != MARKETS and (not expanded):
            raise ValueError('incomplete graph markets')
        bindings = set()
        for m, profile in zip(markets, spec['markets'], strict=True):
            if m['id'] != profile['id']:
                raise ValueError('graph role market mismatch')
            for key, mask in zip(m['keys'], profile['roles'], strict=True):
                if type(mask) is not int or not 0 < mask <= 255:
                    raise ValueError('invalid market role mask')
                key = decode(key)
                for stage in range(8):
                    if mask & 1 << stage:
                        bindings.add((m['id'], stage, key))
            for key in registry.binary:
                bindings.add((m['id'], 0, key))
        masks = {}
        expected_actors = 3 + len({m[k] for m in coverage.markets.values() for k in ('col', 'debt')}) if expanded else 11
        if actor_keys and (len(actor_keys) != expected_actors or len(set(actor_keys)) != expected_actors):
            raise ValueError('incomplete distinct actor addresses for selected graph')
        for key in actor_keys:
            masks[key] = [(1 << len(self.markets)) - 1, 0]
        if tuple(sorted(set(extra))) != tuple(extra):
            raise ValueError('invalid closure bindings')
        for market, key in extra:
            if market not in self.markets:
                raise ValueError('unknown closure market')
            masks.setdefault(key, [0, 0])[1] |= 1 << self.markets.index(market)
        if len(masks) > extra_limit(self.markets):
            raise ValueError('unique closure capacity exceeded')
        rows = []
        for key, (actor, discovery) in sorted(masks.items()):
            if len(key) != 32 or key in registry.binary:
                raise ValueError('invalid closure dependency')
            rows.append((key.hex(), actor, discovery))
            for index, market in enumerate(self.markets):
                for stage, mask in ((3, actor), (5, discovery)):
                    if mask & 1 << index:
                        bindings.add((market, stage, key))
        if len(bindings) > 16384:
            raise ValueError('native graph binding capacity exceeded')
        self.extra = {'version': 2, 'rows': rows} if rows else ()
        self.extra_keys = tuple(sorted(masks))
        if rows:
            self.identity = hashlib.sha256((self.identity + json.dumps(self.extra, separators=(',', ':'))).encode()).hexdigest()
        self.frame = struct.pack('<H', len(bindings)) + b''.join((bytes([market, stage]) + key for market, stage, key in sorted(bindings)))
        singles = {m['id'] for m in coverage.markets.values() if m['debt'] == 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'} if expanded else SINGLE
        self.nodes = {(m, s) for m in self.markets for s in range(11) if s != 6 or m not in singles}
        self._node_order = tuple(sorted(self.nodes))
        self._node_index = {key: i for i, key in enumerate(self._node_order)}
        self._snapshot = ()
        self.revisions = {}
        self.updates = 0

    def read(self, payload):
        if len(payload) < 2:
            raise ValueError('truncated graph envelope')
        count, = struct.unpack_from('<H', payload)
        end = 2 + count * NODE.size
        if count > len(self.nodes) or len(payload) < end + 11:
            raise ValueError('truncated native graph projection')
        mode = payload[end]
        if mode not in (0, 1):
            raise ValueError('invalid native graph projection mode')
        full = mode == 0
        if not full and (not self._snapshot):
            raise ValueError('missing market graph base')
        if not full and count == 0:
            return (payload[end:], self._snapshot)
        revisions = {} if full else self.revisions.copy()
        snapshot = [None] * len(self.nodes) if full else list(self._snapshot)
        previous = (-1, -1)
        for market, stage, revision in NODE.iter_unpack(payload[2:end]):
            key = (market, stage)
            if key <= previous or key not in self.nodes or revision <= self.revisions.get(key, 0):
                raise ValueError('invalid graph node revision')
            previous = key
            revisions[key] = revision
            snapshot[self._node_index[key]] = (market, stage, str(revision))
        if revisions.keys() != self.nodes:
            raise ValueError('missing market graph nodes')
        self.updates += count
        self.revisions = revisions
        self._snapshot = tuple(snapshot)
        return (payload[end:], self._snapshot)
