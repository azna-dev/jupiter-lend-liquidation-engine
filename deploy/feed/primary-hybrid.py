import fcntl
import errno
import os
import signal
import socket
import stat
import sys
from pathlib import Path
from urllib.parse import urlsplit
sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_digests import release_digest
from riptide_probe import run
from budget import MonthlyAllowanceExhausted

def retire_stale_socket(path):
    try:
        original = path.lstat()
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(original.st_mode) or original.st_uid != os.geteuid():
        raise RuntimeError('Unexpected Primary feed socket owner or type')
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(1)
        if probe.connect_ex(str(path)) != errno.ECONNREFUSED:
            raise RuntimeError('Primary feed socket still has a listener')
    if not os.path.samestat(original, path.lstat()):
        raise RuntimeError('Primary feed socket changed during recovery')
    path.unlink()

def main():
    seconds = None if sys.argv[1] == 'standing' else int(sys.argv[1])
    if seconds is not None and (not 1 <= seconds <= 1800):
        raise ValueError('Expected a window of at most 1800 seconds')
    selected = Path('/opt/liquidation-engine/selected').resolve(strict=True)
    config = selected / 'active/config'
    credential = Path(os.environ['CREDENTIALS_DIRECTORY'])
    endpoint = credential / 'http'
    hostname = urlsplit(endpoint.read_text().strip()).hostname
    state = Path('/srv/liquidation-engine/observer/upstream')
    socket = state.parent / 'hybrid-ipc/feed.sock'
    session = 'primary-' + os.environ['INVOCATION_ID']
    with (state / 'campaign.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        retire_stale_socket(Path(str(socket) + '.screen'))
        retire_stale_socket(socket)
        retire_stale_socket(Path(str(socket) + '.inputs'))
        return run(state, config / 'shadow-markets.json', credential / 'token', session, seconds, engine=selected / 'native/bin/engine', http_file=endpoint, plan_file=config / 'network-prepared-markets.json', publish_views=True, incremental_views=True, registry_file=config / 'deployment-headers' / (deployment_seal(selected) + '.json'), role_file=config / 'network-market-roles.json', actor_profile=config / 'network-actor-profile.json', deshred_host=hostname, deshred_scope='trained', primary_socket=socket, coverage_file=config / 'primary-market-coverage.json')

def deployment_seal(selected):
    seal = (selected / 'active/fixtures/controlled-sol-eurc/manifest.sha256').read_text().strip()
    if seal not in {release_digest('baseFixture'), release_digest('extendedFixture')}:
        raise ValueError('unreviewed Primary deployment seal')
    return seal
if __name__ == '__main__':

    def close_session(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, close_session)
    try:
        sys.exit(main())
    except MonthlyAllowanceExhausted:
        sys.exit(78)
