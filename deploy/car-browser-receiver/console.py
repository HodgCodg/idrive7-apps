#!/usr/bin/env python3
"""Car Browser console: one web page on the owner's server with every control for the head-unit app.

  python3 console.py            http://<this host>:8776/   (CB_CONSOLE_PORT; listens on all interfaces: LAN + Tailscale.
                                Do not forward it to the internet: there is no login.)

Status of the car and the server services, code updates (push / roll back / auto-push), the speed rule, the self-tests,
YouTube on the car (play, stop, sync offset), a web page as the car gets it, the car's reports and the services' logs.
"""
import base64
import glob, http.client, http.server, importlib.util, json, os, re, subprocess, sys, threading, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get('CB_CONSOLE_PORT', '8776'))
REPORTS = os.environ.get('CB_REPORTS', os.path.expanduser('~/car-browser-reports'))
AUTO_OFF = os.path.expanduser('~/.car-browser-ota/auto-push-off')   # receiver.py skips auto-push while this exists
UNITS = ['car-browser-receiver', 'car-browser-proxy', 'car-browser-console']


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


receiver = load('receiver', 'receiver.py')
proxy = load('proxy', 'proxy.py')
otapush = load('ota_push', 'ota-push.py')

STATE = {'host': None, 'jobs': []}
ENGINE = os.environ.get('CB_ENGINE_DIR', os.path.join(HERE, '..', '..', 'native', 'car-browser', 'out', 'engine'))


def engine_push(force=False):
    """stream the web engine (native/car-browser/build-engine.sh) to the car as a .tar.gz; it unpacks as it arrives"""
    eng = os.path.abspath(ENGINE)
    if not os.path.exists(os.path.join(eng, 'chrome-headless-shell')):
        raise RuntimeError('no engine built: run native/car-browser/build-engine.sh')
    h = car_host()
    if not h:
        raise RuntimeError('car not reachable')
    want = open(os.path.join(eng, 'VERSION')).read().strip() if os.path.exists(os.path.join(eng, 'VERSION')) else None
    st = car(8774, '/web/engine')   # check first: never send 114 MB the car does not need
    if st.get('installing'):
        return 'not sent: the car is installing already (%.0f MB in)' % (st.get('bytes', 0) / 1e6)
    if st.get('installed') and st.get('version') == want and not force:
        return 'not sent: the car has engine %s already (use reinstall to force)' % want
    if want and want.endswith('-full'):
        if not st.get('rootInstaller'):
            return 'not sent: the car has no root installer yet (car-browser-gpu tool 1.1.0 from the Store, and a Car Browser update)'
        return engine_push_signed(h, eng, want)
    p = subprocess.Popen(['tar', '-C', os.path.dirname(eng), '-czf', '-', os.path.basename(eng)], stdout=subprocess.PIPE)
    sent = [0]

    def chunks():
        while True:
            b = p.stdout.read(256 * 1024)
            if not b:
                return
            sent[0] += len(b)
            yield b
    t0 = time.time()
    c = http.client.HTTPConnection(h, 8774, timeout=900)
    c.request('PUT', '/web/engine', body=chunks(), headers={'Content-Type': 'application/gzip'}, encode_chunked=True)
    body = c.getresponse().read().decode('utf-8', 'replace')
    p.wait(timeout=60)
    return 'sent %.1f MB in %.0f s: %s' % (sent[0] / 1e6, time.time() - t0, body[:800])


