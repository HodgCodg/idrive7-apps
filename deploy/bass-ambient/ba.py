#!/usr/bin/env python3
"""Bass Ambient from the owner's server, over Tailscale (the app's shell on the car's 127.0.0.1:8779).

  ba.py status                 lights, the scene on, the Bass tap, the payload, recent log lines
  ba.py look <kind> [speed]    put an animation on (solid breathing rainbow fade wave bass; speed 1-3)
  ba.py off                    the car's own colour back
  ba.py test [ms]              every animation and speed in turn (ms each, default 8000), then the look from before;
                               waits and prints the results
  ba.py probe <source> [ms]    can that audio source reach the Bass tap? connects it to the song-recognition sink for
                               ms (default 4000), reports what the tap heard, ALWAYS disconnects (bass.js probe)
  ba.py audio                  the audio manager's connections, sources and sinks
  ba.py bench [n]              time the light write path (two in flight too)
  ba.py sync [predict=0|1] [offset=ms]   Bass's kick timing
  ba.py amb-catalog [regex]    the car's own ambient light interfaces (read only)
  ba.py amb-burst '<json>'     set / call an ambient light field in turn, timed (ambx.js)
  ba.py tap [SCAN|AUTO|PCM|USE <buffer>]   a command to bass-tap 0.2 and what it answered (SCAN: every router
                               buffer it can read, its layout and loudness); no command: its lines for 2.5 s
  ba.py push [--dry-run]       sign and send the app's code (the PUSHED branch, a clean worktree); runs from the next start
  ba.py rollback               the payload before (or the Store's) from the next start

The car: BA_CAR=http://host:port, else the tailnet peers named mgu* (as car-browser-receiver/receiver.py finds them).
The signing key is the owner's OTA key (~/.car-browser-ota/ota-private.pem, BA_OTA_KEY); never in git.
"""
import base64, gzip, hashlib, json, os, re, subprocess, sys, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
PORT = 8779
KEY = os.environ.get('BA_OTA_KEY', os.path.expanduser('~/.car-browser-ota/ota-private.pem'))
BRANCH = os.environ.get('BA_BRANCH', 'hba-assist')
DEPLOY_WT = os.path.expanduser(os.environ.get('BA_DEPLOY_WT', '~/.cache/bass-ambient/deploy-wt'))
SHELL_FILES = {'main.js', 'ota.js', 'ota_key.js'}   # the Store's shell: never in a payload


def call(base, path, method='GET', data=None, headers=None, timeout=30):
    req = urllib.request.Request(base + path, data=data, method=method, headers=headers or {})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=timeout).read() or b'{}')
    except urllib.error.HTTPError as e:
        raise SystemExit('car answered %s on %s: %s' % (e.code, path, e.read().decode()[:400]))


def candidates():
    if os.environ.get('BA_CAR'):
        return [os.environ['BA_CAR']]
    out = []
    try:
        st = json.loads(subprocess.run(['tailscale', 'status', '--json'], capture_output=True, text=True, timeout=10).stdout)
        peers = sorted(st.get('Peer', {}).values(), key=lambda p: not p.get('Online'))
        for p in peers:
            if (p.get('HostName') or '').lower().startswith('mgu'):
                out += ['http://%s:%d' % (ip, PORT) for ip in p.get('TailscaleIPs', []) if '.' in ip]
    except Exception:
        pass
    return out


def find_car():
    for c in candidates():
        try:
            call(c, '/ba/ota/state', timeout=6)
            return c
        except SystemExit:
            raise
        except Exception:
            continue
    raise SystemExit('car not reachable on :%d (car asleep, or Bass Ambient older than 0.1.1)' % PORT)


def deploy_tree():
    """the code as pushed (origin/<branch>) in a clean detached worktree; BA_SOURCE=working: this tree (tests)"""
    if os.environ.get('BA_SOURCE') == 'working':
        return ROOT
    g = lambda *a: subprocess.run(['git', '-C', ROOT] + list(a), capture_output=True, text=True, timeout=120)
    g('fetch', '-q', 'origin', BRANCH)
    ref = 'origin/' + BRANCH
    if not os.path.exists(os.path.join(DEPLOY_WT, '.git')):
        g('worktree', 'prune')
        r = g('worktree', 'add', '-q', '--detach', DEPLOY_WT, ref)
        if r.returncode:
            raise SystemExit('deploy worktree: ' + r.stderr.strip())
    w = lambda *a: subprocess.run(['git', '-C', DEPLOY_WT] + list(a), capture_output=True, text=True, timeout=120)
    w('checkout', '-q', '--detach', '-f', ref)
    w('reset', '-q', '--hard', ref)
    w('clean', '-q', '-fdx', 'apps')
    return DEPLOY_WT


