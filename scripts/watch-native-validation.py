"""Bounded memory fixture for run-native-validation.mjs in an isolated app.

python3 scripts/watch-native-validation.py /absolute/wise-30-session-... --pid N
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument('root', type=Path)
parser.add_argument('--pid', type=int, required=True)
args = parser.parse_args()
root = args.root.resolve()
if not root.name.startswith('wise-30-session-') or not (root / 'data' / 'wise.db').is_file():
    raise SystemExit('An existing isolated Wise test directory is required')
repos = [root / 'repository-a', root / 'repository-b']
if not all(path.is_dir() for path in repos):
    raise SystemExit('Missing isolated repositories')
progress = repos[0] / 'validation-progress.json'
ready = repos[0] / 'memory-ready'
ready.unlink(missing_ok=True)
physical = int(subprocess.check_output(['sysctl', '-n', 'hw.memsize'], text=True))
budget = min(6 * 1024**3, physical // 4)
blocks = []
last_phase = None
started = time.monotonic()
started_epoch = time.time()
load_started = None
result = {'physicalBytes': physical, 'allocationBudgetBytes': budget, 'samples': []}
try:
    while time.monotonic() - started < 900:
        state = {}
        try:
            if progress.stat().st_mtime >= started_epoch:
                state = json.loads(progress.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            pass
        phase = state.get('phase')
        if phase != last_phase:
            print(json.dumps({'phase': phase, 'elapsed': round(time.monotonic() - started, 1)}), flush=True)
            last_phase = phase
        if phase == 'waiting-for-memory' and load_started is None:
            block_size = 256 * 1024**2
            for _ in range(budget // block_size):
                pressure = subprocess.check_output(['memory_pressure', '-Q'], text=True)
                match = re.search(r'free percentage: (\d+)%', pressure)
                if match and int(match[1]) <= 18:
                    break
                blocks.append(os.urandom(block_size))
                time.sleep(.25)
            load_started = time.monotonic()
            result['allocatedBytes'] = sum(map(len, blocks))
            ready.write_text('ready')
            print(json.dumps({'allocatedBytes': result['allocatedBytes'], 'memoryReady': True}), flush=True)
        rows = []
        for line in subprocess.check_output(['ps', '-axo', 'pid,ppid,rss,comm'], text=True).splitlines()[1:]:
            fields = line.strip().split(None, 3)
            if len(fields) == 4:
                rows.append((int(fields[0]), int(fields[1]), int(fields[2]), fields[3]))
        ids = {args.pid}
        while True:
            updated = ids | {row[0] for row in rows if row[1] in ids}
            if updated == ids:
                break
            ids = updated
        children = [row for row in rows if row[0] in ids]
        sample = {'epoch': time.time(), 'phase': phase, 'nativeAlive': any(row[0] == args.pid for row in rows),
                  'codexCount': sum(row[3].endswith('/codex') for row in children),
                  'pythonCount': sum(row[3].endswith(('/Python', '/python3')) for row in children),
                  'rssMiB': sum(row[2] for row in children) / 1024,
                  'swap': subprocess.check_output(['sysctl', '-n', 'vm.swapusage'], text=True).strip(),
                  'vmStat': subprocess.check_output(['vm_stat'], text=True)}
        result['samples'].append(sample)
        if phase in ('passed', 'failed', 'performance-budget-failed'):
            result['validation'] = state
            break
        if not sample['nativeAlive']:
            result['error'] = 'Native test process exited'
            break
        if load_started is not None and time.monotonic() - load_started > 300:
            result['error'] = 'Memory fixture exceeded 300 seconds'
            break
        time.sleep(2)
    else:
        result['error'] = 'Validation did not finish within 900 seconds'
except BaseException as error:
    result['error'] = str(error)
    raise
finally:
    blocks.clear()
    ready.unlink(missing_ok=True)
    for repo in repos:
        (repo / 'PERF_STOP').write_text('stop')
    (root / 'native-validation-runtime.json').write_text(json.dumps(result, indent=2) + '\n')
    print('Memory released; test tasks asked to finish naturally', flush=True)
