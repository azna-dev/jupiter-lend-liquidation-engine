from collections import Counter, OrderedDict
from dataclasses import dataclass
import queue
import threading
import time
import grpc
import geyser_pb2 as pb
import geyser_pb2_grpc as service
from upstream_trace import grpc_target, producer_time
from deshred_scope import MAX_FILTER

@dataclass(frozen=True)
class Route:
    key: bytes
    address: str
    markets: tuple
    index: int | None

def select_routes(trace, trained, indices):
    routes = [Route(key, address, tuple(markets), indices.get(key)) for key, (address, markets) in trace.targets.items() if trace.classes[key] in ('oracle', 'vault-state') or address in trained]
    if not 1 <= len(routes) <= MAX_FILTER or not trained.issubset({r.address for r in routes}):
        raise ValueError('invalid oracle/vault deshred subscription scope')
    return routes

@dataclass(frozen=True)
class Preparation:
    route: Route
    origin: dict

def writable_keys(info):
    tx = info.transaction
    signature = bytes(info.signature)
    if len(signature) != 64 or not tx.signatures or tx.signatures[0] != signature or (not tx.HasField('message')) or (not tx.message.HasField('header')):
        raise ValueError('unbound deshred transaction')
    keys = tx.message.account_keys
    h = tx.message.header
    signed = h.num_required_signatures
    if not 1 <= signed == len(tx.signatures) <= len(keys) or h.num_readonly_signed_accounts >= signed or h.num_readonly_unsigned_accounts > len(keys) - signed:
        raise ValueError('invalid deshred message header')
    return (*keys[:signed - h.num_readonly_signed_accounts], *keys[signed:len(keys) - h.num_readonly_unsigned_accounts], *info.loaded_writable_addresses)

class DeshredRoutes:

    def __init__(self, routes, trace, capacity=4096):
        self.routes = {route.key: route for route in routes}
        self.trace = trace
        self.pending = OrderedDict()
        self.capacity = capacity
        self.counts = Counter()
        self.bank_by_slot = {}
        self.rejected_slots = set()
        self.finalized_slot = -1
        self.lock = threading.Lock()

    def prepare(self, msg, recv_mono, recv_unix):
        if msg.WhichOneof('update_oneof') != 'deshred_transaction':
            return
        start = time.monotonic_ns()
        update = msg.deshred_transaction
        info = update.transaction
        if info.is_vote:
            return
        routes = {key: self.routes[key] for key in writable_keys(info) if key in self.routes}
        if not routes:
            self.counts['readOnlyOrUnrelated'] += 1
            return
        key = (update.slot, bytes(info.signature))
        origin = dict(slot=update.slot, signatureHex=info.signature.hex(), providerCreatedUnixNs=producer_time(msg), localReceiveMonoNs=str(recv_mono), localReceiveUnixNs=str(recv_unix), prepareStartMonoNs=str(start))
        plans = {k: Preparation(r, origin) for k, r in routes.items()}
        with self.lock:
            if key in self.pending:
                self.counts['duplicateHints'] += 1
                return
            origin['prepareDoneMonoNs'] = str(time.monotonic_ns())
            self.pending[key] = plans
            self.counts['preparedTransactions'] += 1
            if len(self.pending) > self.capacity:
                self.pending.popitem(last=False)
                self.counts['evictions'] += 1
        self.trace.write(dict(kind='deshred-hint', **origin, accounts=sorted((r.address for r in routes.values())), markets=sorted({m for r in routes.values() for m in r.markets})))

    def match(self, msg, received):
        if msg.HasField('slot'):
            slot = msg.slot
            if slot.status == pb.SLOT_DEAD:
                self.rejected_slots.add(slot.slot)
            if slot.status == pb.SLOT_FINALIZED and slot.slot > self.finalized_slot:
                self.finalized_slot = slot.slot
                self.bank_by_slot = {s: b for s, b in self.bank_by_slot.items() if s > slot.slot}
                self.rejected_slots = {s for s in self.rejected_slots if s > slot.slot}
            return None
        if msg.HasField('block_meta') or (msg.HasField('account') and msg.account.HasField('bank_id')):
            bank = msg.block_meta if msg.HasField('block_meta') else msg.account
            if bank.slot > self.finalized_slot and self.bank_by_slot.setdefault(bank.slot, bank.bank_id) != bank.bank_id:
                self.rejected_slots.add(bank.slot)
            if len(self.bank_by_slot) > 128 or len(self.rejected_slots) > 128:
                raise ValueError('unbounded deshred lineage')
        if not msg.HasField('account'):
            return None
        a = msg.account
        if a.slot <= self.finalized_slot or a.slot in self.rejected_slots:
            return None
        if a.is_startup or not a.HasField('bank_id') or (not a.HasField('account')):
            return None
        if len(a.account.txn_signature) != 64 or len(a.account.owner) != 32:
            return None
        with self.lock:
            match = self.pending.get((a.slot, bytes(a.account.txn_signature)), {}).get(a.account.pubkey)
        if match and int(match.origin['prepareDoneMonoNs']) <= received and (0 <= received - int(match.origin['localReceiveMonoNs']) <= 10000000000):
            return match
        return None

    def record_match(self, msg, received, match, consumed):
        self.counts['consumedMatches' if consumed else 'observedMatches'] += 1
        a = msg.account
        self.trace.write(dict(kind='deshred-match' if consumed else 'deshred-observed-match', **match.origin, consumed=consumed, account=match.route.address, markets=list(match.route.markets), bankId=str(a.bank_id), writeVersion=str(a.account.write_version), accountReceiveMonoNs=str(received)))

