from release_digests import release_digest
import base64
import json
import hashlib
import struct
import subprocess
import time
import queue
import threading
import socketserver
import os
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, replace
import urllib.parse
import urllib.request
import urllib.error
import geyser_pb2 as pb
GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
MAX_FRAME = 4 << 20
BOOTSTRAP_HTTP_BATCH = 7
U64 = struct.Struct('<Q')
PAIR = struct.Struct('<QQ')

def account(owner, lamports, executable, data, rent_epoch=None):
    if not lamports:
        return b'\x00'
    if len(owner) != 32 or not isinstance(executable, bool):
        raise ValueError('invalid account row')
    return b'\x01' + owner + U64.pack(lamports) + bytes([executable]) + struct.pack('<I', len(data)) + data + (U64.pack(rent_epoch) if rent_epoch is not None else b'')

class NativeRejection(ValueError):

    def __init__(self, operation, reason):
        super().__init__('native mirror rejected bank evidence')
        self.operation = operation
        self.reason_hash = hashlib.sha256(reason).hexdigest()

class Native:

    def __init__(self, binary):
        self.worker = subprocess.Popen([str(binary.resolve(strict=True))], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.send(0)

    def send(self, op, *parts):
        body = b'\x01' + bytes([op]) + U64.pack(1) + b''.join(parts)
        if len(body) > MAX_FRAME:
            raise ValueError('mirror frame too large')
        self.worker.stdin.write(struct.pack('<I', len(body)) + body)
        self.worker.stdin.flush()
        n = self.worker.stdout.read(4)
        if len(n) != 4:
            raise ValueError('mirror stopped')
        size, = struct.unpack('<I', n)
        if not 0 < size <= MAX_FRAME + 1:
            raise ValueError('invalid mirror response')
        response = self.worker.stdout.read(size)
        if len(response) != size:
            raise ValueError('truncated native mirror response')
        if response[0]:
            raise NativeRejection(op, response[1:])
        return response[1:]

    def close(self):
        self.worker.stdin.close()
        try:
            self.worker.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.worker.kill()
            self.worker.wait()
        self.worker.stdout.close()

class BootstrapRpcError(ValueError):

    def __init__(self, codes):
        self.codes = tuple(sorted(set(codes)))
        super().__init__('bootstrap JSON-RPC error ' + ','.join(map(str, self.codes)))

class BootstrapHttpError(ValueError):

    def __init__(self, status):
        self.status = status
        super().__init__('bootstrap HTTP status ' + str(status))

def mirror_diagnostic(exc):
    frame = exc.__traceback__
    while frame and frame.tb_next:
        frame = frame.tb_next
    row = dict(type=type(exc).__name__)
    if frame:
        row.update(module=os.path.basename(frame.tb_frame.f_code.co_filename), function=frame.tb_frame.f_code.co_name, line=frame.tb_lineno)
    if isinstance(exc, BootstrapRpcError):
        row['rpcCodes'] = list(exc.codes)
    if isinstance(exc, BootstrapHttpError):
        row['httpStatus'] = exc.status
    if isinstance(exc, NativeRejection):
        row.update(operation=exc.operation, nativeReasonSha256=exc.reason_hash)
    return row

class Snapshot:

    def __init__(self, url_file, decode_key):
        self.url = url_file.read_text().strip()
        url = urllib.parse.urlsplit(self.url)
        if url.scheme != 'https' or url.username or url.password or (not url.hostname) or (not (url.hostname.endswith('.rpcpool.com') or url.hostname.endswith('.triton.one'))):
            raise ValueError('expected private Triton HTTPS URL from dashboard')
        self.decode = decode_key
        self.calls = 0
        self.max_calls = 8
        self.bytes = 0
        self.byte_lock = threading.Lock()

    def batch(self, calls):
        if not calls or self.calls + len(calls) > self.max_calls:
            raise ValueError('one bootstrap allowance spent')
        payload = [dict(jsonrpc='2.0', id=self.calls + i + 1, method=m, params=p) for i, (m, p) in enumerate(calls)]
        self.calls += len(calls)
        groups = [payload[i:i + BOOTSTRAP_HTTP_BATCH] for i in range(0, len(payload), BOOTSTRAP_HTTP_BATCH)]
        if len(groups) == 1:
            return self.post_group(groups[0])
        before = self.bytes
        with ThreadPoolExecutor(max_workers=min(5, len(groups))) as pool:
            replies = [result for group in pool.map(self.post_group, groups) for result in group]
        if self.bytes - before > MAX_FRAME:
            raise ValueError('oversize combined bootstrap response')
        return replies

    def post_group(self, payload):
        request = urllib.request.Request(self.url, data=json.dumps(payload if len(payload) > 1 else payload[0]).encode(), headers={'Content-Type': 'application/json'})

        class NoRedirect(urllib.request.HTTPRedirectHandler):

            def redirect_request(self, *args):
                return None
        try:
            with urllib.request.build_opener(NoRedirect).open(request, timeout=4) as r:
                body = r.read(MAX_FRAME + 1)
        except urllib.error.HTTPError as e:
            with e:
                size = len(e.read(MAX_FRAME + 1))
            with self.byte_lock:
                self.bytes += size
            raise BootstrapHttpError(e.code) from None
        except Exception:
            raise ValueError('bootstrap RPC unavailable') from None
        with self.byte_lock:
            self.bytes += len(body)
        if len(body) > MAX_FRAME:
            raise ValueError('oversize bootstrap response')
        response = json.loads(body)
        replies = [response] if len(payload) == 1 else response
        if not isinstance(replies, list) or len(replies) != len(payload):
            raise ValueError('invalid bootstrap batch')
        if any((not isinstance(r, dict) or type(r.get('id')) is not int for r in replies)) or {r['id'] for r in replies} != {p['id'] for p in payload}:
            raise ValueError('bootstrap reply ids differ from request')
        errors = [r['error'] for r in replies if r.get('error') is not None]
        if errors:
            if any((not isinstance(e, dict) or type(e.get('code')) is not int for e in errors)):
                raise ValueError('malformed bootstrap RPC error')
            raise BootstrapRpcError((e['code'] for e in errors))
        results = {r['id']: r['result'] for r in replies if isinstance(r, dict) and type(r.get('id')) is int and ('result' in r) and (not r.get('error'))}
        if set(results) != {p['id'] for p in payload}:
            raise ValueError('invalid bootstrap RPC result')
        return [results[p['id']] for p in payload]

    def fetch(self, keys, first_slot, header_keys=()):
        full = len(keys)
        keys = [*keys, *header_keys]
        if not 0 < full <= 3136 or len(header_keys) > 22 or len(set(keys)) != len(keys):
            raise ValueError('invalid snapshot scope')
        self.max_calls = 2 + (full + 99) // 100 + int(bool(header_keys))
        if self.batch([('getGenesisHash', [])]) != [GENESIS]:
            raise ValueError('unexpected cluster')
        chunks = [keys[i:min(i + 100, full)] for i in range(0, full, 100)]
        policy = dict(commitment='finalized', encoding='base64', minContextSlot=first_slot)
        calls = [('getMultipleAccounts', [chunk, policy]) for chunk in chunks]
        if header_keys:
            chunks.append(list(header_keys))
            calls.append(('getMultipleAccounts', [chunks[-1], dict(policy, dataSlice=dict(offset=0, length=45))]))
        self.retries = []
        for attempt in range(4):
            try:
                replies = self.batch(calls)
                if any((len(r['value']) != len(c) for r, c in zip(replies, chunks, strict=True))):
                    raise ValueError('bootstrap contains incomplete rows')
                slots = {r['context']['slot'] for r in replies}
                if len(slots) == 1:
                    break
                if attempt == 3:
                    raise ValueError('bootstrap chunks belong to different banks')
                retry_reason = 'mixed finalized chunk slots'
            except BootstrapRpcError as e:
                if e.codes != (-32016,) or attempt == 3:
                    raise
                retry_reason = 'minimum context slot pending'
            self.retries.append(retry_reason)
            self.max_calls += len(calls)
            time.sleep(0.04 * (attempt + 1))
        slot = slots.pop()
        if type(slot) is not int or slot < first_slot:
            raise ValueError('stale bootstrap bank')
        block, = self.batch([('getBlock', [slot, dict(commitment='finalized', transactionDetails='none', rewards=False, maxSupportedTransactionVersion=1)])])
        rows = []
        for key, v in zip(keys, (v for r in replies for v in r['value']), strict=True):
            data = b'\x00'
            if v is not None:
                if len(v['data']) != 2 or v['data'][1] != 'base64':
                    raise ValueError('unexpected account encoding')
                data = account(self.decode(v['owner']), v['lamports'], v['executable'], base64.b64decode(v['data'][0], validate=True), v['rentEpoch'])
            rows.append(self.decode(key) + data)
        return ((slot, block['blockhash']), struct.pack('<H', len(keys)) + b''.join(rows))

@dataclass(frozen=True)
class CompletedView:
    bank: tuple
    root: tuple
    ingress_ns: int
    usable_ns: int
    rows: bytes | tuple
    registry: str | None = None
    graph: str | None = None
    revisions: tuple = ()
    projection_parent: tuple | None = None
    closure: tuple = ()
    bank_links: tuple = ()

class DeploymentRegistry:

    def __init__(self, path, decode):
        raw = path.read_bytes()
        self.identity = hashlib.sha256(raw).hexdigest()
        spec = json.loads(raw)
        extended = spec.get('manifest') == release_digest('extendedFixture')
        if spec['schema'] != 1 or len(spec['accounts']) != (22 if extended else 20):
            raise ValueError('invalid registry')
        if extended and (not {'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'DoU57AYuPFu2QU514RktNPG22QhApEjnKxnBcu4BHDTY'}.issubset(spec['accounts'])):
            raise ValueError('missing Token-2022 loader headers')
        self.keys = list(spec['accounts'])
        self.binary = tuple((decode(k) for k in self.keys))
        self.expected = tuple(((decode(v['owner']), v['executable'], bytes.fromhex(v['prefix'])) for v in spec['accounts'].values()))

    def verify(self, rows):
        pos = 0
        for owner, executable, prefix in self.expected:
            if len(rows) - pos < 54 or rows[pos] != 1:
                raise ValueError('missing deployment header')
            size, = struct.unpack_from('<I', rows, pos + 42)
            if rows[pos + 1:pos + 33] != owner or rows[pos + 41] != int(executable) or size != len(prefix) or (rows[pos + 46:pos + 46 + size] != prefix):
                raise ValueError('changed deployment identity')
            pos += 54 + size
        if pos != len(rows):
            raise ValueError('incorrect deployment header extent')

class ProjectionReader:

    def __init__(self, count):
        self.count = count
        self.cursor = 0
        self.rows = ()
        self.bytes_received = 0
        self.rows_received = 0
        self.rows_reused = 0

    def accept(self, payload):
        if len(payload) < 11:
            raise ValueError('truncated native projection')
        delta, cursor, count = struct.unpack_from('<BQH', payload)
        if delta not in (0, 1) or cursor != self.cursor + 1 or count > self.count:
            raise ValueError('invalid native projection cursor or count')
        if delta:
            if len(self.rows) != self.count:
                raise ValueError('missing native projection base')
            rows = list(self.rows)
        else:
            if count != self.count:
                raise ValueError('incomplete native projection')
            rows = [None] * count
        pos = 11
        last = -1
        for _ in range(count):
            if pos + 3 > len(payload):
                raise ValueError('truncated native row')
            index, = struct.unpack_from('<H', payload, pos)
            if not last < index < self.count:
                raise ValueError('unordered native indices')
            last = index
            pos += 2
            begin = pos
            tag = payload[pos]
            if tag == 0:
                pos += 1
            elif tag == 1 and pos + 46 <= len(payload):
                length, = struct.unpack_from('<I', payload, pos + 42)
                pos += 54 + length
            else:
                raise ValueError('invalid native row encoding')
            if pos > len(payload):
                raise ValueError('truncated native account')
            rows[index] = payload[begin:pos]
        if pos != len(payload):
            raise ValueError('trailing native bytes')
        self.rows = tuple(rows)
        self.cursor = cursor
        self.bytes_received += len(payload)
        self.rows_received += count
        self.rows_reused += self.count - count
        return self.rows

class ViewSocket:

    def __init__(self, path, keys, trace=None, commitment='processed-complete'):
        self.trace = trace
        self.commitment = commitment
        self.generation = uuid.uuid4().hex
        self.keys = list(keys)
        self.state = None
        self.view = None
        self.base_sequence = 0
        self.pending = set()
        self.control = None
        self.last_base = 0
        self.last_rows = None
        self.last_full_ns = 0
        self.sequence = 0
        self.lock = threading.Condition()
        self.version = 0
        self.closed = False
        owner = self

        class Handler(socketserver.BaseRequestHandler):

            def handle(self):
                self.request.settimeout(0.25)
                delivered = -1
                installed = 0
                try:
                    while True:
                        with owner.lock:
                            owner.lock.wait_for(lambda: owner.closed or delivered != owner.version)
                            if owner.closed:
                                return
                            delivered, current = (owner.version, owner.state)
                            control, base = (owner.control, owner.base_sequence)
                            diagnostic_view, generation = (owner.view, owner.generation)
                        if control is not None:
                            if installed == base:
                                self.request.sendall(control)
                            else:
                                self.request.sendall(struct.pack('<I', 0))
                            continue
                        if current is None:
                            self.request.sendall(struct.pack('<I', 0))
                            continue
                        header, rows, ready, parent, patch = current
                        if installed == base:
                            self.request.sendall(ready)
                            continue
                        if patch is not None and installed == parent:
                            self.request.sendall(patch)
                            installed = base
                            owner.trace_delivery(diagnostic_view, base, generation)
                            continue
                        if isinstance(rows, tuple):
                            rows = b''.join(rows)
                        self.request.sendall(struct.pack('<II', len(header) + 4 + len(rows), len(header)))
                        self.request.sendall(header)
                        self.request.sendall(rows)
                        installed = base
                        owner.trace_delivery(diagnostic_view, base, generation)
                except OSError:
                    pass
        self.server = socketserver.UnixStreamServer(str(path), Handler)
        os.chmod(path, 384)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.05})
        self.thread.start()
        self.path = path

    def invalidate(self, bank=None, index=None, *, await_lineage=False):
        with self.lock:
            self.sequence += 1
            scoped = self.view is not None and self.view.bank == bank and (index is not None)
            resolving = self.view is not None and self.view.graph and await_lineage
            if scoped or resolving:
                if scoped:
                    self.pending.add(index)
                else:
                    self.pending.update(range(len(self.keys)))
                notice = json.dumps(dict(schema=2, kind='pending', generation=self.generation, base=self.base_sequence, sequence=self.sequence, indices=sorted(self.pending)), separators=(',', ':')).encode()
                self.control = struct.pack('<II', 4 + len(notice), len(notice)) + notice
            else:
                if self.view is not None:
                    self.generation = uuid.uuid4().hex
                    self.last_rows = None
                    self.last_base = 0
                self.view = None
                self.state = None
                self.control = None
                self.pending.clear()
            self.version += 1
            self.lock.notify_all()
            return self.sequence

    def trace_delivery(self, view, base, generation):
        if self.trace and view:
            self.trace(dict(kind='mirror-socket-sent', slot=view.bank[0], bankId=str(view.bank[1]), generation=generation, base=base, monoNs=str(time.monotonic_ns())))

    def publish(self, sequence, view, *, fences=()):
        with self.lock:
            if sequence == self.sequence:
                if self.view is not view:
                    self.base_sequence = sequence
                self.view = view
                self.pending = set(fences)
                self.control = None
                metadata = dict(schema=2, generation=self.generation, sequence=sequence, base=self.base_sequence, bank=list(map(str, view.bank)), root=list(map(str, view.root)), commitment=self.commitment, ingressNs=str(view.ingress_ns), usableNs=str(view.usable_ns))
                if view.registry:
                    metadata['registry'] = view.registry
                if view.graph:
                    metadata['graph'] = view.graph
                    metadata['revisions'] = view.revisions
                    if view.closure:
                        metadata['closure'] = view.closure
                    if view.projection_parent:
                        metadata['projectionParent'] = list(map(str, view.projection_parent))
                    if view.bank_links:
                        metadata['bankLinks'] = [[list(map(str, child)), list(map(str, parent))] for child, parent in view.bank_links]
                if fences:
                    metadata.update(schema=3, pendingIndices=sorted(fences))
                header = json.dumps(dict(metadata, keys=self.keys), separators=(',', ':')).encode()
                ack = dict(schema=2, kind='applied', generation=self.generation, base=self.base_sequence, sequence=sequence)
                if fences:
                    ack.update(schema=3, pendingIndices=sorted(fences))
                applied = json.dumps(ack, separators=(',', ':')).encode()
                parent, patch = (self.last_base, None)
                if self.base_sequence == parent and self.state is not None:
                    parent, patch = (None, None)
                elif time.monotonic_ns() - self.last_full_ns >= 60000000000:
                    self.last_full_ns = time.monotonic_ns()
                    parent = None
                elif isinstance(view.rows, tuple) and self.last_rows is not None:
                    changed = [i for i, row in enumerate(view.rows) if row is not self.last_rows[i]]
                    h = json.dumps(dict(metadata, kind='delta', parent=parent, indices=changed), separators=(',', ':')).encode()
                    body = b''.join((view.rows[i] for i in changed))
                    patch = struct.pack('<II', 4 + len(h) + len(body), len(h)) + h + body
                self.last_rows = view.rows if isinstance(view.rows, tuple) else None
                self.last_base = self.base_sequence
                self.state = (header, view.rows, struct.pack('<II', 4 + len(applied), len(applied)) + applied, parent, patch)
                self.version += 1
                self.lock.notify_all()
                return True
            return False

    def close(self):
        with self.lock:
            self.closed = True
            self.state = None
            self.lock.notify_all()
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.path.unlink(missing_ok=True)

@dataclass(frozen=True)
class ExternalInput:
    generation: str
    category: int
    market: int
    epoch: bytes
    version: int
    digest: bytes

    def validate(self):
        from coverage_scope import GRAPH_MARKETS
        if self.category not in (0, 1, 2, 4, 5) or (self.market != 0 and self.market not in GRAPH_MARKETS) or len(self.epoch) != 32 or (not any(self.epoch)) or (len(self.digest) != 32) or (not 0 < self.version < 2 ** 64):
            raise ValueError('invalid external graph observation')

class OrderedIngest:

    def __init__(self, bridge, views=None):
        self.bridge = bridge
        self.views = views
        self.trace = getattr(views, 'trace', None)
        self.last_trace = None
        self.indices = {key: i for i, key in enumerate(bridge.encoded_keys)}
        self.queue = queue.Queue(maxsize=128)
        self.lock = threading.Lock()
        self.bytes = 0
        self.peak_bytes = 0
        self.peak_age_ns = 0
        self.failure = None
        self.thread = threading.Thread(target=self.consume)
        self.thread.start()

    def submit(self, msg, received_ns, prepared_index=None):
        if msg.WhichOneof('update_oneof') not in ('account', 'block_meta', 'slot'):
            return
        if msg.HasField('slot') and msg.slot.status not in (pb.SLOT_DEAD, pb.SLOT_FINALIZED):
            return
        bank = index = None
        if msg.HasField('account'):
            a = msg.account
            if a.HasField('bank_id') and (not a.is_startup):
                bank = (a.slot, a.bank_id)
                if prepared_index is None:
                    index = self.indices.get(a.account.pubkey)
                else:
                    if not (0 <= prepared_index < len(self.bridge.encoded_keys) and self.bridge.encoded_keys[prepared_index] == a.account.pubkey):
                        raise ValueError('deshred route differs from native account index')
                    index = prepared_index
        lineage = bank is not None or msg.HasField('block_meta') or msg.HasField('slot')
        self.enqueue(msg, received_ns, msg.ByteSize(), bank, index, lineage)

    def submit_external(self, event):
        event.validate()
        receipt = Future()
        self.enqueue(event, time.monotonic_ns(), 128, None, None, True, receipt)
        return receipt

    def enqueue(self, msg, received_ns, size, bank, index, await_lineage, receipt=None):
        with self.lock:
            if self.failure:
                raise RuntimeError('mirror ingestion failed') from self.failure
            if isinstance(msg, ExternalInput) and (not self.views or self.views.generation != msg.generation):
                raise ValueError('stale external graph generation')
            if self.bytes + size > 8 * 1024 * 1024 or self.queue.full():
                if self.views:
                    self.views.invalidate()
                self.failure = ValueError('mirror ingestion overflow')
                raise self.failure
            sequence = self.views.invalidate(bank, index, await_lineage=await_lineage) if self.views else 0
            self.bytes += size
            self.peak_bytes = max(self.peak_bytes, self.bytes)
            self.queue.put_nowait((msg, received_ns, size, sequence, receipt))

    def consume(self):
        while True:
            item = self.queue.get()
            if item is None:
                return
            msg, received, size, sequence, receipt = item
            try:
                if self.failure is None:
                    self.peak_age_ns = max(self.peak_age_ns, time.monotonic_ns() - received)
                    if isinstance(msg, ExternalInput):
                        if self.views.generation == msg.generation:
                            self.bridge.external(msg)
                    else:
                        self.bridge.update(msg, received)
                    if self.views:
                        view = self.bridge.unambiguous_view()
                        fences = self.bridge.future_fences
                        if view and fences:
                            published = self.views.publish(sequence, view, fences=fences)
                        else:
                            published = self.views.publish(sequence, view) if view else False
                        if self.trace and (candidate := self.bridge.last_view):
                            outcome = 'published' if published else 'superseded-sequence' if view else self.bridge.view_gate
                            blocker = self.bridge.blocking_bank
                            identity = (candidate.bank, outcome, blocker)
                            if identity != self.last_trace:
                                self.last_trace = identity
                                self.trace(dict(kind='mirror-publication', slot=candidate.bank[0], bankId=str(candidate.bank[1]), generation=self.views.generation, sequence=sequence, outcome=outcome, blockingBank=blocker, root=self.bridge.root, writerSequence=self.views.sequence, pendingCount=len(fences), monoNs=str(time.monotonic_ns())))
                if receipt is not None:
                    if self.failure or self.views.generation != msg.generation:
                        receipt.set_exception(ValueError('external graph generation unavailable'))
                    else:
                        receipt.set_result(sequence)
            except Exception as exc:
                with self.lock:
                    self.failure = exc
                    if self.views:
                        self.views.invalidate()
                if receipt is not None and (not receipt.done()):
                    receipt.set_exception(exc)
            finally:
                with self.lock:
                    self.bytes -= size

    def close(self):
        self.queue.put(None)
        self.thread.join()
        if self.failure:
            raise RuntimeError('mirror ingestion failed') from self.failure

class GraphInputSocket:
    frame = struct.Struct('<16sBB32sQ32s')

    def __init__(self, path, ingest, closure=None):
        self.path = path

        class Handler(socketserver.BaseRequestHandler):

            def handle(self):
                try:
                    deadline = time.monotonic() + 1
                    frame = bytearray()
                    while len(frame) < GraphInputSocket.frame.size:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            return
                        self.request.settimeout(remaining)
                        chunk = self.request.recv(GraphInputSocket.frame.size - len(frame))
                        if not chunk:
                            return
                        frame.extend(chunk)
                    generation, *fields = GraphInputSocket.frame.unpack(frame)
                    event = ExternalInput(generation.hex(), *fields)
                    if event.category == 6:
                        if closure is None or ingest.views.generation != event.generation or event.version != 1:
                            return
                        if event.digest in ingest.bridge.registry.binary:
                            return
                        closure.request(event.market, event.digest)
                        seq = 1
                    else:
                        seq = ingest.submit_external(event).result(timeout=2)
                    self.request.sendall(U64.pack(seq))
                except (OSError, ValueError, RuntimeError, TimeoutError):
                    return
        self.server = socketserver.UnixStreamServer(str(path), Handler, bind_and_activate=False)
        try:
            self.server.server_bind()
            os.chmod(path, 384)
            self.server.server_activate()
        except BaseException:
            self.server.server_close()
            raise
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.05})
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()
        self.path.unlink(missing_ok=True)

