#!/usr/bin/env python3
"""Push the Car Browser payload (pl_*.js + compiled helpers) to the head unit over Tailscale, without a Store reinstall.

  ota-push.py              build, sign, send only the files the car does not have yet, apply
  ota-push.py --dry-run    build and sign, show what would be sent
  ota-push.py --rollback   tell the car to go back to the previous payload

The car is found like receiver.py finds it (CB_CAR hint, else tailnet peers named mgu*). The signing key is
~/.car-browser-ota/ota-private.pem (CB_OTA_KEY to override); it is never in git. Helpers are built by
native/car-browser/build.sh (glibc 2.27, no AVX) and picked up from native/car-browser/out/bin/.
The code sent is the pushed branch (origin/hba-assist, a clean worktree), never the working tree.
"""
import gzip, hashlib, importlib.util, json, os, re, subprocess, sys, time, base64, urllib.request, urllib.error

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
APP = os.environ.get('CB_PAYLOAD_DIR')   # tests only; otherwise the PUSHED branch (deploy_tree), never the working tree
SHELL_SRC = None
NATIVE = os.environ.get('CB_NATIVE_DIR', os.path.join(ROOT, 'native', 'car-browser', 'out', 'bin'))
BRANCH = os.environ.get('CB_BRANCH', 'hba-assist')
DEPLOY_WT = os.path.expanduser(os.environ.get('CB_DEPLOY_WT', '~/.cache/car-browser/deploy-wt'))


def deploy_tree():
    """the app's code as pushed (origin/<branch>), in a clean detached worktree: half-edited files never reach the car.
    CB_SOURCE=working uses the working tree (the test suites)."""
    if os.environ.get('CB_SOURCE') == 'working':
        return ROOT
    g = lambda *a, **k: subprocess.run(['git', '-C', ROOT] + list(a), capture_output=True, text=True, timeout=120, **k)
    g('fetch', '-q', 'origin', BRANCH)
    ref = 'origin/' + BRANCH
    if not os.path.isdir(os.path.join(DEPLOY_WT, '.git')) and not os.path.isfile(os.path.join(DEPLOY_WT, '.git')):
        g('worktree', 'prune')
        r = g('worktree', 'add', '-q', '--detach', DEPLOY_WT, ref)
        if r.returncode:
            raise RuntimeError('deploy worktree: ' + r.stderr.strip())
    w = lambda *a: subprocess.run(['git', '-C', DEPLOY_WT] + list(a), capture_output=True, text=True, timeout=120)
    w('checkout', '-q', '--detach', '-f', ref)
    w('reset', '-q', '--hard', ref)
    w('clean', '-q', '-fdx', 'apps')
    return DEPLOY_WT
ASSETS = os.environ.get('CB_ASSETS_DIR', os.path.join(ROOT, 'native', 'car-browser', 'assets'))   # test media (native/car-browser/make_assets.sh)
KEY = os.environ.get('CB_OTA_KEY', os.path.expanduser('~/.car-browser-ota/ota-private.pem'))

spec = importlib.util.spec_from_file_location('receiver', os.path.join(HERE, 'receiver.py'))
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)


def call(base, path, method='GET', data=None, headers=None, timeout=60):
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers or {})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=timeout).read() or b'{}')
    except urllib.error.HTTPError as e:
        raise SystemExit('car answered %s on %s: %s' % (e.code, path, e.read().decode()[:300]))


def build():
    global APP, SHELL_SRC
    src = deploy_tree() if not os.environ.get('CB_PAYLOAD_DIR') else ROOT
    APP = os.environ.get('CB_PAYLOAD_DIR') or os.path.join(src, 'apps', 'car_browser')
    SHELL_SRC = os.path.join(src, 'apps', 'car_browser', 'main.js')
    files = []
    for n in sorted(os.listdir(APP)):
        if re.match(r'pl_[A-Za-z0-9_]+\.js$', n):
            files.append((n, os.path.join(APP, n), '644'))
    if os.path.isdir(NATIVE):
        for n in sorted(os.listdir(NATIVE)):   # the helper programs only
            if os.path.isfile(os.path.join(NATIVE, n)):
                files.append(('bin/' + n, os.path.join(NATIVE, n), '755'))
    if os.path.isdir(ASSETS):
        for n in sorted(os.listdir(ASSETS)):
            files.append(('assets/' + n, os.path.join(ASSETS, n), '644'))
    entries = []
    for name, path, mode in files:
        b = open(path, 'rb').read()
        entries.append({'path': name, 'sha': hashlib.sha256(b).hexdigest(), 'size': len(b), 'mode': mode, '_p': path})
    shell = int(re.search(r'const SHELL = (\d+);', open(SHELL_SRC).read()).group(1))
    ver = json.load(open(os.path.join(os.path.dirname(SHELL_SRC), 'app.json')))['version']
    body = ''.join(e['sha'] for e in entries)
    seq = int(time.time())
    manifest = {'schema': 1, 'app': 'car_browser', 'shell': shell, 'seq': seq, 'content': '%s+%s' % (ver, hashlib.sha256(body.encode()).hexdigest()[:8]),
                'files': [{k: v for k, v in e.items() if k != '_p'} for e in entries]}
    text = json.dumps(manifest, sort_keys=True, separators=(',', ':'))
    sig = subprocess.run(['openssl', 'dgst', '-sha256', '-sign', KEY], input=text.encode(), capture_output=True, check=True).stdout
    return entries, text, base64.b64encode(sig).decode()


def find_car():
    for c in receiver.candidates():
        try:
            receiver.TIMEOUT = 6
            return c, call(c, '/cb/ota/state', timeout=8)
        except SystemExit:
            raise
        except Exception:
            continue
    raise SystemExit('no car reachable (is the app open and the car awake?)')


def main():
    car, state = find_car()
    print('car', car, 'running', state['info'])
    if '--rollback' in sys.argv:
        print(call(car, '/cb/ota/rollback', 'POST', b'{}'))
        return
    entries, text, sig = build()
    have = set(state['have'])
    todo = [e for e in entries if e['sha'] not in have]
    raw = sum(e['size'] for e in todo)
    print('payload %s: %d files, %d to send (%.1f KB raw)' % (json.loads(text)['content'], len(entries), len(todo), raw / 1024))
    if '--dry-run' in sys.argv:
        for e in todo:
            print('  would send', e['path'], e['size'])
        return
    t0 = time.time(); sent = 0
    for e in todo:
        z = gzip.compress(open(e['_p'], 'rb').read(), 9)
        call(car, '/cb/ota/file?sha=' + e['sha'], 'PUT', z, {'Content-Encoding': 'gzip', 'Content-Type': 'application/octet-stream'}, timeout=300)
        sent += len(z)
    r = call(car, '/cb/ota/apply', 'POST', json.dumps({'manifest': text, 'sig': sig}).encode(), {'Content-Type': 'application/json'})
    print('applied in %.1f s, %.1f KB on the wire:' % (time.time() - t0, sent / 1024), r)


if __name__ == '__main__':
    main()
