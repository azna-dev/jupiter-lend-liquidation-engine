import argparse
import hashlib
import json
import os
import queue
import struct
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
import grpc
import geyser_pb2 as pb
import geyser_pb2_grpc as service
from budget import record, transaction, triton_cost, reconcile_meter, closed_meter_cost
from upstream_trace import UpstreamTrace, grpc_target
from coverage_scope import MarketCoverage, MAX_MARKETS, VAULT_PROGRAM
ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
MAX_RESPONSE = 4 << 20
VAULTS = {1: 'FU6R6LFuFUjq1PzquPxBbwvaSs3nxCNWUzi7JntkMZtf', 3: 'GXm4Y5ed6FmMTV2GLJgRLj9LeuuhzQPzRpSyRFV8JSMn', 11: 'HnSMEmypWgJ1a6JNnBycccsBeQQvqNKphgSMquCaFiy9', 25: '5g6befSqFm5JKEYV9es9HLrgMdtHaMdLGFVpe4eARqYt', 27: 'GLZyBeaAeww692Bod4jkujfPCxWPJsJEvyBN9rBRobVe', 37: 'GvRdjzvpr68NvUsmffnKefueb9xW9w2kBYxcEMU8RXGh', 39: '6A9n71xyKJJrCEhSGQ5CVq4k7zbEdFyH8EowLGJ7Jdkf', 40: 'HFbCBmd4dWdsmFd2zDZJQXZrqukZVQeZy92guq5nC5N5', 51: 'AAUzYQRan3kj1FPdgtAcSAbRvnACXySxBBGja9AKWrdh', 53: '2LrMLh8HGNSCdPM2PtoyDTvxvwpDC2hSEbow9LYA7f2c'}

