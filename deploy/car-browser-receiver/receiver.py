#!/usr/bin/env python3
"""Pulls Car Browser's reports from the head unit (apps/car_browser/phonehome.js) over Tailscale.

The car's Tailscale runs in userspace mode: the app cannot connect OUT, but connections IN reach 127.0.0.1 on
the head unit. So every PULL_S this asks the app's endpoint (CB_CAR):
/cb/list, /cb/file, /cb/ack. A car that is off just fails quietly until it is back.
Saved to CB_OUT (default ~/car-browser-reports), never overwriting. Pull-only: nothing listens here.
"""
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime
from urllib.parse import quote

CAR = os.environ.get('CB_CAR')   # http://<car's tailnet address>:8773 (optional hint; the car is also found by name), never committed
PORT = int(os.environ.get('CB_PORT', '8773'))
NAME = os.environ.get('CB_NAME', 'mgu')   # the car's tailnet host name starts with this (a re-registered car becomes mgu-1, mgu-2, ...)
OUT = os.environ.get('CB_OUT', os.path.expanduser('~/car-browser-reports'))
PULL_S = int(os.environ.get('CB_PULL_S', '20'))


TIMEOUT = 30
GOOD = None   # the address that worked last, tried first


def candidates():
    """the hinted address first, then every tailnet peer named like the car, most recently seen first"""
    out = [CAR] if CAR else []
    try:
        import subprocess
        peers = json.loads(subprocess.check_output(['tailscale', 'status', '--json'], timeout=10)).get('Peer', {}).values()
        cars = sorted((p for p in peers if p.get('HostName', '').lower().startswith(NAME) and p.get('TailscaleIPs')), key=lambda p: p.get('LastSeen', ''), reverse=True)
        out += ['http://%s:%d' % (p['TailscaleIPs'][0], PORT) for p in cars]
    except Exception:
        pass
    if GOOD:
        out.insert(0, GOOD)
    seen = []
    return [c for c in out if not (c in seen or seen.append(c))]


def get(path, method='GET'):
    req = urllib.request.Request(CAR + path, method=method, data=b'' if method == 'POST' else None)
    return urllib.request.urlopen(req, timeout=TIMEOUT).read()


def save(name, body):
    name = re.sub(r'[^A-Za-z0-9._-]', '_', os.path.basename(name))[:120]
    os.makedirs(OUT, exist_ok=True)
    try:
        json.loads(body)
    except ValueError:  # cut short on the car: keep the bytes, don't block the queue
        name += '.damaged'
    path, n = os.path.join(OUT, name), 1
    while os.path.exists(path):
        path = os.path.join(OUT, '%s.%d' % (name, n))
        n += 1
    with open(path + '.part', 'wb') as f:
        f.write(body)
    os.rename(path + '.part', path)
    return path


def pull_once():
    got = 0
    for item in json.loads(get('/cb/list')):
        body = get('/cb/file?name=' + quote(item['name']))
        if not body:
            continue
        path = save(item['name'], body)
        get('/cb/ack?name=' + quote(item['name']), 'POST')
        sys.stderr.write('%s pulled %s (%d bytes)\n' % (datetime.now().isoformat(timespec='seconds'), path, len(body)))
        got += 1
    return got


LAST_SYNC = 0
FAILED = set()   # builds the car refused: not retried until the checkout changes


def log(m):
    sys.stderr.write('%s %s\n' % (datetime.now().isoformat(timespec='seconds'), m))


def sync_payload():
    """zero-touch: if the car runs an older payload than this checkout builds, push it (ota-push.py, signed, delta)"""
    global LAST_SYNC
    if os.environ.get('CB_AUTO_OTA', '1') != '1' or os.path.exists(os.path.expanduser('~/.car-browser-ota/auto-push-off')) or time.time() - LAST_SYNC < 60:
        return
    LAST_SYNC = time.time()
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location('ota_push', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ota-push.py'))
        op = importlib.util.module_from_spec(spec); spec.loader.exec_module(op)
        state = json.loads(get('/cb/ota/state'))
        # an update restarts the app: never in the middle of an engine upload (it cut a 192 MB send short)
        try:
            eng = json.loads(urllib.request.urlopen(CAR.replace(':8773', ':8774') + '/web/engine', timeout=TIMEOUT).read())
            if eng.get('installing'):
                log('auto-update waits: the car is installing a web engine')
                return
        except (OSError, ValueError):
            pass
        _, text, _ = op.build()
        want = json.loads(text)['content']
        have = (state.get('info') or {}).get('content')
        if have == want or want in FAILED or (state.get('info') or {}).get('pending'):
            return
        import subprocess
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'ota-push.py')], capture_output=True, text=True, timeout=600,
                           env=dict(os.environ, CB_CAR=CAR))
        if r.returncode:
            FAILED.add(want)
        log('auto-update %s -> %s: %s' % (have, want, (r.stdout + r.stderr).strip().splitlines()[-1][:200] if (r.stdout + r.stderr).strip() else r.returncode))
    except Exception as e:
        log('auto-update check failed: %s' % e)


def main():
    global CAR, GOOD, TIMEOUT
    state = None
    while True:
        now = None
        for cand in candidates():
            CAR = cand
            TIMEOUT = 30 if cand == GOOD else 6   # a known-good address gets patience, a guess is quick
            try:
                pull_once()
                now = 'ok'
                GOOD = cand
                sync_payload()
                break
            except Exception as e:  # car off / asleep / app not open: try the next, quiet until it changes
                now = 'unreachable (%s)' % (getattr(e, 'reason', None) or e)
        if now is None:
            now = 'no car found on the tailnet'
        if now != state:
            sys.stderr.write('%s car %s: %s\n' % (datetime.now().isoformat(timespec='seconds'), CAR, now))
            state = now
        time.sleep(PULL_S)


if __name__ == '__main__':
    main()
