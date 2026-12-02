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

CAR = os.environ.get('CB_CAR')   # http://<car's tailnet address>:8773, set in the service's environment, never committed
if not CAR:
    sys.exit('CB_CAR is not set (http://<car tailnet address>:8773)')
OUT = os.environ.get('CB_OUT', os.path.expanduser('~/car-browser-reports'))
PULL_S = int(os.environ.get('CB_PULL_S', '20'))


def get(path, method='GET'):
    req = urllib.request.Request(CAR + path, method=method, data=b'' if method == 'POST' else None)
    return urllib.request.urlopen(req, timeout=30).read()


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


def main():
    state = None
    while True:
        try:
            pull_once()
            now = 'ok'
        except Exception as e:  # car off / asleep / app not open: quiet until it changes
            now = 'unreachable (%s)' % (getattr(e, 'reason', None) or e)
        if now != state:
            sys.stderr.write('%s car %s: %s\n' % (datetime.now().isoformat(timespec='seconds'), CAR, now))
            state = now
        time.sleep(PULL_S)


if __name__ == '__main__':
    main()