class Bridge:

    def __init__(self, native, bootstrap, keys, decode, on_view=None, incremental=False, registry=None, graph=None, on_account=None):
        self.native, self.bootstrap, self.keys, self.decode = (native, bootstrap, keys, decode)
        self.first = None
        self.root = None
        self.finalized_links = ()
        self.pending = None
        self.banks = {}
        self.parents = {}
        self.linked = set()
        self.hashes = {}
        self.views = 0
        self.completed_views = 0
        self.dead = set()
        self.published = set()
        self.ingress = {}
        self.on_view = on_view
        self.on_account = on_account
        self.last_view = None
        self.worst_ready_ns = 0
        self.encoded_keys = tuple((decode(k) for k in keys))
        self.registry = registry
        self.key_indices = {key: i for i, key in enumerate(self.encoded_keys)}
        self.future_writes = {}
        self.future_fences = ()
        self.export_keys = self.encoded_keys + (registry.binary if registry else ())
        self.projection = ProjectionReader(len(self.export_keys)) if incremental else None
        self.export_bank = None
        self.verified_headers = None
        self.header_checks = 0
        self.graph = graph
        self.authorities = set()
        self.external_changes = {}
        if graph:
            if not incremental or registry is None:
                raise ValueError('graph requires qualified incremental projection')
            self.native.send(19, graph.frame)
            authority = bytes((3, 0)) + os.urandom(32)
            self.native.send(21, authority)
            self.native.send(22, authority, U64.pack(1), bytes.fromhex(registry.identity))

    def external(self, event):
        if not self.graph:
            raise ValueError('graph unavailable')
        scope = (event.category, event.market)
        authority = bytes(scope) + event.epoch
        if scope not in self.authorities:
            if event.version != 1:
                raise ValueError('missing initial authority observation')
            self.native.send(21, authority)
            self.authorities.add(scope)
        changed = self.native.send(22, authority, U64.pack(event.version), event.digest)
        if changed == bytes(1):
            return
        if changed != bytes([1]):
            raise ValueError('invalid external observation receipt')
        key = f'{event.category}/{event.market}'
        self.external_changes[key] = self.external_changes.get(key, 0) + 1
        view = self.unambiguous_view()
        if view is None or view.bank != self.export_bank or view.bank[0] <= self.root[0]:
            self.last_view = None
            return
        packet = self.native.send(20, PAIR.pack(*view.bank), U64.pack(self.projection.cursor), *self.export_keys)
        payload, revisions = self.graph.read(packet)
        if payload[0] != 1 or payload[9:11] != bytes(2):
            raise ValueError('external input changed bank projection')
        self.projection.accept(payload)
        self.last_view = replace(view, revisions=revisions, projection_parent=view.bank)
        if self.on_view:
            self.on_view(self.last_view)

    def descends(self, bank):
        while bank != self.root:
            if bank in self.dead or bank not in self.linked:
                return False
            parent = self.banks.get(self.parents.get(bank))
            if parent is None or parent[0] >= bank[0]:
                return False
            bank = parent
        return self.root is not None

    def recent_bank_links(self, bank):
        links = []
        for _ in range(16):
            if bank == self.root:
                return tuple(links) + self.finalized_links[:16 - len(links)]
            if bank in self.dead or bank not in self.linked:
                return ()
            parent = self.banks.get(self.parents.get(bank))
            if parent is None or parent in self.dead or parent[0] >= bank[0]:
                return ()
            links.append((bank, parent))
            bank = parent
        return tuple(links)

    def publish_complete(self):
        if self.root is None:
            return
        if self.last_view and (not self.descends(self.last_view.bank)):
            self.last_view = None
        for bank in self.parents:
            if bank[0] <= self.root[0] or bank in self.published or (not self.descends(bank)):
                continue
            revisions = ()
            projection_parent = None
            if self.projection:
                payload = self.native.send(20 if self.graph else 17, PAIR.pack(*bank), U64.pack(self.projection.cursor), *self.export_keys)
                if self.graph:
                    payload, revisions = self.graph.read(payload)
                all_rows = self.projection.accept(payload)
                if payload[0] == 1:
                    projection_parent = self.export_bank
                self.export_bank = bank
                data = all_rows[:len(self.keys)]
                if self.registry:
                    headers = all_rows[len(self.keys):]
                    if self.verified_headers is None or any((old is not new for old, new in zip(self.verified_headers, headers, strict=True))):
                        self.registry.verify(b''.join(headers))
                        self.verified_headers = headers
                        self.header_checks += 1
            else:
                if self.registry:
                    self.registry.verify(self.native.send(16, PAIR.pack(*bank), *self.registry.binary))
                    self.header_checks += 1
                data = self.native.send(16, PAIR.pack(*bank), *self.encoded_keys)
            view = CompletedView(bank, self.root, self.ingress[bank], time.monotonic_ns(), data, self.registry.identity if self.registry else None, self.graph.identity if self.graph else None, revisions, projection_parent, self.graph.extra if self.graph else (), self.recent_bank_links(bank) if self.graph else ())
            self.published.add(bank)
            self.completed_views += 1
            self.worst_ready_ns = max(self.worst_ready_ns, view.usable_ns - view.ingress_ns)
            self.last_view = view
            if self.on_view:
                self.on_view(view)

    def unambiguous_view(self):
        v = self.last_view
        self.blocking_bank = None
        self.future_fences = ()
        if v is None or self.root is None:
            self.view_gate = 'awaiting-complete-view' if v is None else 'awaiting-root'
            return None
        if v.bank[0] <= self.root[0]:
            self.view_gate = 'view-at-or-behind-root'
            self.blocking_bank = self.root
            return None
        if not self.descends(v.bank):
            self.view_gate = 'unproven-ancestry'
            self.blocking_bank = self.root
            return None
        chain = {self.root}
        bank = v.bank
        while bank != self.root:
            chain.add(bank)
            bank = self.banks[self.parents[bank]]
        ahead = None
        for bank in self.ingress:
            if bank[0] <= self.root[0] or bank in chain or bank in self.dead:
                continue
            writes = self.future_writes.get(bank)
            if v.graph and ahead is None and (bank[0] == v.bank[0] + 1) and (bank not in self.parents) and writes and (None not in writes):
                ahead = bank
                continue
            self.view_gate = 'observed-bank-outside-view-ancestry'
            self.blocking_bank = bank
            return None
        if ahead is not None:
            self.future_fences = tuple(self.future_writes[ahead])
        self.view_gate = 'ready'
        return v

    def update(self, msg, ingress_ns=None):
        if ingress_ns is None:
            ingress_ns = time.monotonic_ns()
        kind = msg.WhichOneof('update_oneof')
        if kind == 'account':
            ev = msg.account
            if not ev.HasField('bank_id') or ev.is_startup:
                raise ValueError('missing live source bank identity')
            a = ev.account
            self.ingress.setdefault((ev.slot, ev.bank_id), ingress_ns)
            self.future_writes.setdefault((ev.slot, ev.bank_id), set()).add(self.key_indices.get(a.pubkey))
            data = a.data[:45] if self.registry and a.pubkey in self.registry.binary else a.data
            wire = account(a.owner, a.lamports, a.executable, data, a.rent_epoch)
            self.native.send(15, PAIR.pack(ev.slot, ev.bank_id), a.pubkey, U64.pack(a.write_version), wire)
            if self.on_account:
                self.on_account(ev, wire)
        elif kind == 'block_meta':
            b = msg.block_meta
            key = (b.slot, b.blockhash)
            bank = (b.slot, b.bank_id)
            self.ingress.setdefault(bank, ingress_ns)
            if self.banks.get(key, bank) != bank or self.hashes.get(bank, b.blockhash) != b.blockhash:
                raise ValueError('conflicting block identity')
            self.banks[key] = bank
            self.hashes[bank] = b.blockhash
            parent = (b.parent_slot, b.parent_blockhash)
            if self.parents.get(bank, parent) != parent:
                raise ValueError('conflicting ancestry')
            self.parents[bank] = parent
            for child, p in self.parents.items():
                if child not in self.linked and p in self.banks:
                    self.native.send(5, PAIR.pack(*child), PAIR.pack(*self.banks[p]))
                    self.linked.add(child)
            self.native.send(7, PAIR.pack(*bank))
            if self.first is None:
                self.first = b.slot
        elif kind == 'slot':
            s = msg.slot
            if s.status == pb.SLOT_DEAD:
                if not s.HasField('bank_id'):
                    raise ValueError('ambiguous dead bank')
                dead_bank = (s.slot, s.bank_id)
                if any((dead_bank in edge for edge in self.finalized_links)):
                    raise ValueError('dead bank contradicts retained finalized ancestry')
                self.native.send(8, PAIR.pack(*dead_bank))
                self.dead.add(dead_bank)
            if s.status == pb.SLOT_FINALIZED and self.first is not None and (s.slot >= self.first):
                if self.root is None and self.pending is None:
                    self.pending = self.bootstrap.fetch(self.keys, self.first, self.registry.keys) if self.registry else self.bootstrap.fetch(self.keys, self.first)
                    if getattr(self, 'replay', None):
                        self.replay.offer('bootstrap', time.monotonic_ns(), self.pending, len(self.pending[1]) + 256)
                elif self.root is not None and s.slot >= self.root[0]:
                    if not s.HasField('bank_id'):
                        raise ValueError('missing finalized bank identity')
                    next_root = (s.slot, s.bank_id)
                    if next_root != self.root and (not self.descends(next_root)):
                        raise ValueError('unproven finalized bank ancestry')
                    if next_root != self.root:
                        finalized_links = self.recent_bank_links(next_root) if self.graph else ()
                        self.native.send(9, PAIR.pack(*next_root))
                        self.finalized_links = finalized_links
                        self.root = next_root
                        if self.last_view and self.last_view.bank[0] > s.slot:
                            self.last_view = replace(self.last_view, root=next_root, projection_parent=self.last_view.bank)
                        if not self.projection:
                            self.native.send(10, PAIR.pack(*next_root), *self.encoded_keys)
                        self.views += 1
                        self.banks = {k: v for k, v in self.banks.items() if k[0] >= s.slot}
                        self.hashes = {k: v for k, v in self.hashes.items() if k[0] >= s.slot}
                        self.parents = {k: v for k, v in self.parents.items() if k[0] > s.slot}
                        self.linked = {k for k in self.linked if k[0] > s.slot}
                        self.published = {k for k in self.published if k[0] > s.slot}
                        self.dead = {k for k in self.dead if k[0] > s.slot}
                        self.ingress = {k: v for k, v in self.ingress.items() if k[0] > s.slot}
                        self.future_writes = {k: v for k, v in self.future_writes.items() if k[0] > s.slot}
        if self.pending and self.pending[0] in self.banks:
            key, rows = self.pending
            self.root = self.banks[key]
            self.native.send(14, PAIR.pack(*self.root), rows)
            self.pending = None
        if max(len(self.banks), len(self.ingress), len(self.dead)) > 128:
            raise ValueError('bootstrap or finalized root did not progress')
        if kind in ('block_meta', 'slot'):
            self.publish_complete()
