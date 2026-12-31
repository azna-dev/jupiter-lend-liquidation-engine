from collections import Counter
from hashlib import sha256
VAULT_PROGRAM = 'jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi'
MAX_MARKETS = 32
GRAPH_MARKETS = (1, 2, 3, 6, 11, 12, 13, 14, 15, 17, 19, 20, 21, 25, 27, 28, 32, 34, 36, 37, 39, 40, 50, 51, 52, 53, 57, 59)
DYNAMIC_LAYOUTS = {sha256(('account:' + name).encode()).digest()[:8]: name for name in ('Branch', 'Tick', 'TickHasDebtArray', 'TickIdLiquidation')}

class MarketCoverage:

    def __init__(self, document, execution_markets, decode):
        rows = document['markets']
        if document['schema'] != 1 or not 0 < len(rows) <= MAX_MARKETS:
            raise ValueError('invalid monitoring registry')
        self.markets = {m['id']: m for m in rows}
        self.execution_ids = {m['id'] for m in execution_markets}
        if len(self.markets) != len(rows) or len({m['vaultState'] for m in rows}) != len(rows) or (not self.execution_ids.issubset(self.markets)):
            raise ValueError('invalid monitoring market membership')
        for m in execution_markets:
            if any((m[k] != self.markets[m['id']][k] for k in ('col', 'debt', 'oracle', 'sources', 'name'))):
                raise ValueError('monitoring identity differs from the execution market')
        self.extra = {mid: m for mid, m in self.markets.items() if mid not in self.execution_ids}
        self.vaults = {mid: m['vaultState'] for mid, m in self.markets.items()}
        self.vault_ids = {decode(address): mid for mid, address in self.vaults.items()}
        self.static = {}
        for mid, m in self.markets.items():
            if type(mid) is not int or not 1 <= mid <= 65535 or m['col'] == m['debt'] or (not m['sources']) or (mid in self.extra and (not m['fixedAccounts'])):
                raise ValueError('incomplete monitoring market')
            keys = {m[k] for k in ('col', 'debt', 'vaultConfig', 'vaultState', 'vaultMetadata', 'lookupTable', 'oracle')}
            keys.update((s['address'] for s in m['sources']))
            keys.update(m['fixedAccounts'])
            keys.update(m['flashAccounts'])
            keys.update(m['repaymentWatchAccounts'])
            keys.update(document.get('routeAccountSeeds', {}).get(str(mid), {}).get('accounts', []))
            for key in keys:
                decode(key)
            self.static[mid] = keys
        self.program = decode(VAULT_PROGRAM)
        self.dynamic_counts = Counter()
        self.static_accounts = set()

    def trace_plan(self, execution_plan):
        return {'markets': [*(execution_plan['markets'] if execution_plan else []), *({'id': mid, 'keys': sorted(self.static[mid])} for mid in self.extra)]}

    def subscribe(self, request, existing, decode):
        explicit = sorted(set().union(*self.static.values()) - existing)
        if len(explicit) > 512:
            raise ValueError('monitoring dependency budget exceeded')
        for offset in range(0, len(explicit), 64):
            request.accounts[f'coverage-fixed-{offset // 64}'].account.extend(explicit[offset:offset + 64])
        self.static_accounts = {decode(k) for k in explicit}
        for mid in self.execution_ids:
            request.transactions.pop(f'vault-{mid}', None)
        tx = request.transactions['coverage-vaults']
        tx.vote = False
        tx.account_required.append(VAULT_PROGRAM)
        tx.account_include.extend(self.vaults.values())
        for mid in self.markets:
            f = request.accounts[f'coverage-dynamic-{mid}']
            f.owner.append(VAULT_PROGRAM)
            match = f.filters.add().memcmp
            match.offset = 8
            match.bytes = mid.to_bytes(2, 'little')

    def transaction_markets(self, tx):
        keys = set(tx.transaction.message.account_keys)
        keys.update(tx.meta.loaded_writable_addresses)
        keys.update(tx.meta.loaded_readonly_addresses)
        if self.program not in keys:
            return []
        return sorted((self.vault_ids[k] for k in keys & self.vault_ids.keys()))

    def dynamic_identity(self, account, filters):
        if account.owner != self.program or len(account.data) < 10:
            return None
        mid = int.from_bytes(account.data[8:10], 'little')
        if mid not in self.markets or f'coverage-dynamic-{mid}' not in filters:
            return None
        return (mid, DYNAMIC_LAYOUTS.get(account.data[:8]))

    def accept_dynamic(self, account, filters):
        identified = self.dynamic_identity(account, filters)
        if identified is None:
            return False
        mid, kind = identified
        if kind:
            self.dynamic_counts[mid, kind] += 1
        return True
