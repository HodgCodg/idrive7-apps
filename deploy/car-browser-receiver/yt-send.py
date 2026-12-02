#!/usr/bin/env python3
"""Send a YouTube video to the Car Browser app to play ON THE HEAD UNIT.

  yt-send.py <youtube url> [--offset MS] [--height 720]

This host only fetches YouTube's original files (the H.264 video track and the AAC audio track, as YouTube serves them)
and forwards their bytes over Tailscale to the app's port 8774. Nothing is decoded, rendered or re-encoded here: the
head unit demuxes, decodes and shows it (apps/car_browser/pl_tube.js + native cbtube).

yt-dlp: CB_YTDLP, else ~/.local/share/car-browser/venv/bin/yt-dlp. The car is found like receiver.py finds it.
"""
import argparse, http.client, importlib.util, json, os, subprocess, sys, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
YTDLP = os.environ.get('CB_YTDLP', os.path.expanduser('~/.local/share/car-browser/venv/bin/yt-dlp'))
CACHE = os.environ.get('CB_YT_CACHE', os.path.expanduser('~/.cache/car-browser/yt'))
PORT = int(os.environ.get('CB_TUBE_PORT', '8774'))

spec = importlib.util.spec_from_file_location('receiver', os.path.join(HERE, 'receiver.py'))
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)


def ytdlp(*args):
    return subprocess.run([YTDLP, '--js-runtimes', 'node', '--no-warnings', '-q', *args], capture_output=True, text=True, timeout=900)


def fetch(url, height):
    info = json.loads(ytdlp('-J', url).stdout)
    vid = info['id']
    d = os.path.join(CACHE, vid)
    os.makedirs(d, exist_ok=True)
    fmts = info.get('formats', [])
    # H.264 video-only at most `height` and 30 fps (the head unit decodes it in software), AAC audio
    vs = [f for f in fmts if (f.get('vcodec') or '').startswith('avc1') and f.get('acodec') in (None, 'none') and (f.get('height') or 0) <= height and (f.get('fps') or 30) <= 30]
    aus = [f for f in fmts if (f.get('acodec') or '').startswith('mp4a') and f.get('vcodec') in (None, 'none')]
    if not vs or not aus:
        raise SystemExit('no H.264 <=%dp + AAC formats for this video' % height)
    v = max(vs, key=lambda f: ((f.get('height') or 0), (f.get('tbr') or 0)))
    a = max(aus, key=lambda f: (f.get('abr') or 0))
    out = {}
    for kind, f in (('audio', a), ('video', v)):
        p = os.path.join(d, '%s.%s' % (kind, f['ext']))
        if not os.path.exists(p):
            t0 = time.time()
            r = ytdlp('-f', f['format_id'], '-o', p, url)
            if r.returncode or not os.path.exists(p):
                raise SystemExit('download %s failed: %s' % (kind, r.stderr[-400:]))
            print('  fetched %s %s (%.1f MB) in %.1f s' % (kind, f['format_id'], os.path.getsize(p) / 1e6, time.time() - t0))
        out[kind] = p
    return info.get('title', vid), out, v


def put(host, path, file, ctype):
    size = os.path.getsize(file)
    c = http.client.HTTPConnection(host, PORT, timeout=600)
    c.putrequest('PUT', path)
    c.putheader('Content-Type', ctype)
    c.putheader('Content-Length', str(size))
    c.endheaders()
    t0 = time.time(); sent = 0; last = 0
    with open(file, 'rb') as f:
        while True:
            b = f.read(256 * 1024)
            if not b:
                break
            c.send(b); sent += len(b)
            if time.time() - last > 2:
                last = time.time()
                print('  %s %.1f/%.1f MB  %.1f Mbit/s' % (path.split('?')[0], sent / 1e6, size / 1e6, sent * 8 / 1e6 / max(0.001, time.time() - t0)))
    r = c.getresponse()
    body = r.read().decode()
    print('  %s done: %s in %.1f s' % (path.split('?')[0], body[:200], time.time() - t0))
    return r.status, body


def find_car():
    for c in receiver.candidates():
        host = urllib.parse.urlparse(c).hostname
        try:
            cn = http.client.HTTPConnection(host, PORT, timeout=6)
            cn.request('GET', '/tube/state')
            r = cn.getresponse()
            if r.status == 200:
                return host, json.loads(r.read())
        except Exception:
            continue
    raise SystemExit('the app is not reachable on port %d (is Car Browser open?)' % PORT)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('url')
    ap.add_argument('--offset', type=int, default=0, help='ms the picture is advanced against the sound')
    ap.add_argument('--height', type=int, default=720)
    a = ap.parse_args()
    host, st = find_car()
    print('car', host, 'tube', st.get('phase'))
    title, files, v = fetch(a.url, a.height)
    print('sending "%s" (%sx%s %s)' % (title, v.get('width'), v.get('height'), v.get('vcodec')))
    q = urllib.parse.urlencode({'title': title, 'offset': a.offset})
    put(host, '/tube/audio?' + q, files['audio'], 'audio/mp4')
    put(host, '/tube/video', files['video'], 'video/mp4')


if __name__ == '__main__':
    main()
