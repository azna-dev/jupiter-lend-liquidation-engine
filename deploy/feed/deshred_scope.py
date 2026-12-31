from release_digests import release_digest
from collections import Counter, defaultdict
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import tarfile
ROOT = Path(__file__).resolve().parents[2]
TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
ECONOMIC_PROGRAMS = {'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc', 'jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC', 'jupr81YtYssSyPt8jbnGuiWon5f6x9TcDEFxYe3Bdzi', 'jupgfSgfuAXv4B6R2Uxu85Z1qdzgju79s6MfZekN6XS'}
MAX_EXTRA = 45
MAX_FILTER = 96
PINNED_SCOPE = release_digest('streamScope')

def canonical_hash(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(',', ':')).encode()).hexdigest()

def markets_by_key(plan):
    by_key = defaultdict(set)
    for m in plan['markets']:
        for k in m['keys']:
            by_key[k].add(m['id'])
    return {k: sorted(v) for k, v in by_key.items()}

def capture(path, tag):
    with tarfile.open(path) as ar:

        def member(name):
            return ar.extractfile(tag + '/' + name).read()
        probe = json.loads(member('probe.json'))
        status = json.loads(member('process-exit.json'))
        if not (probe['session'] == tag and probe['passed'] is True and (probe['submissions'] == 0) and (status == {'executionExit': 0, 'ingestionExit': 0})):
            raise ValueError('expected successful natural capture')
        feed = list(map(json.loads, member('ingress.jsonl').splitlines()))
    dead = {(r['slot'], r['bankId']) for r in feed if r['kind'] == 'riptide-dead'}

    def ident(r):
        return (r['slot'], r['bankId'], r['signatureHex'], r['account'], r['writeVersion'])
    banks = defaultdict(set)
    for row in feed:
        if row['kind'] in ('riptide-bank', 'riptide-account') and row.get('bankId') is not None:
            banks[row['slot']].add(row['bankId'])
    writes = {}
    for row in feed:
        if row['kind'] != 'riptide-account' or row['startup'] or row['executable']:
            continue
        i = ident(row)
        if not re.fullmatch('[0-9a-f]{128}', i[2] or '') or i[1] is None or (i[0], None) in dead or ((i[0], i[1]) in dead):
            continue
        writes[i] = row
    sealed = {ident(r) for r in feed if r['kind'] == 'view-account-write' and re.fullmatch('[a-f0-9]{64}', r['stateSha256'])}
    rows = [r for i, r in writes.items() if len(banks[i[0]]) == 1]
    return (rows, [r for r in rows if ident(r) in sealed])

def derive(baseline, hybrid):
    plan = json.loads((ROOT / 'config/network-prepared-markets.json').read_bytes())
    mapping = markets_by_key(plan)
    markets = json.loads((ROOT / 'config/shadow-markets.json').read_bytes())
    mints = {m[k] for m in markets for k in ('debt', 'col')}
    metadata = defaultdict(set)
    for path in sorted((ROOT / 'fixtures/reference-markets').glob('*/bank.json.gz')):
        with gzip.open(path) as f:
            for key, row in json.load(f)['rows'].items():
                if row:
                    metadata[key].add((row['owner'], row['executable'], row['space']))
    totals, train = ({}, {})
    for tag, path in [('up-rip-natural-01', baseline), ('up-dual-natural-01', hybrid)]:
        writes, sealed = capture(path, tag)
        seen = Counter()
        for r in sealed:
            k = r['account']
            if r['accountClass'] != 'market-dependency' or k in mints or k.startswith('Sysvar') or (r['markets'] != mapping.get(k)):
                continue
            info = metadata.get(k, set())
            if len(info) != 1:
                continue
            owner, executable, size = next(iter(info))
            if not executable and (owner in ECONOMIC_PROGRAMS or (owner == TOKEN and size == 165)):
                seen[k] += 1
        train[tag] = seen
        totals[tag] = (writes, sealed, path)
    keys = sorted(set.intersection(*(set(c) for c in train.values())), key=lambda k: (-sum((c[k] for c in train.values())), k))[:MAX_EXTRA]
    result = {'schema': 'trained-native-sealed-v1', 'marketPlanSha256': canonical_hash(plan), 'captures': {}, 'extra': [{'address': k, 'markets': mapping[k], 'sealedWrites': [c[k] for c in train.values()]} for k in sorted(keys)]}
    for tag, (writes, sealed, path) in totals.items():

        def covered(r):
            return r['accountClass'] in ('oracle', 'vault-state') or r['account'] in keys
        result['captures'][tag] = {'archiveSha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'eligibleSignedWrites': len(writes), 'selectedAddressSignedWrites': sum(map(covered, writes)), 'eligibleSealedWrites': len(sealed), 'selectedAddressSealedWrites': sum(map(covered, sealed))}
    return result

def load_trained(plan, path=None, training_parent=None):
    path = path or Path(__file__).with_name('trained_deshred_scope.json')
    doc = json.loads(path.read_bytes())
    if training_parent is not None:
        if {k: v for k, v in plan.items() if k != 'markets'} != {k: v for k, v in training_parent.items() if k != 'markets'}:
            raise ValueError('repayment feed differs from training plan metadata')
        for current, prior in zip(plan['markets'], training_parent['markets'], strict=True):
            if {k: v for k, v in current.items() if k != 'keys'} != {k: v for k, v in prior.items() if k != 'keys'} or not set(prior['keys']).issubset(current['keys']):
                raise ValueError('repayment feed removed a trained market dependency')
        plan = training_parent
    trained_plan = plan
    if plan.get('schema') == 3:
        baseline = plan.get('trainingBaseline', {})
        ids = baseline.get('marketIds', [])
        by_id = {row['id']: row for row in plan['markets']}
        if len(ids) != len(set(ids)) or not set(ids).issubset(by_id):
            raise ValueError('missing original trained market rows')
        trained_plan = {'schema': baseline.get('schema'), 'scope': baseline.get('scope'), 'markets': [by_id[i] for i in ids]}
    if canonical_hash(doc) != PINNED_SCOPE or doc['marketPlanSha256'] != canonical_hash(trained_plan):
        raise ValueError('trained scope provenance or active plan mismatch')
    mapping = markets_by_key(trained_plan)
    out = {e['address'] for e in doc['extra'] if e['markets'] == mapping.get(e['address']) and min(e['sealedWrites']) > 0}
    if not 0 < len(out) == len(doc['extra']) <= MAX_EXTRA:
        raise ValueError('invalid trained account membership')
    return out
if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('baseline', type=Path)
    parser.add_argument('hybrid', type=Path)
    args = parser.parse_args()
    print(json.dumps(derive(args.baseline, args.hybrid), indent=2))