class DeshredFeed:

    def __init__(self, routes, trace, host, token, seconds):
        endpoint = grpc_target(host)
        self.book = DeshredRoutes(routes, trace)
        self.host, self.token, self.seconds = (host, token, seconds)
        self.stop = threading.Event()
        self.pings = queue.Queue(maxsize=1)
        self.status = None
        self.received_bytes = 0
        self.ready = threading.Event()
        self.last_receive_ns = 0
        self.thread = threading.Thread(target=self._run, name='deshred-reader')
        self.channel = grpc.secure_channel(endpoint, grpc.ssl_channel_credentials(), options=[('grpc.max_receive_message_length', 4 << 20), ('grpc.enable_retries', 0)])

    def start(self):
        self.thread.start()

    def _requests(self):
        req = pb.SubscribeDeshredRequest()
        keys = sorted((r.address for r in self.book.routes.values()))
        if not 1 <= len(keys) <= MAX_FILTER:
            raise ValueError('deshred subscription capacity exceeded')
        for offset in range(0, len(keys), 32):
            label = 'dependencies' if not offset else 'dependencies-' + str(offset // 32 + 1)
            filt = req.deshred_transactions[label]
            filt.vote = False
            filt.account_include.extend(keys[offset:offset + 32])
        yield req
        while not self.stop.is_set():
            try:
                yield self.pings.get(timeout=0.2)
            except queue.Empty:
                continue

    def _run(self):
        try:
            for msg in service.GeyserStub(self.channel).SubscribeDeshred(self._requests(), metadata=(('x-token', self.token),), timeout=self.seconds):
                mono = time.monotonic_ns()
                wall = time.time_ns()
                self.received_bytes += msg.ByteSize()
                if msg.HasField('ping') and self.pings.empty():
                    self.pings.put_nowait(pb.SubscribeDeshredRequest(ping=pb.SubscribeRequestPing(id=1)))
                self.book.prepare(msg, mono, wall)
                self.last_receive_ns = mono
                self.ready.set()
            self.status = 'EARLY_EOF'
        except grpc.RpcError as exc:
            self.status = exc.code().name
        except Exception as exc:
            self.status = type(exc).__name__

    def close(self):
        self.stop.set()
        self.channel.close()
        self.thread.join()
        return dict(status=self.status, counts=dict(self.book.counts), receivedProtobufBytes=self.received_bytes)
