#!/usr/bin/env python3
"""Car Browser proxy: does the network work the head unit asks for, as a proxy, and hands back DATA.

The head unit cannot dial this host, so this collects its requests over Tailscale (the app's port 8774, /req long-poll)
and answers them (/resp). Nothing is rendered here: the car lays out text and decodes video itself.

  yt_search {q}      -> {results: [{id, title, channel, duration}]}
  yt_play {id}       -> {ok}; then YouTube's original H.264 + AAC files are forwarded to /tube/* (yt-send.py)
  web_get {url | q}  -> {url, title, items: [{t: 'h'|'p'|'a'|'li', text, href?}]}  (q: a DuckDuckGo search)

Runs as a service (car-browser-proxy.service.example). The car is found like receiver.py finds it.
"""
import html, html.parser, http.client, importlib.util, json, os, re, subprocess, sys, threading, time, traceback
import urllib.parse, urllib.request
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get('CB_TUBE_PORT', '8774'))
UA = 'CarBrowser/0.4 (in-car text browser; personal use)'


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


receiver = load('receiver', 'receiver.py')
ytsend = load('ytsend', 'yt-send.py')
fmp4 = load('fmp4', 'fmp4.py')


def log(m):
    sys.stderr.write('%s %s\n' % (datetime.now().isoformat(timespec='seconds'), m))
    sys.stderr.flush()


# ---------------------------------------------------------------- YouTube
def yt_search(q):
    q = (q or '').strip() or 'music'
    r = ytsend.ytdlp('--flat-playlist', '-J', 'ytsearch15:' + q)
    data = json.loads(r.stdout or '{}')
    out = []
    for e in data.get('entries') or []:
        if not e.get('id') or e.get('live_status') == 'is_live':
            continue
        out.append({'id': e['id'], 'title': e.get('title') or e['id'], 'channel': e.get('channel') or e.get('uploader') or '',
                    'duration': int(e.get('duration') or 0)})
    return {'q': q, 'results': out}


CHUNK = 1 << 20


def put_bytes(host, path, data, timeout=120):
    c = http.client.HTTPConnection(host, PORT, timeout=timeout)
    c.request('PUT', path, body=data, headers={'Content-Type': 'application/octet-stream', 'Content-Length': str(len(data))})
    r = c.getresponse()
    return r.status, r.read().decode('utf-8', 'replace')


INFO = {}


def yt_info(vid):
    """yt-dlp's formats for a video, kept 1 h (its stream URLs last ~6 h): a scrub or resume then starts in ~1 s, not ~5"""
    hit = INFO.get(vid)
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    info = json.loads(ytsend.ytdlp('-J', 'https://www.youtube.com/watch?v=' + vid).stdout)
    INFO[vid] = (time.time(), info)
    return info


