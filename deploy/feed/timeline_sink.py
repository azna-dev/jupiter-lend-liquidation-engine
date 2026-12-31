import datetime
import gzip
import json
import os
import queue
import re
import threading
import time
from pathlib import Path

class TimelineSink:

    def __init__(self, directory, session):
        self.root = Path(directory)
        self.root.mkdir(mode=448, exist_ok=True)
        self.session = session
        self.queue = queue.Queue(4096)
        self.closed = threading.Event()
        self.dropped = 0
        self.worker = threading.Thread(target=self._consume, name='decision-journal', daemon=True)
        self.worker.start()

    def put(self, row):
        try:
            self.queue.put_nowait(row)
        except queue.Full:
            self.dropped += 1

    def _consume(self):
        output = None
        minute = None
        noted = 0
        budget_check = 0
        writable = False
        while not self.closed.is_set() or not self.queue.empty():
            try:
                row = self.queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                now = time.time()
                if now >= budget_check:
                    budget_check = now + 30
                    fs = os.statvfs(self.root)
                    writable = fs.f_bavail * fs.f_frsize > 2 * 1024 ** 3
                if not writable:
                    self.dropped += 1
                    continue
                stamp = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).strftime('%Y%m%dT%H%M')
                if stamp != minute:
                    if output:
                        output.close()
                    output = None
                    if minute is None or stamp[:8] != minute[:8]:
                        cutoff = now - 36 * 86400
                        for f in self.root.glob('*.jsonl.gz'):
                            if re.fullmatch('[0-9]{8}T[0-9]{4}-primary-[a-f0-9]{32}\\.jsonl\\.gz', f.name) and f.stat().st_mtime < cutoff:
                                f.unlink()
                    output = gzip.open(self.root / (stamp + '-' + self.session + '.jsonl.gz'), 'at', compresslevel=2)
                    minute = stamp
                if self.dropped != noted:
                    output.write(json.dumps({'kind': 'capture-gap', 'droppedTotal': self.dropped}) + '\n')
                    noted = self.dropped
                output.write(json.dumps(row, separators=(',', ':')) + '\n')
            except (OSError, ValueError, TypeError):
                self.dropped += 1
        if output:
            output.close()

    def close(self):
        self.closed.set()
        self.worker.join(timeout=5)