def engine_push_signed(h, eng, want):
    """full Chrome (build-engine-full.sh, VERSION <v>-full) is bigger than the app's disk quota: it goes, signed with
    the OTA key, to the car-browser-gpu tool's root installer (the app forwards it over a local socket)"""
    import hashlib
    tgz = os.path.join(os.path.dirname(eng), 'engine-full.tar.gz')
    stamp = os.path.join(eng, 'VERSION')
    if not os.path.exists(tgz) or os.path.getmtime(tgz) < os.path.getmtime(stamp):
        subprocess.run(['tar', '-C', os.path.dirname(eng), '-czf', tgz + '.part', os.path.basename(eng)], check=True)
        os.replace(tgz + '.part', tgz)
    sha = hashlib.sha256()
    with open(tgz, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            sha.update(b)
    size = os.path.getsize(tgz)
    manifest = json.dumps({'app': 'car_browser-engine', 'version': want, 'sha256': sha.hexdigest(), 'size': size}, sort_keys=True)
    key = os.path.expanduser('~/.car-browser-ota/ota-private.pem')
    sig = base64.b64encode(subprocess.run(['openssl', 'dgst', '-sha256', '-sign', key], input=manifest.encode(), capture_output=True, check=True).stdout).decode()
    t0 = time.time()
    c = http.client.HTTPConnection(h, 8774, timeout=1800)
    c.putrequest('PUT', '/web/engine')
    c.putheader('Content-Type', 'application/gzip')
    c.putheader('Content-Length', str(size))
    c.putheader('X-Engine-Manifest', manifest)
    c.putheader('X-Engine-Sig', sig)
    c.endheaders()
    with open(tgz, 'rb') as f:
        for b in iter(lambda: f.read(256 * 1024), b''):
            c.send(b)
    body = c.getresponse().read().decode('utf-8', 'replace')
    return 'sent %.1f MB (signed, to the root installer) in %.0f s: %s' % (size / 1e6, time.time() - t0, body[:800])


def job(name, fn):
    """run fn in the background; its result shows in the page's activity list"""
    j = {'name': name, 'start': time.time(), 'done': None, 'out': ''}
    STATE['jobs'] = ([j] + STATE['jobs'])[:20]

    def run():
        try:
            j['out'] = str(fn())[-3000:]
        except BaseException as e:
            j['out'] = 'ERROR: %s' % e
        j['done'] = time.time()
    threading.Thread(target=run, daemon=True).start()
    return j


def car_host():
    h = STATE['host']
    if h:
        try:
            c = http.client.HTTPConnection(h, 8773, timeout=4); c.request('GET', '/cb/status'); c.getresponse().read()
            return h
        except Exception:
            STATE['host'] = None
    for c in receiver.candidates():
        host = urllib.parse.urlparse(c).hostname
        try:
            cn = http.client.HTTPConnection(host, 8773, timeout=4); cn.request('GET', '/cb/status'); cn.getresponse().read()
            STATE['host'] = host
            return host
        except Exception:
            continue
    return None


def car(port, path, method='GET', body=None, timeout=8):
    h = car_host()
    if not h:
        raise RuntimeError('car not reachable (car asleep or Car Browser closed)')
    c = http.client.HTTPConnection(h, port, timeout=timeout)
    c.request(method, path, body=body, headers={'Content-Type': 'application/json'} if body else {})
    r = c.getresponse()
    data = r.read()
    try:
        return json.loads(data)
    except Exception:
        return {'status': r.status, 'body': data.decode('utf-8', 'replace')[:500]}


def status():
    out = {'time': time.strftime('%Y-%m-%d %H:%M:%S'), 'services': {}, 'autoPush': not os.path.exists(AUTO_OFF)}
    for u in UNITS:
        out['services'][u] = subprocess.run(['systemctl', 'is-active', u], capture_output=True, text=True).stdout.strip()
    try:
        _, text, _ = otapush.build()
        m = json.loads(text)
        out['build'] = {'content': m['content'], 'files': len(m['files']), 'bytes': sum(f['size'] for f in m['files'])}
    except Exception as e:
        out['build'] = {'error': str(e)}
    out['car'] = {'host': None}
    try:
        h = car_host()
        out['car']['host'] = h
        if h:
            out['car']['status'] = car(8773, '/cb/status')
            try:
                out['car']['tube'] = car(8774, '/tube/state')
                out['car']['rule'] = car(8774, '/dev/speed-rule')   # no arguments: reads, changes nothing
                try:
                    out['car']['engine'] = car(8774, '/web/engine')
                except Exception:
                    out['car']['engine'] = None
                out['car']['side'] = True
            except Exception as e:
                out['car']['side'] = False; out['car']['sideError'] = str(e)
    except Exception as e:
        out['car']['error'] = str(e)
    files = sorted(glob.glob(os.path.join(REPORTS, '*.json')), key=os.path.getmtime, reverse=True)[:60]
    out['reports'] = [{'name': os.path.basename(f), 'size': os.path.getsize(f), 'time': time.strftime('%m-%d %H:%M:%S', time.localtime(os.path.getmtime(f)))} for f in files]
    out['jobs'] = [{'name': j['name'], 'age': int(time.time() - j['start']), 'done': j['done'] is not None, 'out': j['out']} for j in STATE['jobs']]
    return out


def run_py(script, *args):
    r = subprocess.run([sys.executable, os.path.join(HERE, script), *args], capture_output=True, text=True, timeout=900,
                       env=dict(os.environ, PYTHONDONTWRITEBYTECODE='1'))
    return (r.stdout + r.stderr).strip() or 'exit %d' % r.returncode


def action(a, q):
    if a == 'push':
        return job('push code to car', lambda: run_py('ota-push.py'))
    if a == 'push-dry':
        return job('what would be pushed', lambda: run_py('ota-push.py', '--dry-run'))
    if a == 'rollback':
        return job('roll back car code', lambda: run_py('ota-push.py', '--rollback'))
    if a == 'auto-push':
        if q.get('on') == '1':
            if os.path.exists(AUTO_OFF):
                os.remove(AUTO_OFF)
        else:
            os.makedirs(os.path.dirname(AUTO_OFF), exist_ok=True); open(AUTO_OFF, 'w').close()
        return {'autoPush': not os.path.exists(AUTO_OFF)}
    if a == 'engine-install':
        return job('install web engine on car', lambda: engine_push(q.get('force') == '1'))
    if a == 'engine-test':
        return job('web engine test on car', lambda: json.dumps(car(8774, '/web/test', 'POST', timeout=300))[:3000])
    if a == 'run-tests':
        return car(8773, '/cb/run')
    if a == 'speed-rule':
        return car(8774, '/dev/speed-rule?' + ('on=1' if q.get('on') == '1' else 'off_hours=%d' % max(0, min(12, int(q.get('hours', '2'))))))
    if a == 'stop':
        return car(8774, '/tube/stop', 'POST')
    if a in ('pause', 'resume'):
        return car(8774, '/tube/' + a, 'POST')
    if a == 'seek':
        return car(8774, '/tube/seek?ms=%d' % int(float(q.get('s') or 0) * 1000), 'POST')
    if a == 'play':
        target = (q.get('url') or '').strip()
        start_ms = int(float(q.get('offset') or 0) * 1000)   # the field is 'start at (s)'
        m = re.search(r'(?:v=|youtu\.be/|shorts/)([\w-]{11})', target)
        if not m:   # search words: play the first result
            res = proxy.yt_search(target).get('results') or []
            if not res:
                raise RuntimeError('no YouTube results for ' + target)
            vid, title = res[0]['id'], res[0]['title']
        else:
            vid, title = m.group(1), target
        h = car_host()
        if not h:
            raise RuntimeError('car not reachable')
        return job('play on car: ' + title[:60], lambda: (proxy.yt_play(h, vid, start_ms), 'sent ' + vid)[1])
    if a == 'web':
        t = (q.get('url') or '').strip()
        is_url = re.match(r'^(https?://)?[\w-]+(\.[\w-]+)+(/\S*)?$', t) and ' ' not in t
        return proxy.web_get(url=t) if is_url else proxy.web_get(q=t)
    if a == 'yt-search':
        return proxy.yt_search(q.get('q', ''))
    if a == 'report':
        n = os.path.basename(q.get('name', ''))
        with open(os.path.join(REPORTS, n)) as f:
            return json.load(f)
    if a == 'logs':
        u = q.get('unit', '')
        if u not in UNITS:
            raise RuntimeError('unknown unit')
        return {'log': subprocess.run(['journalctl', '-u', u, '-n', '150', '--no-pager', '-o', 'short-iso'], capture_output=True, text=True).stdout}
    if a == 'restart':
        u = q.get('unit', '')
        if u not in UNITS or u == 'car-browser-console':
            raise RuntimeError('unknown unit')
        pw = os.environ.get('CB_SUDO_PASSFILE')   # set only in the installed unit; without it, passwordless sudo
        cmd = ['sudo', '-S', '-p', '', 'systemctl', 'restart', u] if pw else ['sudo', '-n', 'systemctl', 'restart', u]
        r = subprocess.run(cmd, input=(open(pw).read().strip() + '\n') if pw else None, capture_output=True, text=True, timeout=60)
        return {'ok': r.returncode == 0, 'out': (r.stdout + r.stderr).strip() or 'restarted'}
    raise RuntimeError('unknown action ' + a)


PAGE = r'''<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Car Browser console</title><style>
:root{--bg:#0d0f12;--card:#161a20;--edge:#262c35;--text:#e8ecf1;--dim:#8d96a3;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171;--acc:#7cc4ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;align-items:center;gap:16px;padding:14px 20px;border-bottom:1px solid var(--edge)}h1{font-size:18px;margin:0}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:16px;padding:16px 20px}
section{background:var(--card);border:1px solid var(--edge);border-radius:10px;padding:14px 16px}h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--dim);margin:0 0 10px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0}button{background:#222934;color:var(--text);border:1px solid #344050;border-radius:7px;padding:7px 12px;cursor:pointer;font:inherit}
button:hover{border-color:var(--acc)}button.pri{background:#1d3a55;border-color:#2f6ea3}button.bad{border-color:#7f3434}
input,select{background:#0f1318;color:var(--text);border:1px solid #344050;border-radius:7px;padding:7px 9px;font:inherit}input.wide{flex:1;min-width:200px}
.k{color:var(--dim)}.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.mono{font:12px/1.4 ui-monospace,Menlo,Consolas,monospace}
pre{white-space:pre-wrap;word-break:break-word;background:#0f1318;border:1px solid var(--edge);border-radius:7px;padding:10px;max-height:420px;overflow:auto;margin:8px 0 0}
table{width:100%;border-collapse:collapse}td{padding:4px 6px;border-bottom:1px solid var(--edge);vertical-align:top}a{color:var(--acc);cursor:pointer;text-decoration:none}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px}.wide-sec{grid-column:1/-1}
</style></head><body>
<header><h1>Car Browser console</h1><span id="clock" class="k"></span><span id="carline"></span></header>
<main>
<section><h2>Car</h2><div id="car"></div><div class="row"><button onclick="act('run-tests')">Run self-tests on car</button><button onclick="refresh()">Refresh</button></div></section>
<section><h2>Car code (over the air)</h2><div id="code"></div>
<div class="row"><button class="pri" onclick="act('push')">Push latest build now</button><button onclick="act('push-dry')">What would be sent</button><button class="bad" onclick="if(confirm('Roll the car back to its previous code?'))act('rollback')">Roll back</button></div>
<div class="row"><span class="k">Auto-push when the car comes online:</span> <b id="auto"></b> <button onclick="act('auto-push',{on:1})">On</button><button onclick="act('auto-push',{on:0})">Off</button></div></section>
<section><h2>Speed rule (picture hidden while moving)</h2><div id="rule" class="k">Switch it off for bench testing: for N hours, or 0 = until you switch it back on (survives app restarts).</div>
<div class="row"><select id="hours"><option value="0">0 (until switched on)</option><option>1</option><option selected>2</option><option>4</option><option>8</option><option>12</option></select><span class="k">hours</span>
<button class="bad" onclick="act('speed-rule',{hours:v('hours')})">Switch off</button><button onclick="act('speed-rule',{on:1})">Switch back on</button></div></section>
<section><h2>YouTube on the car</h2><div class="row"><input id="yt" class="wide" placeholder="YouTube link or search words"><input id="off" style="width:90px" placeholder="start at (s)"></div>
<div class="row"><button class="pri" onclick="act('play',{url:v('yt'),offset:v('off')||0})">Play on car</button><button onclick="search()">Search</button><button onclick="act('pause')">Pause</button><button onclick="act('resume')">Resume</button><button onclick="act('seek',{s:v('off')||0})">Seek to start-at</button><button class="bad" onclick="act('stop')">Stop</button></div>
<div id="tube" class="mono"></div><div id="results"></div></section>
<section><h2>Web page as the car gets it</h2><div class="row"><input id="web" class="wide" placeholder="address or search words"><button onclick="web()">Fetch</button></div><div id="webout"></div></section>
<section><h2>Web engine on the car (Chrome headless)</h2><div id="engine" class="k"></div><div class="row"><button onclick="if(confirm('Send the ~100 MB engine to the car over its connection?'))act('engine-install')">Install / update engine</button><button onclick="act('engine-test')">Run engine test</button></div></section>
<section><h2>Server services</h2><table id="svc"></table><pre id="log" style="display:none"></pre></section>
<section><h2>Activity</h2><div id="jobs"></div></section>
<section class="wide-sec"><h2>Car reports</h2><table id="reports"></table><pre id="report" style="display:none"></pre></section>
</main><script>
const v=id=>document.getElementById(id).value, $=id=>document.getElementById(id), esc=s=>String(s==null?'':s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
async function api(a,q){const r=await fetch('/api/'+a+'?'+new URLSearchParams(q||{}),{method:'POST'});const j=await r.json();if(j.error)throw new Error(j.error);return j}
async function act(a,q){try{const j=await api(a,q);if(j&&j.name===undefined&&a!=='auto-push')alert(JSON.stringify(j,null,1).slice(0,1500));}catch(e){alert(e.message)}refresh()}
async function search(){try{const j=await api('yt-search',{q:v('yt')});$('results').innerHTML='<table>'+j.results.map(r=>`<tr><td><a onclick="act('play',{url:'https://youtu.be/${r.id}',offset:v('off')||0})">${esc(r.title)}</a><br><span class=k>${esc(r.channel)}</span></td><td class=k>${Math.floor(r.duration/60)}:${String(r.duration%60).padStart(2,'0')}</td></tr>`).join('')+'</table>'}catch(e){alert(e.message)}}
async function web(){$('webout').innerHTML='<span class=k>loading...</span>';try{const j=await api('web',{url:v('web')});$('webout').innerHTML=`<p><b>${esc(j.title)}</b><br><span class=k>${esc(j.url)} - ${j.items.length} items</span></p><pre>`+j.items.slice(0,200).map(i=>i.t==='a'?'['+esc(i.text)+'] -> '+esc(i.href):(i.t==='h'?'## ':i.t==='li'?' - ':'')+esc(i.text)).join('\n')+'</pre>'}catch(e){$('webout').innerHTML='<span class=bad>'+esc(e.message)+'</span>'}}
async function showReport(n){const j=await api('report',{name:n});$('report').style.display='block';$('report').textContent=n+'\n'+JSON.stringify(j,null,1)}
async function logs(u){const j=await api('logs',{unit:u});$('log').style.display='block';$('log').textContent=j.log;$('log').scrollTop=1e9}
async function refresh(){let s;try{s=await (await fetch('/api/status')).json()}catch(e){return}
 $('clock').textContent=s.time;const c=s.car||{},st=c.status||{},p=st.payload||{},tb=c.tube||{},ru=c.rule;
 $('rule').innerHTML=ru?(ru.off?'<b class=bad>OFF</b> '+(ru.forever?'until switched back on':'until '+esc(new Date(ru.until).toLocaleString()))+' (the car shows SPEED RULE OFF)':'<b class=ok>ON</b> (picture hidden only while the car moves)'):'<span class=k>Unknown: car offline or running older code.</span>';
 $('carline').innerHTML=c.host?'<span class="dot" style="background:var(--ok)"></span>car online':'<span class="dot" style="background:var(--bad)"></span>car offline';
 $('car').innerHTML=c.host?`<table><tr><td class=k>Store build</td><td>${esc(st.version)} (shell ${esc(st.shell)})</td></tr><tr><td class=k>Requests port</td><td>${c.side?'<span class=ok>reachable</span>':'<span class=warn>not reachable</span>'}</td></tr><tr><td class=k>Reports waiting</td><td>${esc(st.queued)}</td></tr></table>`:'<span class=k>'+esc(c.error||'Car asleep or Car Browser closed.')+'</span>';
 const same=p.content&&s.build&&p.content===s.build.content;
 $('code').innerHTML=`<table><tr><td class=k>Car runs</td><td class=mono>${esc(p.kind==='ota'?p.content:p.kind||'-')}${p.pending?' <span class=warn>(proving itself)</span>':''}</td></tr><tr><td class=k>Latest build</td><td class=mono>${esc(s.build.content||s.build.error)} <span class=k>${s.build.files||''} files, ${((s.build.bytes||0)/1e6).toFixed(1)} MB</span> ${c.host?(same?'<span class=ok>up to date</span>':'<span class=warn>newer than car</span>'):''}</td></tr></table>`;
 const en=c.engine;$('engine').innerHTML=!c.host?'car offline':!en?'car runs code without the engine part':`${en.installed?'<span class=ok>installed</span> '+esc(en.version):en.installing?'<span class=warn>installing</span> '+(en.bytes/1e6).toFixed(0)+' MB received':'<span class=k>not installed</span>'}${en.testing?' <span class=warn>testing...</span>':''}${en.error?'<br><span class=bad>'+esc(en.error)+'</span>':''}<br>pool: ${en.pool?(en.pool.memswUsageMB+' / '+en.pool.memswLimitMB+' MB used (memory+swap), room '+en.pool.roomMB+' MB'):'-'}${en.test?'<pre>'+esc(JSON.stringify({why:en.test.why,skipped:en.test.skipped,stopped:en.test.stopped,pages:(en.test.pages||[]).map(p=>({url:p.url,ms:p.ms,code:p.code,signal:p.signal,png:p.png,peakMB:p.peakDeltaMB,failcnt:p.failcntDelta,err:p.spawnError}))},null,1))+'</pre>':''}`;
 $('auto').innerHTML=s.autoPush?'<span class=ok>on</span>':'<span class=warn>off</span>';
 $('tube').innerHTML=c.host&&tb.phase?`${esc(tb.title||'')} <b>${esc(tb.phase)}</b> ${tb.playingS?Math.floor(tb.playingS/60)+':'+String(tb.playingS%60).padStart(2,'0'):''} <span class=k>audio ${(tb.audioBytes/1e6).toFixed(1)} MB, video ${(tb.videoBytes/1e6).toFixed(1)} MB${tb.videoDone?' (all)':''} ${tb.audioMode?'sound: '+tb.audioMode:''}</span>${tb.error?'<br><span class=bad>'+esc(tb.error)+'</span>':''}`:'';
 $('svc').innerHTML=Object.entries(s.services).map(([u,a])=>`<tr><td>${u}</td><td class="${a==='active'?'ok':'bad'}">${a}</td><td><a onclick="logs('${u}')">log</a>${u!=='car-browser-console'?` &nbsp; <a onclick="act('restart',{unit:'${u}'})">restart</a>`:''}</td></tr>`).join('');
 $('jobs').innerHTML=s.jobs.length?s.jobs.map(j=>`<div><b>${esc(j.name)}</b> <span class=k>${j.done?'done':'running'} - ${j.age}s ago</span>${j.out?'<pre>'+esc(j.out)+'</pre>':''}</div>`).join(''):'<span class=k>nothing yet</span>';
 $('reports').innerHTML=s.reports.map(r=>`<tr><td><a onclick="showReport('${r.name}')">${r.name}</a></td><td class=k>${r.time}</td><td class=k>${(r.size/1024).toFixed(0)} KB</td></tr>`).join('');
}
refresh();setInterval(refresh,5000);
</script></body></html>'''


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, obj, ctype='application/json'):
        b = obj.encode() if isinstance(obj, str) else json.dumps(obj).encode()
        self.send_response(code); self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(b)))
        self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.wfile.write(b)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/':
            return self.send(200, PAGE, 'text/html; charset=utf-8')
        if u.path == '/api/status':
            return self.send(200, status())
        self.send(404, {'error': 'not found'})

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        if not u.path.startswith('/api/'):
            return self.send(404, {'error': 'not found'})
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        try:
            r = action(u.path[5:], q)
            if isinstance(r, dict) and 'start' in r and 'done' in r:   # a background job
                r = {'name': r['name'], 'started': True}
            self.send(200, r)
        except Exception as e:
            self.send(200, {'error': str(e)})


if __name__ == '__main__':
    sys.stderr.write('Car Browser console on :%d\n' % PORT)
    http.server.ThreadingHTTPServer(('0.0.0.0', PORT), H).serve_forever()