def yt_play(host, vid, start_ms=0):
    """A session from start_ms: the audio cut there (original packets, -c copy), then the video as YouTube's own bytes:
    the file's header (ftyp + moov) and the fragments from the one holding start_ms, in 1 MB chunks the car takes as it
    plays. Stops when the car refuses a chunk (a newer session, a pause, a stop)."""
    url = 'https://www.youtube.com/watch?v=' + vid
    sid = '%d%03d' % (time.time(), int(time.time() * 1000) % 1000)
    t0 = time.time()
    try:
        info = yt_info(vid)
        fmts = info.get('formats', [])
        vs = [f for f in fmts if (f.get('vcodec') or '').startswith('avc1') and f.get('acodec') in (None, 'none') and (f.get('height') or 0) <= 720
              and (f.get('fps') or 30) <= 30 and f.get('protocol') in ('https', 'http') and f.get('url')]
        aus = [f for f in fmts if (f.get('acodec') or '').startswith('mp4a') and f.get('vcodec') in (None, 'none')]
        if not vs or not aus:
            raise RuntimeError('no H.264 + AAC formats')
        v = max(vs, key=lambda f: ((f.get('height') or 0), (f.get('tbr') or 0)))
        # stereo AAC (itag 140, ~128 kbps): the 5.1 track is 3x the bytes, and every scrub sends the audio again
        a = max(aus, key=lambda f: ((f.get('audio_channels') or 2) <= 2, f.get('format_id') == '140', -(f.get('abr') or 0)))
        d = os.path.join(ytsend.CACHE, vid); os.makedirs(d, exist_ok=True)
        ap = os.path.join(d, 'audio.' + a['ext'])
        if not os.path.exists(ap):
            r = ytsend.ytdlp('-f', a['format_id'], '-o', ap, url)
            if r.returncode or not os.path.exists(ap):
                raise RuntimeError('audio download: ' + r.stderr[-300:])
        # the video's index first: the scrub lands on a fragment start (the player skips frames before start_ms)
        read = fmp4.http_reader(v['url'])
        idx = fmp4.index(read)
        off, frag_t = fmp4.frag_at(idx, start_ms / 1000.0)
        # audio from start_ms: the original AAC packets cut (no re-encode)
        if start_ms > 0:
            cut = os.path.join(d, 'audio-cut-%s.m4a' % sid)   # one per session: two scrubs may overlap
            r = subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', '%.3f' % (start_ms / 1000.0), '-i', ap, '-c', 'copy', '-f', 'mp4', cut], capture_output=True, text=True, timeout=60)
            if r.returncode:
                raise RuntimeError('audio cut: ' + r.stderr[-300:])
            audio = open(cut, 'rb').read()
            os.unlink(cut)
        else:
            audio = open(ap, 'rb').read()
        dur_ms = int((info.get('duration') or idx['duration']) * 1000)
        q = urllib.parse.urlencode({'sid': sid, 'vid': vid, 'title': info.get('title', vid), 'start': int(start_ms), 'dur': dur_ms})
        st, body = put_bytes(host, '/tube/audio?' + q, audio)
        if st != 200:
            raise RuntimeError('car refused the audio: %s %s' % (st, body[:200]))
        # video: header, then the fragments from `off`, read from YouTube by range as the car takes them
        size = int(v.get('filesize') or 0) or (idx['frags'][-1]['off'] + idx['frags'][-1]['size'])
        init = read(0, idx['init'][1])
        pos, n, sent = off, 0, 0
        pending = init
        while True:
            want = min(CHUNK, size - pos)
            if want > 0:
                pending += read(pos, want)
                pos += want
            last = pos >= size
            n += 1
            st, body = put_bytes(host, '/tube/chunk?sid=%s&n=%d%s' % (sid, n, '&last=1' if last else ''), pending)
            sent += len(pending)
            pending = b''
            if st != 200:
                log('yt_play %s from %d s: car stopped taking chunks (%s) after %d chunks, %.1f MB' % (vid, start_ms // 1000, st, n, sent / 1e6))
                return
            if last:
                break
        log('yt_play %s from %d s: all %.1f MB sent in %.0f s' % (vid, start_ms // 1000, sent / 1e6, time.time() - t0))
    except BaseException as e:   # SystemExit included
        log('yt_play %s from %d s failed: %s' % (vid, (start_ms or 0) // 1000, e))


# ---------------------------------------------------------------- web pages as text
class Text(html.parser.HTMLParser):
    SKIP = {'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'form', 'button', 'select', 'nav', 'footer', 'header', 'aside'}
    BLOCK = {'p', 'div', 'section', 'article', 'br', 'tr', 'table', 'ul', 'ol', 'dd', 'dt', 'blockquote', 'pre', 'figcaption', 'main'}

    def __init__(self, base):
        super().__init__(convert_charrefs=True)
        self.base = base; self.items = []; self.buf = []; self.kind = 'p'; self.skip = 0; self.link = None; self.title = ''; self.in_title = False

    def flush(self):
        t = re.sub(r'\s+', ' ', ''.join(self.buf)).strip()
        if t:
            self.items.append({'t': self.kind, 'text': t[:2000]})
        self.buf = []; self.kind = 'p'

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in self.SKIP:
            self.skip += 1; return
        if tag == 'title':
            self.in_title = True; return
        if self.skip:
            return
        if tag in ('h1', 'h2', 'h3', 'h4'):
            self.flush(); self.kind = 'h'
        elif tag == 'li':
            self.flush(); self.kind = 'li'
        elif tag in self.BLOCK:
            self.flush()
        elif tag == 'a' and a.get('href') and not a['href'].startswith(('javascript:', '#', 'mailto:')):
            self.flush(); self.link = {'href': urllib.parse.urljoin(self.base, a['href']), 'buf': []}

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1); return
        if tag == 'title':
            self.in_title = False; return
        if self.skip:
            return
        if tag == 'a' and self.link:
            t = re.sub(r'\s+', ' ', ''.join(self.link['buf'])).strip()
            if t:
                self.items.append({'t': 'a', 'text': t[:300], 'href': self.link['href']})
            self.link = None
        elif tag in ('h1', 'h2', 'h3', 'h4', 'li') or tag in self.BLOCK:
            self.flush()

    def handle_data(self, d):
        if self.in_title:
            self.title += d; return
        if self.skip:
            return
        (self.link['buf'] if self.link else self.buf).append(d)


def fetch_url(url):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.8'})
    with urllib.request.urlopen(req, timeout=20) as r:
        ctype = r.headers.get('Content-Type', '')
        body = r.read(6_000_000)
        cs = r.headers.get_content_charset() or 'utf-8'
        return r.geturl(), ctype, body.decode(cs, 'replace')


def web_get(url=None, q=None):
    if q:
        url = 'https://lite.duckduckgo.com/lite/?' + urllib.parse.urlencode({'q': q})
    if not re.match(r'^https?://', url or ''):
        url = 'https://' + (url or '')
    final, ctype, body = fetch_url(url)
    if 'html' not in ctype and 'xml' not in ctype:
        return {'url': final, 'title': final, 'items': [{'t': 'p', 'text': 'This is not a web page (%s).' % ctype}]}
    p = Text(final)
    p.feed(body); p.flush()
    items = p.items
    if q:   # DuckDuckGo results: the result links (their redirect unwrapped) and the snippets after them
        out = []; started = False
        for it in items:
            if it['t'] == 'a':
                h = it['href']
                m = re.search(r'[?&]uddg=([^&]+)', h)
                if not m:
                    continue
                h = urllib.parse.unquote(m.group(1))
                if 'duckduckgo.com' in h or 'duckduckgo.com/y.js' in h:
                    continue
                started = True
                out.append(dict(it, href=h))
            elif started and len(it['text']) > 40 and not re.match(r'^(https?://|www\.)', it['text']):
                out.append(dict(it, t='p'))
        items = out
        p.title = 'Search: ' + q
    # merge runs of short link-only lines (menus) out of the way: keep the first 600 items
    return {'url': final, 'title': html.unescape(p.title.strip()) or final, 'items': items[:600]}


# ---------------------------------------------------------------- the loop
def answer(host, req):
    kind = req.get('kind')
    try:
        if kind == 'yt_search':
            out = yt_search(req.get('q'))
        elif kind == 'yt_play':
            threading.Thread(target=yt_play, args=(host, req.get('vid') or req['id'], int(req.get('start') or 0)), daemon=True).start()
            out = {'ok': True}
        elif kind == 'web_get':
            out = web_get(req.get('url'), req.get('q'))
        else:
            out = {'error': 'unknown request ' + str(kind)}
    except Exception as e:
        log('%s failed: %s' % (kind, traceback.format_exc(limit=2)))
        out = {'error': str(e)[:300]}
    try:
        c = http.client.HTTPConnection(host, PORT, timeout=30)
        c.request('POST', '/resp?id=%s' % req['id'], json.dumps(out), {'Content-Type': 'application/json'})
        c.getresponse().read()
    except Exception as e:
        log('answer %s: %s' % (kind, e))
    log('%s %s -> %s' % (kind, json.dumps({k: v for k, v in req.items() if k not in ('id', 'kind')})[:120], 'error ' + out['error'] if 'error' in out else 'ok'))


def find_car():
    """the app's port 8774 answering anything at all (a tailnet peer named like the car, or the CB_CAR hint)"""
    for c in receiver.candidates():
        host = urllib.parse.urlparse(c).hostname
        try:
            cn = http.client.HTTPConnection(host, PORT, timeout=6)
            cn.request('GET', '/')
            cn.getresponse().read()
            return host
        except Exception:
            continue
    raise RuntimeError('Car Browser is not reachable on port %d (car asleep or app closed)' % PORT)


def main():
    host = None; state = None
    while True:
        try:
            if not host:
                host = find_car()
            c = http.client.HTTPConnection(host, PORT, timeout=40)
            c.request('GET', '/req?wait=25')
            reqs = json.loads(c.getresponse().read() or b'[]')
            if not isinstance(reqs, list):   # older car code: no request channel yet (the receiver updates it)
                if state != 'old':
                    log('car %s runs code without the request channel; waiting for the update' % host); state = 'old'
                time.sleep(15)
                continue
            if state != 'ok':
                log('car %s connected' % host); state = 'ok'
            for r in reqs:
                threading.Thread(target=answer, args=(host, r), daemon=True).start()
        except (Exception, SystemExit) as e:
            if state != 'down':
                log('car not reachable (%s)' % e); state = 'down'
            host = None
            time.sleep(10)


if __name__ == '__main__':
    main()