def pubkey(key):
    n = 0
    for ch in key:
        n = n * 58 + ALPHABET.index(ch)
    data = bytes(len(key) - len(key.lstrip('1'))) + n.to_bytes((n.bit_length() + 7) // 8, 'big')
    if len(data) != 32:
        raise ValueError('invalid dependency key')
    return data

def address_text(key):
    n = int.from_bytes(key, 'big')
    address = ''
    while n:
        n, digit = divmod(n, 58)
        address = ALPHABET[digit] + address
    return '1' * (32 - len(key.lstrip(b'\x00'))) + address

def subscription(markets, plan=None, vaults=None):
    vaults = VAULTS if vaults is None else vaults
    keys = sorted({k for m in markets for k in [m['oracle'], *(s['address'] for s in m['sources'])]})
    ids = {m['id'] for m in markets}
    if not 0 < len(ids) == len(markets) <= MAX_MARKETS or not 0 < len(keys) <= 3 * MAX_MARKETS:
        raise ValueError('unexpected filtered scope')
    if plan is not None:
        expected = {m['id']: m for m in markets}
        profiles = plan['markets']
        if plan['schema'] not in (1, 2, 3) or len(profiles) != len(markets) or {p['id'] for p in profiles} != set(expected):
            raise ValueError('unexpected market plan')
        for p in profiles:
            market = expected[p['id']]
            required = {market['oracle'], *(s['address'] for s in market['sources'])}
            if p['name'] != market['name'] or len(p['keys']) != len(set(p['keys'])) or (not required.issubset(p['keys'])) or (not 1 <= len(p['keys']) <= (160 if plan['schema'] == 3 else 103 if plan['schema'] == 2 and p['id'] == 3 else 100)):
                raise ValueError('incomplete static market scope')
        keys = sorted({k for p in profiles for k in p['keys']})
        if len(keys) > {1: 512, 2: 513, 3: 3072}[plan['schema']]:
            raise ValueError('static closure exceeds configured budget')
    request = pb.SubscribeRequest(commitment=pb.PROCESSED)
    request.accounts['dependencies'].account.extend(keys)
    if plan:
        for p in profiles:
            address = vaults[p['id']]
            if address not in p['keys']:
                raise ValueError('missing vault state in market closure')
            f = request.transactions['vault-' + str(p['id'])]
            f.vote = False
            f.account_required.extend([address, VAULT_PROGRAM])
    request.slots['banks'].filter_by_commitment = False
    request.slots['banks'].interslot_updates = True
    return (request, {pubkey(k) for k in keys})

class OraclePreview:

    def __init__(self, keys, decode, socket):
        self.socket = socket
        self.indices = {decode(k): i for i, k in enumerate(keys)}
        self.clock = decode('SysvarC1ock11111111111111111111111111111111')
        self.price = decode('CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt')
        self.base = None
        self.writes = {}
        self.tip = None
        self.emitted = False
        self.ahead = {}

    def completed(self, thin, generation):
        if not self.base or self.base[1] != generation:
            self.ahead.clear()
            self.tip = None
            self.writes.clear()
        self.base = (thin, generation)
        if self.tip and self.tip[0] <= thin.bank[0]:
            self.tip = None
            self.writes.clear()
        held = self.ahead.pop(thin.bank[0] + 1, None)
        self.ahead.clear()
        if held:
            self.tip, self.writes, self.emitted = held
            self.emit(generation)

    def observe(self, ev, wire, generation):
        if not self.base or self.base[1] != generation:
            return
        base = self.base[0]
        bank = (ev.slot, ev.bank_id)
        key = ev.account.pubkey
        if key not in self.indices:
            return
        if bank[0] == base.bank[0] + 2:
            tip, writes, fork = self.ahead.setdefault(bank[0], (bank, {}, False))
            if fork or tip != bank:
                self.ahead[bank[0]] = (tip, {}, True)
            elif key not in writes or ev.account.write_version > writes[key][0]:
                writes[key] = (ev.account.write_version, wire)
            return
        if bank[0] != base.bank[0] + 1:
            return
        if self.tip != bank:
            if self.tip and self.tip[0] == bank[0]:
                self.emitted = True
                return
            self.tip = bank
            self.writes.clear()
            self.emitted = False
        if self.emitted:
            return
        old = self.writes.get(key)
        if old and ev.account.write_version <= old[0]:
            return
        self.writes[key] = (ev.account.write_version, wire)
        self.emit(generation)

    def emit(self, generation):
        if self.emitted:
            return
        bank = self.tip
        base = self.base[0]
        if self.clock not in self.writes or self.price not in self.writes:
            return
        self.emitted = True
        rows = list(base.rows)
        for k, (_, v) in self.writes.items():
            rows[self.indices[k]] = v
        clk, price = (rows[self.indices[self.clock]], rows[self.indices[self.price]])
        if len(clk) != 94 or len(price) != 302 or price[1:33] != base.rows[self.indices[self.price]][1:33] or (int.from_bytes(clk[46:54], 'little') != bank[0]) or (int.from_bytes(price[246:254], 'little') != bank[0]):
            return
        now = time.monotonic_ns()
        view = type(base)(bank, base.root, now, now, tuple(rows), base.registry)
        self.socket.generation = generation
        self.socket.sequence += 1
        self.socket.publish(self.socket.sequence, view)

class ReplayJournal:

    def __init__(self, root, session):
        self.root = root / 'replay-v1'
        self.session = session
        self.stop = threading.Event()
        self.jobs = queue.Queue(maxsize=8192)
        self.queued = self.done = self.drops = self.errors = self.seq = 0
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self._run, daemon=True, name='replay-writer')
        self.thread.start()

    def offer(self, kind, mono, value, size):
        with self.lock:
            self.seq += 1
            if size > 16 * 1024 ** 2 or size + self.queued - self.done > 32 * 1024 ** 2:
                self.drops += 1
                return
            try:
                self.jobs.put_nowait((self.seq, kind, mono, value, size))
                self.queued += size
            except queue.Full:
                self.drops += 1

    def observe(self, msg, mono, index):
        kind = msg.WhichOneof('update_oneof')
        if kind in ('account', 'slot', 'block_meta'):
            self.offer(kind, mono, (msg, index), msg.ByteSize() + 256)

    def _run(self):
        import gzip, base64, shutil, re
        try:
            os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
        except (AttributeError, OSError):
            pass
        path = None
        opened = written = last = 0
        batch = bytearray()
        while not self.stop.is_set() or not self.jobs.empty() or batch:
            try:
                job = self.jobs.get(timeout=0.25)
            except queue.Empty:
                job = None
            if job:
                seq, kind, mono, value, size = job
                try:
                    r = dict(seq=seq, mono=str(mono), kind=kind, session=self.session)
                    if kind == 'bootstrap':
                        r['root'], body = value
                    elif kind == 'hint':
                        r['origin'] = value
                        body = None
                    else:
                        msg, r['routeIndex'] = value
                        body = msg.SerializeToString()
                    if body is not None:
                        r['data'] = base64.b64encode(body).decode('ascii')
                    batch.extend(json.dumps(r, separators=(',', ':')).encode() + b'\n')
                except Exception:
                    self.errors += 1
                finally:
                    self.done += size
            now = time.monotonic()
            if not batch or (now - last < 2 and len(batch) < 4 * 1024 ** 2 and (not self.stop.is_set())):
                continue
            try:
                root = self.root
                root.mkdir(mode=448, exist_ok=True)
                if root.is_symlink() or root.stat().st_mode & 63:
                    raise ValueError('private replay directory required')
                if not path or now - opened > 60 or written >= 32 * 1024 ** 2:
                    path = root / (str(time.time_ns()) + '-' + self.session + '.jsonl.gz')
                    written = 0
                    opened = now
                block = gzip.compress(bytes(batch), compresslevel=1, mtime=0)
                files = sorted((f for f in root.iterdir() if re.fullmatch('[0-9]{19}-[a-zA-Z0-9-]+\\.jsonl\\.gz', f.name) and (not f.is_symlink()) and f.is_file()))
                total = sum((f.stat().st_size for f in files))
                free = shutil.disk_usage(root).free
                for f in files:
                    if total + len(block) <= 256 * 1024 ** 2 and free - len(block) >= 2 * 1024 ** 3 + 16777216:
                        break
                    if f == path:
                        continue
                    size = f.stat().st_size
                    f.unlink()
                    total -= size
                    free += size
                if total + len(block) > 256 * 1024 ** 2 or free - len(block) < 2 * 1024 ** 3 + 16777216:
                    raise OSError('replay reserve')
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 384)
                with os.fdopen(fd, 'ab') as f:
                    f.write(block)
                written += len(block)
            except Exception:
                self.errors += 1
                path = None
                written = 0
            try:
                tmp = self.root / ('.status-' + self.session)
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 384)
                with os.fdopen(fd, 'w') as f:
                    json.dump(dict(schema=1, session=self.session, at=time.time_ns() // 1000000, through=seq, errors=self.errors, drops=self.drops, bytes=written), f)
                tmp.replace(self.root / 'status.json')
            except Exception:
                self.errors += 1
            batch.clear()
            last = now

    def close(self):
        self.stop.set()
        self.thread.join(timeout=2)

class FillJournal:

    def __init__(self, socket_path, coverage):
        self.path = Path(str(socket_path) + '.fills')
        self.coverage = coverage
        self.jobs = queue.Queue(maxsize=128)
        self.stop = threading.Event()
        self.dropped = 0
        self.thread = threading.Thread(target=self._run, daemon=True, name='processed-fills')
        self.thread.start()

    def observe(self, msg, at):
        tx = msg.transaction.transaction
        if not tx.HasField('meta') or tx.meta.HasField('err') or len(tx.signature) != 64 or (not any((s.startswith('Program log: Instruction: Liquidate') for s in tx.meta.log_messages))):
            return
        try:
            self.jobs.put_nowait((msg, at))
        except queue.Full:
            self.dropped += 1

    def _replace(self, rows):
        import tempfile
        with tempfile.NamedTemporaryFile(dir=self.path.parent, mode='w', delete=False) as f:
            name = f.name
            try:
                json.dump(dict(rows=rows, dropped=self.dropped), f, separators=(',', ':'))
                f.close()
                os.replace(name, self.path)
            finally:
                Path(name).unlink(missing_ok=True)

    def _run(self):
        rows = []
        try:
            if self.path.exists() and self.path.stat().st_size <= 4194304:
                old = json.loads(self.path.read_bytes())
                rows = old['rows'][-128:] if isinstance(old.get('rows'), list) else []
            self._replace(rows)
        except (OSError, ValueError, AttributeError):
            self.dropped += 1
        while not self.stop.is_set() or not self.jobs.empty():
            try:
                msg, at = self.jobs.get(timeout=0.25)
            except queue.Empty:
                continue
            try:
                tx = msg.transaction.transaction
                vaults = self.coverage.transaction_markets(tx)
                if not vaults:
                    continue
                logs = [s for s in tx.meta.log_messages if s.startswith('Program ') and (not s.startswith(('Program log:', 'Program return:'))) and (' consumed ' not in s)]
                item = dict(hex=tx.signature.hex(), payer=address_text(tx.transaction.message.account_keys[0]), at=at // 1000000, slot=msg.transaction.slot, failed=False, vaults=vaults, logs=logs)
                rows = [r for r in rows if r['hex'] != item['hex']][-127:] + [item]
                self._replace(rows)
            except (KeyError, TypeError, IndexError, OSError, ValueError):
                self.dropped += 1

    def close(self):
        self.stop.set()
        self.thread.join(timeout=2)

class Observation:

    def __init__(self, keys, coverage=None):
        self.keys = keys
        self.coverage = coverage
        self.seen = set()
        self.versions = {}
        self.finalized_slot = -1
        self.counts = dict(accounts=0, duplicates=0, olderWrites=0, missingBankIdentity=0, deletions=0, deadBanks=0, slots=0, conflicts=0)
        self.bytes = 0
        self.transactions = []
        self.omitted_transactions = 0

    def update(self, msg, received_ns=None):
        self.bytes += msg.ByteSize()
        variant = msg.WhichOneof('update_oneof')
        if variant == 'transaction':
            tx = msg.transaction.transaction
            if not tx.HasField('meta') or len(tx.signature) != 64:
                raise ValueError('incomplete transaction observation')
            if 'Program log: Instruction: Liquidate' not in tx.meta.log_messages:
                return
            if len(self.transactions) >= 128:
                self.omitted_transactions += 1
                return
            filters = list(msg.filters)
            if self.coverage and 'coverage-vaults' in filters:
                filters = [f'vault-{mid}' for mid in self.coverage.transaction_markets(tx)]
                if not filters:
                    raise ValueError('transaction outside configured vault scope')
            self.transactions.append(dict(slot=msg.transaction.slot, bank=msg.transaction.bank_id, index=tx.index, signatureHex=tx.signature.hex(), filters=filters, failed=tx.meta.HasField('err'), feeLamports=tx.meta.fee, commitment='processed', localReceiveMonoNs=received_ns, causalPrestate=None, verifiedPositiveFill=None))
            return
        if variant == 'slot':
            s = msg.slot
            self.counts['slots'] += 1
            if s.status == pb.SLOT_FINALIZED and s.slot > self.finalized_slot:
                self.finalized_slot = s.slot
                self.versions = {key: value for key, value in self.versions.items() if key[1] > s.slot}
            if s.status == pb.SLOT_DEAD:
                self.counts['deadBanks'] += 1
                if s.HasField('bank_id'):
                    self.versions = {key: value for key, value in self.versions.items() if key[1:] != (s.slot, s.bank_id)}
            return
        if variant != 'account':
            return
        ev = msg.account
        if self.coverage and ev.HasField('account') and (ev.account.pubkey in self.coverage.static_accounts):
            if len(ev.account.owner) != 32:
                raise ValueError('malformed monitoring account')
            self.counts['accounts'] += 1
            self.seen.add(ev.account.pubkey)
            return
        if ev.HasField('account') and ev.account.pubkey not in self.keys and self.coverage:
            if len(ev.account.pubkey) == 32 and self.coverage.accept_dynamic(ev.account, msg.filters):
                self.counts['accounts'] += 1
                return
        if not ev.HasField('account') or ev.account.pubkey not in self.keys or len(ev.account.owner) != 32:
            raise ValueError('malformed or unexpected account update')
        self.counts['accounts'] += 1
        self.seen.add(ev.account.pubkey)
        if not ev.HasField('bank_id'):
            self.counts['missingBankIdentity'] += 1
            return
        if ev.slot <= self.finalized_slot:
            self.counts['olderWrites'] += 1
            return
        key = (ev.account.pubkey, ev.slot, ev.bank_id)
        digest = hashlib.sha256(ev.account.SerializeToString(deterministic=True)).digest()
        previous = self.versions.get(key)
        if previous and previous[0] == ev.account.write_version:
            if previous[1] != digest:
                self.counts['conflicts'] += 1
                raise ValueError('conflicting account data at identical source version')
            self.counts['duplicates'] += 1
            return
        if previous and previous[0] > ev.account.write_version:
            self.counts['olderWrites'] += 1
            return
        if not ev.account.lamports:
            self.counts['deletions'] += 1
        self.versions[key] = (ev.account.write_version, digest)
        if len(self.versions) > 8192:
            raise ValueError('bounded version history full')

def run(state, market_file, token_file, session, seconds, engine=None, http_file=None, plan_file=None, publish_views=False, incremental_views=False, registry_file=None, role_file=None, actor_profile=None, upstream_trace=None, grpc_host='riptide.rpcpool.com', deshred_host=None, deshred_scope='oracle-vault', primary_socket=None, coverage_file=None):
    if primary_socket and (not (deshred_host and deshred_scope == 'trained' and publish_views and incremental_views and engine and plan_file and registry_file and role_file and actor_profile)):
        raise ValueError('Primary requires both feeds, the trained scope, native views and the enrolled actor')
    standing = seconds is None and bool(primary_socket)
    if not session.isascii() or not session.replace('-', '').isalnum() or len(session) > 64 or (not (standing or (isinstance(seconds, int) and 1 <= seconds <= (1800 if primary_socket else 900)))):
        raise ValueError('invalid bounded session')
    plan = json.loads(plan_file.read_text()) if plan_file else None
    endpoint = grpc_target(grpc_host)
    if deshred_host:
        grpc_target(deshred_host)
        if not upstream_trace and (not primary_socket):
            raise ValueError('deshred comparison requires a source-event trace')
    markets = json.loads(market_file.read_text())
    coverage = MarketCoverage(json.loads(coverage_file.read_bytes()), markets, pubkey) if coverage_file else None
    vaults = coverage.vaults if coverage else VAULTS
    request, keys = subscription(markets, plan, vaults)
    market_keys = list(request.accounts['dependencies'].account)
    registry = None
    if registry_file:
        from feed_mirror import DeploymentRegistry
        if not engine or not plan:
            raise ValueError('deployment registry requires native ten-market state')
        registry = DeploymentRegistry(registry_file, pubkey)
        if keys.intersection(registry.binary):
            raise ValueError('deployment header overlaps full market account')
        request.accounts['deployments'].account.extend(registry.keys)
        keys.update(registry.binary)
    if bool(engine) != bool(http_file):
        raise ValueError('supply both the mirror binary and the private HTTP reference')
    graph = closure = None
    if actor_profile and (not role_file):
        raise ValueError('actor profile requires graph roles')
    if role_file:
        from market_graph import MarketGraph, ClosureRequests
        if not incremental_views or not registry:
            raise ValueError('market roles require an incremental qualified registry')
        actors = ()
        if actor_profile:
            profile = json.loads(actor_profile.read_bytes())
            if set(profile) != {'schema', 'addresses'} or profile['schema'] != 'actual-actor-v1' or (not isinstance(profile['addresses'], list)):
                raise ValueError('invalid public actor profile')
            actors = tuple((pubkey(address) for address in profile['addresses']))
            expected_actors = 3 + len({m[k] for m in markets for k in ('col', 'debt')})
            if len(actors) != expected_actors or len(set(actors)) != expected_actors:
                raise ValueError('incomplete public actor profile')
        closure = ClosureRequests(state / 'graph-closure.sqlite', role_file, actors, [m['id'] for m in markets])
        if plan['schema'] == 3:
            closure.limit = min(closure.limit, 3136 - len(market_keys))
            if closure.limit < len(actors):
                raise ValueError('insufficient actor bootstrap space')
        extra = closure.bindings()
        graph = MarketGraph(role_file, plan_file, registry, pubkey, extra, actors, coverage)
        for key in graph.extra_keys:
            if key in keys:
                continue
            address = address_text(key)
            market_keys.append(address)
            request.accounts['dependencies'].account.append(address)
            keys.add(key)
    if len(market_keys) > (3136 if plan and plan['schema'] == 3 else 577):
        raise ValueError('bootstrap key capacity exceeded')
    native_keys = keys.copy()
    if coverage:
        coverage.subscribe(request, {address_text(k) for k in keys}, pubkey)
        keys.update(coverage.static_accounts)
    if engine:
        request.blocks_meta['lineage'].SetInParent()
    token = token_file.read_text().strip()
    if not token or not token.isascii() or any((c.isspace() for c in token)):
        raise ValueError('invalid token file')
    result = state / (session + '.json')
    if result.exists():
        raise ValueError('session already exists')
    opened = datetime.now(timezone.utc)
    month = opened.strftime('%Y-%m')
    if standing:
        boundary = (opened.replace(day=28) + timedelta(days=4)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        seconds = (boundary - opened).total_seconds()
    key = 'riptide-' + session
    with transaction(state / 'migration-budget.sqlite') as db:
        if not record(db, key, 'triton', 'reserve', 1000000, month):
            raise ValueError('attempt already reserved')
    meter = Observation(keys, coverage)
    requests = queue.Queue(maxsize=2)
    requests.put(request)
    stop = threading.Event()

    def commands():
        while not stop.is_set():
            try:
                yield requests.get(timeout=0.25)
            except queue.Empty:
                pass
    started = time.monotonic()
    reason = 'stream closed'
    error = False
    ingest_diagnostic = None
    fills = replay = None
    worker = bridge = snapshot = ingest = views = inputs = trace = deshred = early = lead = None
    try:
        if upstream_trace or primary_socket:
            trace_markets = list(coverage.markets.values()) if coverage else markets
            trace_plan = coverage.trace_plan(plan) if coverage else plan
            trace = UpstreamTrace(upstream_trace, trace_markets, pubkey, trace_plan, vaults, graph, coverage)
        if standing and os.getenv('PRIMARY_DECISION_TIMELINE') == '1':
            from timeline_sink import TimelineSink
            trace.sink = TimelineSink(state / 'timeline', session)
            trace.write(dict(kind='feed-start', session=session, monoNs=str(time.monotonic_ns()), unixNs=str(time.time_ns())))
        capture_timeline = bool(upstream_trace or (trace and trace.sink))
        if engine:
            from feed_mirror import Bridge, Native, Snapshot, OrderedIngest, ViewSocket, GraphInputSocket
            snapshot = Snapshot(http_file, pubkey)
            worker = Native(engine)
            bridge = Bridge(worker, snapshot, market_keys, pubkey, on_view=trace.view_complete if capture_timeline else None, incremental=incremental_views, registry=registry, graph=graph, on_account=trace.installed if capture_timeline else None)
            if trace:
                trace.bind_projection(bridge.encoded_keys)
            socket_path = primary_socket or state / (session + '.sock')
            if publish_views:
                views = ViewSocket(socket_path, bridge.keys, trace.sink.put if capture_timeline else None)
            if standing and primary_socket and views and (len(markets) == 28):
                if coverage:
                    fills = FillJournal(socket_path, coverage)
                try:
                    replay = ReplayJournal(state, session)
                    bridge.replay = replay
                    if trace:
                        trace.replay = replay
                except (RuntimeError, OSError):
                    replay = None
                health_keys = json.loads(Path(__file__).with_name('early-health-keys.json').read_bytes())
                indices = [bridge.keys.index(key) for key in health_keys]
                early = ViewSocket(Path(str(socket_path) + '.screen'), health_keys, commitment='screen-only')
                early.generation = views.generation
                lead = ViewSocket(Path(str(socket_path) + '.lead'), health_keys, commitment='screen-only')
                preview = OraclePreview(health_keys, pubkey, lead)
                previous_account = bridge.on_account

                def account_preview(ev, wire):
                    if previous_account:
                        previous_account(ev, wire)
                    try:
                        preview.observe(ev, wire, views.generation)
                    except Exception:
                        preview.base = None
                        print('oracle-preview dropped', file=__import__('sys').stderr, flush=True)
                bridge.on_account = account_preview
                last_bank = None

                def completed(view):
                    nonlocal last_bank
                    if last_bank != (views.generation, view.bank):
                        last_bank = (views.generation, view.bank)
                        early.generation = views.generation
                        early.sequence += 1
                        thin = type(view)(view.bank, view.root, view.ingress_ns, view.usable_ns, tuple((view.rows[i] for i in indices)), view.registry)
                        early.publish(early.sequence, thin)
                        try:
                            preview.completed(thin, views.generation)
                        except Exception:
                            preview.base = None
                            print('oracle-preview unavailable', flush=True)
                    if capture_timeline:
                        trace.view_complete(view)
                bridge.on_view = completed
            ingest = OrderedIngest(bridge, views)
            if graph and views:
                inputs = GraphInputSocket(Path(str(socket_path) + '.inputs'), ingest, closure)
        if deshred_host:
            from deshred_stream import DeshredFeed, select_routes
            from deshred_scope import PINNED_SCOPE, load_trained
            if deshred_scope not in ('oracle-vault', 'trained'):
                raise ValueError('unknown Deshred selection')
            parent_path = plan_file.parent.parent / 'reports/market-plan/network-prepared-markets.json' if plan_file else None
            training_parent = json.loads(parent_path.read_bytes()) if parent_path and parent_path.is_file() else None
            extra = load_trained(plan, training_parent=training_parent) if deshred_scope == 'trained' else set()
            routes = select_routes(trace, extra, ingest.indices if ingest else {})
            trace.write(dict(kind='deshred-scope', selection=deshred_scope, trainedScopeSha256=PINNED_SCOPE if extra else None, addresses=sorted((r.address for r in routes))))
            deshred = DeshredFeed(routes, trace, deshred_host, token, seconds)
            deshred.start()
            if primary_socket and (not deshred.ready.wait(20)):
                raise ValueError('Primary did not receive the managed Deshred stream')
        with grpc.secure_channel(endpoint, grpc.ssl_channel_credentials(), compression=grpc.Compression.Gzip, options=[('grpc.max_receive_message_length', MAX_RESPONSE), ('grpc.enable_retries', 0)]) as channel:
            call = service.GeyserStub(channel).Subscribe(commands(), metadata=(('x-token', token),), timeout=seconds)
            for msg in call:
                ingress_ns = time.monotonic_ns()
                if primary_socket and (deshred.status is not None or ingress_ns - deshred.last_receive_ns > 30000000000):
                    reason = 'managed Deshred stream interrupted'
                    error = True
                    call.cancel()
                    break
                receive_unix_ns = time.time_ns() if capture_timeline else None
                prepared = deshred.book.match(msg, ingress_ns) if deshred else None
                prepared_index = prepared.route.index if prepared else None
                if ingest and (not msg.HasField('account') or msg.account.account.pubkey in native_keys):
                    ingest.submit(msg, ingress_ns, prepared_index)
                    if replay:
                        replay.observe(msg, ingress_ns, prepared_index)
                if prepared:
                    deshred.book.record_match(msg, ingress_ns, prepared, consumed=prepared_index is not None)
                if deshred and deshred.status and (deshred.status != 'DEADLINE_EXCEEDED'):
                    reason = 'deshred ' + deshred.status
                    error = True
                    call.cancel()
                    break
                if capture_timeline:
                    trace.observe(msg, ingress_ns, receive_unix_ns)
                if fills and msg.HasField('transaction'):
                    fills.observe(msg, receive_unix_ns or time.time_ns())
                meter.update(msg, ingress_ns)
                if msg.HasField('ping') and requests.empty():
                    requests.put_nowait(pb.SubscribeRequest(ping=pb.SubscribeRequestPing(id=1)))
                if triton_cost(meter.bytes + (deshred.received_bytes if deshred else 0) + 2 * MAX_RESPONSE + (snapshot.bytes if snapshot else 0), snapshot.calls if snapshot else 0) >= 900000:
                    reason = 'estimated byte ceiling'
                    call.cancel()
                    break
                if standing and closure and closure.refresh_due(started, time.monotonic()):
                    reason = 'new market account bindings'
                    call.cancel()
                    break
            else:
                reason = 'early stream EOF'
                error = True
    except grpc.RpcError as e:
        reason = e.code().name
        error = e.code() != grpc.StatusCode.DEADLINE_EXCEEDED
    except (ValueError, KeyError, TypeError, OSError, RuntimeError, KeyboardInterrupt) as e:
        reason = type(e).__name__
        error = True
    finally:
        stop.set()
        deshred_receipt = deshred.close() if deshred else None
        if deshred_receipt and (deshred_receipt['status'] not in ('CANCELLED', 'DEADLINE_EXCEEDED') or not deshred.book.counts['preparedTransactions']):
            error = True
            reason = 'deshred ' + str(deshred_receipt['status']) + ' or no prepared hints'
        if inputs:
            inputs.close()
        if views:
            views.invalidate()
        if ingest:
            try:
                ingest.close()
            except RuntimeError:
                error = True
                reason = 'mirror ingestion failure'
                if ingest.failure:
                    from feed_mirror import mirror_diagnostic
                    ingest_diagnostic = mirror_diagnostic(ingest.failure)
        if fills:
            fills.close()
        if replay:
            replay.close()
        if lead:
            lead.close()
        if early:
            early.close()
        if views:
            views.close()
        if trace:
            trace.close()
        copy_counts = None
        if worker:
            try:
                if incremental_views and (not error):
                    counts = struct.unpack('<4Q', worker.send(18))
                    copy_counts = dict(zip(('accountInstalls', 'accountDataBytesCopied', 'unchangedRevisions', 'ignoredWrites'), counts, strict=True))
            except (ValueError, OSError, struct.error):
                error = True
                reason = 'native accounting unavailable'
            finally:
                worker.close()
        rpc_bytes = snapshot.bytes if snapshot else 0
        calls = snapshot.calls if snapshot else 0
        estimate = triton_cost(meter.bytes + (deshred.received_bytes if deshred else 0) + rpc_bytes, calls)
        observed = bool(meter.counts['accounts'] and meter.counts['slots'])
        usable_view = bool(bridge and bridge.views)
        if not error and (not observed or (engine and (not usable_view))):
            reason = 'observation ended without required account, slot or coherent mirror evidence'
            error = True
        receipt = dict(session=session, mode='filtered signer-free probe', durationSeconds=time.monotonic() - started, deshred=deshred_receipt, mirrorFailure=ingest_diagnostic, deshredScope=deshred_scope if deshred else None, deshredFilterKeys=len(deshred.book.routes) if deshred else 0, bootstrapRetries=getattr(snapshot, 'retries', []), reason=reason, receivedProtobufBytes=meter.bytes, estimatedMicroUsd=estimate, providerBilledMicroUsd=None, filterKeys=len(keys), distinctKeysSeen=len(meter.seen), counts=meter.counts, rpcCalls=calls, rpcResponseBytes=rpc_bytes, competition=meter.transactions, omittedCompetition=meter.omitted_transactions, finalizedMirrorViews=bridge.views if bridge else None, observedAccountAndSlot=observed, completedDescendantViews=bridge.completed_views if bridge else None, nativeCopyCounts=copy_counts, deploymentHeaderChecks=bridge.header_checks if bridge else None, marketNodeUpdates=graph.updates if graph else None, nativeProjectionMode='indexed-revisions' if incremental_views else 'full', nativeProjectionCounters=dict(bytes=bridge.projection.bytes_received, rowsReceived=bridge.projection.rows_received, rowsReused=bridge.projection.rows_reused) if bridge and bridge.projection else None, peakMirrorQueueBytes=ingest.peak_bytes if ingest else None, peakMirrorQueueAgeNs=ingest.peak_age_ns if ingest else None, worstLocalIngressToCompleteNs=bridge.worst_ready_ns if bridge and bridge.completed_views else None, passed=not error, meterCloseoutVersion=1, scope='market dependencies with acquired closure' if graph and graph.extra else 'static market dependencies' if plan else 'oracle dependencies', acquiredBindings=sum((a.bit_count() + d.bit_count() for _, a, d in graph.extra['rows'])) if graph and graph.extra else 0, monitoredMarketIds=sorted(coverage.markets) if coverage else sorted((m['id'] for m in markets)), executionGraphMarketIds=sorted((m['id'] for m in markets)) if graph else [], dynamicCoverageWrites={f'{mid}/{kind}': count for (mid, kind), count in coverage.dynamic_counts.items()} if coverage else {}, marketDependencyCounts={p['name']: len(p['keys']) for p in plan['markets']} if plan else {}, qualifiedCandidateCoverage=None, submissions=0)
        with result.open('x') as f:
            json.dump(receipt, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        with transaction(state / 'migration-budget.sqlite') as db:
            reconcile_meter(db, key, closed_meter_cost(receipt), hashlib.sha256(result.read_bytes()).hexdigest())
    return 1 if error else 0
if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--state', type=Path, required=True)
    p.add_argument('--markets', type=Path, required=True)
    p.add_argument('--token-file', type=Path, required=True)
    p.add_argument('--session', required=True)
    p.add_argument('--seconds', type=int, default=900)
    p.add_argument('--engine', type=Path)
    p.add_argument('--http-file', type=Path)
    p.add_argument('--plan', type=Path)
    p.add_argument('--coverage', type=Path)
    p.add_argument('--publish-views', action='store_true')
    p.add_argument('--incremental-views', action='store_true')
    p.add_argument('--deployment-registry', type=Path)
    p.add_argument('--market-roles', type=Path)
    p.add_argument('--actor-profile', type=Path)
    p.add_argument('--upstream-trace', type=Path, help='create a JSONL file with filtered source events and native view timings')
    p.add_argument('--grpc-host', default='riptide.rpcpool.com', help='Triton gRPC host only; supply private credentials via --token-file')
    p.add_argument('--deshred-host', help='Also prepare routes from SubscribeDeshred on this Triton TLS hostname')
    p.add_argument('--deshred-scope', choices=('oracle-vault', 'trained'), default='oracle-vault')
    a = p.parse_args()
    if a.incremental_views and (not a.engine):
        p.error('--incremental-views requires --engine')
    raise SystemExit(run(a.state, a.markets, a.token_file, a.session, a.seconds, a.engine, a.http_file, a.plan, a.publish_views, a.incremental_views, a.deployment_registry, a.market_roles, a.actor_profile, a.upstream_trace, a.grpc_host, a.deshred_host, a.deshred_scope, coverage_file=a.coverage))