def build():
    src = os.environ.get('BA_APP_DIR') or os.path.join(deploy_tree(), 'apps', 'bass_ambient')   # BA_APP_DIR: tests only
    entries = []
    for n in sorted(os.listdir(src)):
        if n.endswith('.js') and n not in SHELL_FILES:
            b = open(os.path.join(src, n), 'rb').read()
            entries.append({'path': n, 'sha': hashlib.sha256(b).hexdigest(), 'size': len(b), 'mode': '644', '_b': b})
    shell = int(re.search(r'const SHELL = (\d+);', open(os.path.join(src, 'main.js')).read()).group(1))
    ver = json.load(open(os.path.join(src, 'app.json')))['version']
    content = '%s+%s' % (ver, hashlib.sha256(''.join(e['sha'] for e in entries).encode()).hexdigest()[:8])
    manifest = {'schema': 1, 'app': 'bass_ambient', 'shell': shell, 'seq': int(time.time()), 'content': content,
                'files': [{k: v for k, v in e.items() if k != '_b'} for e in entries]}
    text = json.dumps(manifest, sort_keys=True, separators=(',', ':'))
    sig = subprocess.run(['openssl', 'dgst', '-sha256', '-sign', KEY], input=text.encode(), capture_output=True, check=True).stdout
    return entries, text, base64.b64encode(sig).decode()


def push(car):
    state = call(car, '/ba/ota/state')
    print('car runs', json.dumps(state['info']))
    entries, text, sig = build()
    todo = [e for e in entries if e['sha'] not in set(state['have'])]
    print('payload %s: %d files, %d to send (%.1f KB)' % (json.loads(text)['content'], len(entries), len(todo), sum(e['size'] for e in todo) / 1024))
    if '--dry-run' in sys.argv:
        return
    for e in todo:
        call(car, '/ba/ota/file?sha=' + e['sha'], 'PUT', gzip.compress(e['_b'], 9), {'Content-Encoding': 'gzip', 'Content-Type': 'application/octet-stream'}, timeout=120)
    r = call(car, '/ba/ota/apply', 'POST', json.dumps({'manifest': text, 'sig': sig}).encode(), {'Content-Type': 'application/json'})
    print('applied:', json.dumps(r))


def show_test(t):
    for s in t.get('steps', []):
        line = '%-10s speed %d  lights %-7s %4d writes  %4.1f writes/s  %4.1f frames/s' % (s['kind'], s['speed'], s['lightsState'], s['writes'], s['writesPerSec'], s['framesPerSec'])
        if s.get('error'):
            line += '  error: ' + s['error']
        if s.get('bass'):
            b = s['bass']
            line += '  bass %s level %s..%s (median %s) beats %s' % ('/'.join(b['states']), b['levelMin'], b['levelMax'], b['levelMedian'], b['beatSamples'])
        print(line)
    if t.get('error'):
        print('TEST ERROR:', t['error'])


def main():
    a = sys.argv[1:] or ['status']
    car = find_car()
    if a[0] == 'status':
        print(json.dumps(call(car, '/ba/status'), indent=1))
    elif a[0] == 'look':
        q = '?kind=' + a[1] + ('&speed=' + a[2] if len(a) > 2 else '')
        print(json.dumps(call(car, '/ba/look' + q, 'POST', b'')))
    elif a[0] == 'off':
        print(json.dumps(call(car, '/ba/off', 'POST', b'')))
    elif a[0] == 'test':
        ms = int(a[1]) if len(a) > 1 else 8000
        print(json.dumps(call(car, '/ba/test?ms=%d' % ms, 'POST', b'')))
        while True:
            time.sleep(3)
            t = call(car, '/ba/test')
            if t.get('done'):
                break
        show_test(t)
    elif a[0] == 'probe':
        ms = int(a[2]) if len(a) > 2 else 4000
        print(json.dumps(call(car, '/ba/probe?source=%s&ms=%d' % (a[1], ms), 'POST', b'', timeout=ms / 1000 + 30), indent=1))
    elif a[0] == 'bench':
        print(json.dumps(call(car, '/ba/bench?n=' + (a[1] if len(a) > 1 else '16'), 'POST', None, timeout=120), indent=1))
    elif a[0] == 'sync':
        q = '&'.join(a[1:])
        print(json.dumps(call(car, '/ba/sync?' + q, 'POST', None, timeout=20)))
    elif a[0] == 'amb-catalog':
        import urllib.parse
        print(json.dumps(call(car, '/ba/amb/catalog?q=' + urllib.parse.quote(a[1] if len(a) > 1 else 'ambient'), 'GET', None, timeout=30), indent=1))
    elif a[0] == 'amb-burst':
        print(json.dumps(call(car, '/ba/amb/burst', 'POST', json.dumps(json.loads(a[1])).encode(), {'Content-Type': 'application/json'}, timeout=120), indent=1))
    elif a[0] == 'tap':
        import urllib.parse
        r = call(car, '/ba/tap?ms=3000&cmd=' + urllib.parse.quote(' '.join(a[1:])), 'GET', None, timeout=20)
        lines = r['lines']
        lv = [l.split() for l in lines if l.startswith('L ')]
        for l in lines:
            if not l.startswith('L '):
                print(l)
        if lv:
            print('%d level lines: level max %s, kicks %d, full dB median %s' % (len(lv), max(x[1] for x in lv), sum(int(x[2]) for x in lv), sorted(float(x[4]) for x in lv)[len(lv) // 2]))
    elif a[0] == 'audio':
        print(json.dumps(call(car, '/ba/audio'), indent=1))
    elif a[0] == 'push':
        push(car)
    elif a[0] == 'rollback':
        print(json.dumps(call(car, '/ba/ota/rollback', 'POST', b'{}')))
    else:
        raise SystemExit(__doc__)


if __name__ == '__main__':
    main()
