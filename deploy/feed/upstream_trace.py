from collections import OrderedDict
import hashlib
import json
import re
import threading
import time
import geyser_pb2 as pb

def grpc_target(host):
    if not re.fullmatch('(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:rpcpool\\.com|triton\\.one)(?::443)?', host):
        raise ValueError('expected a Triton gRPC hostname with optional port 443')
    return host if host.endswith(':443') else host + ':443'

def producer_time(msg):
    if not msg.HasField('created_at'):
        return None
    stamp = msg.created_at
    if stamp.seconds <= 0 or not 0 <= stamp.nanos < 1000000000:
        return None
    return str(stamp.seconds * 1000000000 + stamp.nanos)

class UpstreamTrace:

    def __init__(self, path, markets, decode, plan=None, vaults=None, graph=None, coverage=None):
        self.coverage = coverage
        mapping = {}
        self.classes = {}
        self.indices = {}
        self.pending = OrderedDict()
        self.pending_count = 0

        def bind(key, address, mid, kind):
            if address.startswith('Sysvar'):
                return
            if key not in mapping:
                mapping[key] = (address, set())
            mapping[key][1].add(mid)
            self.classes.setdefault(key, kind)
        for market in markets:
            for address in {market['oracle'], *(s['address'] for s in market['sources'])}:
                bind(decode(address), address, market['id'], 'oracle')
        if plan:
            for market in plan['markets']:
                mid = market['id']
                for address in market['keys']:
                    kind = 'vault-state' if vaults and address == vaults[mid] else 'market-dependency'
                    bind(decode(address), address, mid, kind)
                    if kind == 'vault-state':
                        self.classes[decode(address)] = kind
        if graph and graph.extra:
            from market_graph import MARKETS
            from riptide_probe import address_text
            for encoded, actor, discovery in graph.extra['rows']:
                key = bytes.fromhex(encoded)
                for i, mid in enumerate(getattr(graph, 'markets', MARKETS)):
                    if (actor | discovery) & 1 << i:
                        bind(key, address_text(key), mid, 'graph-closure')
        self.targets = {key: (address, sorted(ids)) for key, (address, ids) in mapping.items()}
        self.file = path.open('x', encoding='utf-8', buffering=1) if path else None
        self.lock = threading.Lock()
        self.sink = None
        self.chainlink_owner = decode('HEvSKofvBgfaexv23kMabbYqxasxU3mQ4ibBMEmJWHny') if graph else None

    def write(self, row):
        if row.get('kind') == 'deshred-hint' and getattr(self, 'replay', None):
            self.replay.offer('hint', int(row['localReceiveMonoNs']), row, 2048)
        if self.sink:
            self.sink.put(row)
            return row
        if self.file is None:
            return row
        encoded = json.dumps(row, separators=(',', ':')) + '\n'
        with self.lock:
            self.file.write(encoded)
        return row

    def observe(self, msg, local_receive_mono_ns, local_receive_unix_ns):
        if msg.HasField('account'):
            update = msg.account
            target = self.targets.get(update.account.pubkey)
            if target is None:
                dynamic = self.coverage.dynamic_identity(update.account, msg.filters) if self.coverage else None
                if not dynamic or not dynamic[1]:
                    return None
                from riptide_probe import address_text
                address, markets, kind = (address_text(update.account.pubkey), [dynamic[0]], dynamic[1])
            else:
                address, markets = target
                kind = self.classes[update.account.pubkey]
            signature = update.account.txn_signature
            row = dict(kind='riptide-account', slot=update.slot, account=address, markets=markets, accountClass=kind, executable=update.account.executable, startup=update.is_startup, signatureHex=signature.hex() if len(signature) == 64 else None, writeVersion=str(update.account.write_version))
            if self.sink and kind == 'oracle':
                data = update.account.data
                if update.account.owner == self.chainlink_owner and len(data) == 248 and (data[:8] == hashlib.sha256(b'account:Transmissions').digest()[:8]) and (data[8] == 2) and (int.from_bytes(data[148:152], 'little') == 1) and (int.from_bytes(data[152:156], 'little') == 0):
                    row.update(decoder='chainlink-store-v2', decodedAnswer=str(int.from_bytes(data[216:232], 'little', signed=True)), decimals=data[138], publicationSlot=int.from_bytes(data[200:208], 'little'), decodeDoneMonoNs=str(time.monotonic_ns()), decodeRole='observational')
        elif msg.HasField('block_meta'):
            update = msg.block_meta
            row = dict(kind='riptide-bank', eventType='blockMeta', slot=update.slot, blockhash=update.blockhash)
        elif msg.HasField('slot') and msg.slot.status == pb.SLOT_PROCESSED:
            update = msg.slot
            row = dict(kind='riptide-bank', eventType='processedSlot', slot=update.slot)
        elif self.sink and msg.HasField('slot') and (msg.slot.status == pb.SLOT_FINALIZED):
            update = msg.slot
            row = dict(kind='root-observed', slot=update.slot)
        elif self.sink and msg.HasField('transaction'):
            update = msg.transaction
            tx = update.transaction
            row = dict(kind='execution-observed', slot=update.slot, signatureHex=bytes(tx.signature).hex(), index=str(tx.index), failed=tx.meta.HasField('err') if tx.HasField('meta') else None)
        elif msg.HasField('slot') and msg.slot.status == pb.SLOT_DEAD:
            update = msg.slot
            row = dict(kind='riptide-dead', slot=update.slot)
        else:
            return None
        bank_field = update.DESCRIPTOR.fields_by_name.get('bank_id')
        row.update(bankId=str(update.bank_id) if bank_field and (not bank_field.has_presence or update.HasField('bank_id')) else None, providerCreatedUnixNs=producer_time(msg), localReceiveUnixNs=str(local_receive_unix_ns), localReceiveMonoNs=str(local_receive_mono_ns))
        return self.write(row)

    def bind_projection(self, keys):
        self.indices = {key: i for i, key in enumerate(keys) if key in self.targets}

    def installed(self, ev, wire):
        a = ev.account
        if a.pubkey not in self.indices:
            return
        bank = (ev.slot, ev.bank_id)
        by_key = self.pending.setdefault(bank, {})
        old = by_key.get(a.pubkey)
        if old is None or a.write_version >= old[0]:
            by_key[a.pubkey] = (a.write_version, bytes(a.txn_signature), hashlib.sha256(wire).digest())
            if old is None:
                self.pending_count += 1
        if len(self.pending) > 128 or self.pending_count > 16384:
            _, removed = self.pending.popitem(last=False)
            self.pending_count -= len(removed)

    def view_complete(self, view):
        for bank in list(self.pending):
            if bank[0] <= view.root[0]:
                self.pending_count -= len(self.pending.pop(bank))
        pending = self.pending.pop(view.bank, {})
        self.pending_count -= len(pending)
        for key, (version, sig, digest) in pending.items():
            if len(sig) != 64 or not isinstance(view.rows, tuple):
                continue
            data = view.rows[self.indices[key]]
            if hashlib.sha256(data).digest() == digest:
                address, markets = self.targets[key]
                self.write(dict(kind='view-account-write', slot=view.bank[0], bankId=str(view.bank[1]), writeVersion=str(version), signatureHex=sig.hex(), account=address, markets=markets, accountClass=self.classes[key], stateSha256=digest.hex()))
        self.write(dict(kind='view-complete', slot=view.bank[0], bankId=str(view.bank[1]), rootSlot=view.root[0], rootBankId=str(view.root[1]), firstIngressMonoNs=str(view.ingress_ns), usableMonoNs=str(view.usable_ns)))

    def close(self):
        if self.sink:
            self.sink.close()
        if self.file is not None:
            self.file.close()
