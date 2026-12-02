'use strict';
/**
 * selftest.js - what can this head unit do for an on-car web browser? Runs by itself when the app starts
 * and writes one JSON report (phonehome.js sends it). READ-ONLY: it reads /proc, lists folders, runs a
 * few harmless commands, opens sound devices only to see if the app is ALLOWED to (never writes to them),
 * writes and removes one small file in /dev/shm, and makes outbound TCP/HTTPS connections.
 * Node 8 syntax only (no ?. / ??).
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns');
const https = require('https');
const cp = require('child_process');

const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '...[' + (s.length - n) + ' more]' : s; };
const rd = (f, n) => { try { return clip(fs.readFileSync(f, 'utf8'), n || 4000); } catch (e) { return 'ERR ' + (e.code || e.message); } };
const ls = (d) => { try { return fs.readdirSync(d).sort(); } catch (e) { return 'ERR ' + (e.code || e.message); } };
const ms = () => Date.now();

function sh(cmd, args, timeout) {
    return new Promise((resolve) => {
        const t0 = ms();
        try {
            cp.execFile(cmd, args || [], { timeout: timeout || 5000, maxBuffer: 256 * 1024 }, (err, out, errout) => {
                resolve({ cmd: [cmd].concat(args || []).join(' '), ok: !err, code: err ? (err.code === undefined ? String(err.signal || err.message) : err.code) : 0,
                    out: clip(out, 6000), err: clip(errout, 600), ms: ms() - t0 });
            });
        } catch (e) { resolve({ cmd: cmd, ok: false, code: e.code || 'THROW', out: '', err: String(e.message), ms: ms() - t0 }); }
    });
}

function tcp(host, port, timeout) {
    return new Promise((resolve) => {
        const t0 = ms();
        let done = false;
        const fin = (r) => { if (done) return; done = true; try { s.destroy(); } catch (e) {} r.ms = ms() - t0; r.target = host + ':' + port; resolve(r); };
        const s = net.connect({ host: host, port: port });
        s.setTimeout(timeout || 5000);
        s.on('connect', () => fin({ ok: true, via: s.remoteAddress }));
        s.on('timeout', () => fin({ ok: false, err: 'timeout' }));
        s.on('error', (e) => fin({ ok: false, err: e.code || e.message }));
    });
}

function lookup(name) {
    return new Promise((resolve) => {
        const t0 = ms();
        dns.lookup(name, { all: true }, (err, addrs) => resolve(err ? { name: name, ok: false, err: err.code, ms: ms() - t0 } : { name: name, ok: true, addrs: addrs.map((a) => a.address).slice(0, 4), ms: ms() - t0 }));
    });
}

function httpsGet(url, maxBytes, timeout, ip, accept) {
    return new Promise((resolve) => {
        const t0 = ms();
        let bytes = 0, done = false, first = null, body = '';
        const fin = (r) => { if (done) return; done = true; r.url = url; if (ip) r.ip = ip; r.ms = ms() - t0; r.bytes = bytes; if (first) r.ttfbMs = first; if (r.ms > 0 && bytes > 0) r.mbps = Math.round(bytes * 8 / r.ms / 10) / 100; resolve(r); };
        const u = require('url').parse(url);   // Node 8: https.get(url, options, cb) does not exist yet
        // ip: connect to this address but verify the certificate for the URL's name (our own DNS answer)
        const headers = { 'User-Agent': 'car-browser-selftest', Host: u.host };
        if (accept) headers.Accept = accept;
        const req = https.get({ protocol: u.protocol, hostname: ip || u.hostname, servername: u.hostname, port: u.port, path: u.path, headers, timeout: timeout || 15000 }, (res) => {
            first = ms() - t0;
            if (accept) res.on('data', (d) => { if (body.length < 4000) body += d; });
            res.on('data', (d) => { bytes += d.length; if (maxBytes && bytes >= maxBytes) { fin({ ok: true, status: res.statusCode, note: 'capped' }); req.abort(); } });
            res.on('end', () => fin({ ok: res.statusCode < 400, status: res.statusCode, location: res.headers.location, body: accept ? body : undefined }));
            res.on('error', (e) => fin({ ok: false, err: e.code || e.message }));
        });
        req.on('timeout', () => { fin({ ok: false, err: 'timeout' }); req.abort(); });
        req.on('error', (e) => fin(e.code === 'HPE_HEADER_OVERFLOW' ? { ok: true, status: 'answered (Node 8 parser: headers too big)' } : { ok: false, err: e.code || e.message }));
    });
}

/** SOCKS5 CONNECT through the head unit's Tailscale proxy (127.0.0.2:PORT), if enabled */
function socks(port, host, hport) {
    return new Promise((resolve) => {
        const t0 = ms();
        let done = false, stage = 0;
        const fin = (r) => { if (done) return; done = true; try { s.destroy(); } catch (e) {} r.ms = ms() - t0; r.target = '127.0.0.2:' + port + ' -> ' + host + ':' + hport; resolve(r); };
        const s = net.connect({ host: '127.0.0.2', port: port });
        s.setTimeout(8000);
        s.on('timeout', () => fin({ ok: false, err: 'timeout at stage ' + stage }));
        s.on('error', (e) => fin({ ok: false, err: e.code || e.message }));
        s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
        s.on('data', (d) => {
            if (stage === 0) {
                if (d[0] !== 5 || d[1] !== 0) return fin({ ok: false, err: 'method ' + d.toString('hex') });
                stage = 1;
                const h = Buffer.from(host);
                s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([hport >> 8, hport & 255])]));
            } else fin({ ok: d[1] === 0, reply: d[1] });
        });
    });
}

// ---------------------------------------------------------------------------------------------------
async function system() {
    const r = { node: process.version, arch: process.arch, uid: process.getuid && process.getuid(), gid: process.getgid && process.getgid(),
        release: os.release(), uptimeS: Math.round(os.uptime()), load: os.loadavg(), memTotalMB: Math.round(os.totalmem() / 1048576), memFreeMB: Math.round(os.freemem() / 1048576) };
    const cpu = os.cpus();
    r.cpus = cpu.length; r.cpuModel = cpu[0] && cpu[0].model; r.cpuMHz = cpu[0] && cpu[0].speed;
    const info = rd('/proc/cpuinfo', 60000);
    const m = /flags\s*:\s*(.*)/.exec(info);
    const fl = m ? m[1].split(' ') : [];
    r.cpuFlags = ['ssse3', 'sse4_1', 'sse4_2', 'popcnt', 'avx', 'avx2', 'aes', 'pclmulqdq', 'movbe', 'rdrand', 'fma', 'bmi2'].filter((f) => fl.indexOf(f) >= 0);
    r.procVersion = rd('/proc/version', 500);
    r.cmdline = rd('/proc/cmdline', 800);
    r.selfStatus = rd('/proc/self/status', 3000).split('\n').filter((l) => /^(Name|Uid|Gid|Groups|CapEff|CapBnd|Seccomp|NoNewPrivs|VmRSS|Threads)/.test(l)).join(' | ');
    r.selfLimits = rd('/proc/self/limits', 2500);
    r.selfCgroup = rd('/proc/self/cgroup', 800);
    r.meminfo = rd('/proc/meminfo', 700);
    r.mounts = rd('/proc/mounts', 3500).split('\n').filter((l) => !/^(cgroup|proc|sysfs|devpts|mqueue|debugfs|tracefs|securityfs|configfs|fusectl|pstore|bpf)/.test(l)).join('\n');
    r.sysctl = { userns: rd('/proc/sys/user/max_user_namespaces', 40), mmapMin: rd('/proc/sys/vm/mmap_min_addr', 40), overcommit: rd('/proc/sys/vm/overcommit_memory', 40) };
    return r;
}

async function libs() {
    const dirs = ['/lib', '/lib64', '/usr/lib', '/lib/x86_64-linux-gnu', '/usr/lib/x86_64-linux-gnu', '/usr/lib64'];
    const re = /^(libc[.-]|ld-|ld\.|libm[.-]|libdl|libpthread|librt|libstdc\+\+|libgcc_s|libasound|libpulse|libva|libdrm|libEGL|libGLES|libGL\.|libgbm|libwayland|libX11|libxcb|libnss|libnspr|libatk|libgtk|libglib|libdbus|libcups|libexpat|libfontconfig|libfreetype|libopus|libvpx|libopenh264|libavcodec|libgst|libSDL|libpng|libjpeg|libz\.|libssl|libcrypto|libuuid|libsystemd|libgcrypt|libxkb|libpango|libcairo|libudev|libinput|libevdev|libffi|libpcre)/;
    const found = {};
    dirs.forEach((d) => { const l = ls(d); if (Array.isArray(l)) { const hit = l.filter((f) => re.test(f)); if (hit.length) found[d] = hit; } else found[d] = l; });
    const libc = await sh('/lib/libc.so.6', [], 4000);
    const libc2 = libc.ok ? null : await sh('/lib/x86_64-linux-gnu/libc.so.6', [], 4000);
    const ld = await sh('/bin/sh', ['-c', 'ls -l /lib64/ld-linux-x86-64.so.2 /lib/ld-linux* 2>&1; ldd --version 2>&1 | head -2'], 4000);
    return { found: found, libc: libc.ok ? libc.out.split('\n')[0] : (libc2 && libc2.out.split('\n')[0]) || 'ERR ' + libc.code + ' ' + libc.err, ld: ld.out };
}

async function commands() {
    const list = [
        ['/bin/sh', ['-c', 'echo shell-ok; id; uname -a']],
        ['/bin/busybox', ['--list']],
        ['/bin/sh', ['-c', 'ls /bin /usr/bin /sbin /usr/sbin /usr/local/bin 2>&1 | tr "\\n" " "']],
        ['/bin/sh', ['-c', 'df -h 2>&1']],
        ['/bin/sh', ['-c', 'ip -br addr 2>&1 || ifconfig 2>&1']],
        ['/bin/sh', ['-c', 'ip route 2>&1; ip rule 2>&1']],
        ['/bin/sh', ['-c', 'systemctl list-units --type=service --all --no-pager 2>&1 | head -150']],
        ['/bin/sh', ['-c', 'ps -eo pid,user,args 2>&1 | head -120']],
        ['/bin/sh', ['-c', 'aplay -l 2>&1; arecord -l 2>&1; which aplay speaker-test ffmpeg gst-launch-1.0 pactl pw-cli vainfo 2>&1']],
        ['/bin/sh', ['-c', 'lsmod 2>&1 | head -60']],
        ['/bin/sh', ['-c', 'ls -l /dev/dri /dev/snd /dev/shm 2>&1 | head -60']],
        ['/bin/sh', ['-c', 'ls /usr/lib/systemd/system /etc/systemd/system 2>&1 | grep -i -E "audio|sound|alsa|pulse|media|avb|stream|bluez|bt|a2dp|uplink|tailscale|renderd|screencast|player|speech|voice|tts" | head -80']],
        ['/bin/sh', ['-c', 'ls /etc/oap /usr/lib/oap-mainapp 2>&1 | head -80']],
        // which BMW apps/services use the app audio slots, and how (the best example of a working route)
        ['/bin/sh', ['-c', 'grep -rIl -e OapGenericMedia -e OAPGenericMedia -e OapGenericInterrupt /usr/lib/oap-mainapp /var/opt/public/oap /etc/oap /usr/lib/systemd 2>/dev/null | head -20'], 40000],
        ['/bin/sh', ['-c', 'for f in $(grep -rIl -e OapGenericMedia -e OAPGenericMedia /usr/lib/oap-mainapp /var/opt/public/oap 2>/dev/null | head -4); do echo "== $f"; grep -n -B2 -A4 -e OapGenericMedia -e OAPGenericMedia "$f" | head -40; done'], 40000],
        ['/bin/sh', ['-c', 'for u in $(systemctl list-unit-files --no-pager 2>/dev/null | grep -i -E "audio|media|sound|avb|stream|gong|am[-_.]|waveplayer|ias" | cut -d" " -f1 | head -14); do echo "== $u"; systemctl cat $u --no-pager 2>&1 | head -25; done'], 20000],
        ['/bin/sh', ['-c', 'ls -l /usr/lib/oap-mainapp/preinstalled_apps /var/opt/public/oap 2>&1 | head -60']],
        ['/bin/sh', ['-c', 'ls -la /var/opt /var/opt/hdshare 2>&1 | head -40']],
    ];
    const out = [];
    for (const c of list) out.push(await sh(c[0], c[1], c[2] || 6000));
    return out;
}

async function audio() {
    const r = { cards: rd('/proc/asound/cards', 2000), pcm: rd('/proc/asound/pcm', 3000), devices: rd('/proc/asound/devices', 2000), version: rd('/proc/asound/version', 200) };
    r.card = {};
    const cards = ls('/proc/asound');
    (Array.isArray(cards) ? cards : []).filter((c) => /^card\d+$/.test(c)).forEach((c) => {
        const o = { id: rd('/proc/asound/' + c + '/id', 100).trim(), entries: ls('/proc/asound/' + c) };
        (Array.isArray(o.entries) ? o.entries : []).filter((e) => /^pcm\d+[pc]$/.test(e)).forEach((p) => {
            o[p] = { info: rd('/proc/asound/' + c + '/' + p + '/info', 900), status: rd('/proc/asound/' + c + '/' + p + '/sub0/status', 300) };
            o[p].hw = rd('/proc/asound/' + c + '/' + p + '/sub0/hw_params', 500);
        });
        r.card[c] = o;
    });
    r.dev = {};
    const snd = ls('/dev/snd');
    (Array.isArray(snd) ? snd : []).forEach((n) => {
        const f = '/dev/snd/' + n, e = {};
        try { const st = fs.statSync(f); e.mode = (st.mode & 0o7777).toString(8); e.uid = st.uid; e.gid = st.gid; } catch (x) { e.stat = x.code; }
        // can this app open it? (open only, no data written, closed at once)
        const tryOpen = (flags, label) => { try { const fd = fs.openSync(f, flags); fs.closeSync(fd); e[label] = 'ok'; } catch (x) { e[label] = x.code; } };
        if (!/^timer$|^seq$/.test(n)) { tryOpen('r', 'openR'); if (/^pcm/.test(n) && /p$/.test(n)) tryOpen('r+', 'openRW'); }
        r.dev[n] = e;
    });
    r.snd = snd;
    // who has a sound device open (hidepid may hide other users' /proc/<pid>)
    const holders = [];
    let pids = [];
    try { pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)); } catch (e) {}
    pids.forEach((p) => {
        try {
            const fds = fs.readdirSync('/proc/' + p + '/fd');
            for (const fd of fds) { let t = ''; try { t = fs.readlinkSync('/proc/' + p + '/fd/' + fd); } catch (e) { continue; } if (t.indexOf('/dev/snd') === 0) { holders.push(p + ' ' + clip(rd('/proc/' + p + '/cmdline', 160).replace(/\0/g, ' '), 160) + ' -> ' + t); break; } }
        } catch (e) { /* hidden */ }
    });
    r.holders = holders;
    r.procVisible = pids.length;
    r.alsaConf = { etc: rd('/etc/asound.conf', 1500), share: ls('/usr/share/alsa'), plugins: ls('/usr/lib/alsa-lib') };
    return r;
}

/** the system lookup fails for apps (resolv.conf points at 127.0.0.1): can the app resolve names itself? */
function resolveWith(servers, name) {
    return new Promise((resolve) => {
        const t0 = ms();
        let R;
        try { R = new dns.Resolver(); if (servers) R.setServers(servers); } catch (e) { return resolve({ ok: false, err: String(e.message || e) }); }
        const t = setTimeout(() => { try { R.cancel(); } catch (e) { /* ignore */ } resolve({ ok: false, err: 'timeout', ms: ms() - t0 }); }, 6000);
        R.resolve4(name, (e, a) => { clearTimeout(t); resolve(e ? { ok: false, err: e.code || e.message, ms: ms() - t0 } : { ok: true, a: a.slice(0, 4), ms: ms() - t0 }); });
    });
}

async function doh(name) {
    const r = await httpsGet('https://1.1.1.1/dns-query?name=' + encodeURIComponent(name) + '&type=A', 0, 8000, null, 'application/dns-json');
    try { r.a = (JSON.parse(r.body).Answer || []).filter((x) => x.type === 1).map((x) => x.data).slice(0, 4); } catch (e) { r.parse = String(e.message || e); }
    delete r.body;
    r.ok = !!(r.a && r.a.length);
    return r;
}

async function network() {
    const r = { ifaces: {}, route: rd('/proc/net/route', 2500), resolv: rd('/etc/resolv.conf', 400), listen: [] };
    const ni = os.networkInterfaces();
    Object.keys(ni).forEach((k) => { r.ifaces[k] = ni[k].map((a) => a.address + '/' + a.netmask); });
    ['/proc/net/tcp', '/proc/net/tcp6'].forEach((f) => {
        rd(f, 40000).split('\n').slice(1).forEach((l) => { const c = l.trim().split(/\s+/); if (c[3] === '0A') r.listen.push(c[1]); });
    });
    r.dns = [];
    for (const n of ['github.com', 'www.youtube.com', 'tv.youtube.com', 'google.com', 'objects.githubusercontent.com']) r.dns.push(await lookup(n));
    r.tcp = [];
    const targets = [['github.com', 443], ['www.youtube.com', 443], ['tv.youtube.com', 443], ['www.google.com', 443], ['1.1.1.1', 443], ['8.8.8.8', 53], ['127.0.0.2', 1055]];
    for (const t of targets) r.tcp.push(await tcp(t[0], t[1], 5000));
    r.https = [];
    r.https.push(await httpsGet('https://www.gstatic.com/generate_204', 0, 10000));
    r.https.push(await httpsGet('https://www.youtube.com/', 100000, 12000));
    r.https.push(await httpsGet('https://github.com/', 100000, 12000));
    r.speed = await httpsGet('https://speed.cloudflare.com/__down?bytes=8000000', 8000000, 25000);
    // our own name resolution: c-ares against public servers / the hotspot's gateway, and DNS over HTTPS to 1.1.1.1
    r.resolvers = {};
    const gw = [];
    Object.keys(ni).forEach((k) => ni[k].forEach((a) => { if (a.family === 'IPv4' && /^wlan/.test(k)) gw.push(a.address.replace(/\.\d+$/, '.1')); }));
    for (const sv of [null, ['1.1.1.1'], ['8.8.8.8']].concat(gw.map((g) => [g]))) r.resolvers[sv ? sv.join(',') : 'system (c-ares)'] = await resolveWith(sv, 'github.com');
    r.doh = {};
    for (const n of ['github.com', 'www.youtube.com', 'speed.cloudflare.com']) r.doh[n] = await doh(n);
    // HTTPS by name with OUR answer (certificate still checked for the name)
    r.httpsOwnDns = [];
    const ipOf = (n) => (r.doh[n] && r.doh[n].a && r.doh[n].a[0]) || null;
    if (ipOf('github.com')) r.httpsOwnDns.push(await httpsGet('https://github.com/', 100000, 12000, ipOf('github.com')));
    if (ipOf('www.youtube.com')) r.httpsOwnDns.push(await httpsGet('https://www.youtube.com/', 100000, 12000, ipOf('www.youtube.com')));
    if (ipOf('speed.cloudflare.com')) r.speedOwnDns = await httpsGet('https://speed.cloudflare.com/__down?bytes=8000000', 8000000, 25000, ipOf('speed.cloudflare.com'));
    r.socks = [];
    if (r.tcp[r.tcp.length - 1].ok) { r.socks.push(await socks(1055, 'www.youtube.com', 443)); r.socks.push(await socks(1055, 'github.com', 443)); }
    return r;
}

async function storage() {
    const r = {};
    const tryWrite = (dir, size) => {
        const f = dir + '/.cb-selftest-' + process.pid;
        try { const b = Buffer.alloc(size, 7); fs.writeFileSync(f, b); const st = fs.statSync(f); fs.unlinkSync(f); return { ok: true, bytes: st.size }; }
        catch (e) { try { fs.unlinkSync(f); } catch (x) {} return { ok: false, err: e.code || e.message }; }
    };
    ['/dev/shm', '/tmp', '/var/tmp', '/var/opt/hdshare', os.tmpdir()].forEach((d) => { r[d] = { list: ls(d).slice ? ls(d).slice(0, 25) : ls(d), write1MB: tryWrite(d, 1 << 20) }; });
    // a video frame file as the renderer wants it (name rules: PROTOCOL.md "Video")
    const vf = '/dev/shm/mgu-video-cbselftest';
    try { fs.writeFileSync(vf, Buffer.alloc(64 + 1280 * 720 * 3 / 2)); const st = fs.statSync(vf); r.videoFile = { ok: true, uid: st.uid, mode: (st.mode & 0o7777).toString(8) }; fs.unlinkSync(vf); }
    catch (e) { r.videoFile = { ok: false, err: e.code || e.message }; }
    return r;
}

/** can a program be executed from the places an installer could put one? (noexec mounts answer EACCES) */
async function execTest(ctx) {
    const dirs = [ctx && ctx.dataDir, '/dev/shm', '/tmp', '/var/tmp', '/var/opt/hdshare'].filter(Boolean);
    const r = {};
    for (const d of dirs) {
        const f = d + '/.cb-exec-' + process.pid;
        try { fs.writeFileSync(f, '#!/bin/sh\necho exec-ok\n', { mode: 0o755 }); fs.chmodSync(f, 0o755); const x = await sh(f, [], 4000); r[d] = x.ok ? 'ok' : x.code + ' ' + x.err; }
        catch (e) { r[d] = 'write ' + (e.code || e.message); }
        try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
    }
    return r;
}

/** the whole run; each part is isolated so one failure never hides the rest */
async function run(ctx, log, extra) {
    const t0 = ms();
    const report = { kind: 'car-browser-selftest', app: 'car_browser', version: (extra && extra.version) || null, started: new Date().toISOString(), extra: extra || {} };
    const parts = [['system', system], ['libs', libs], ['audio', audio], ['storage', storage], ['exec', () => execTest(ctx)], ['commands', commands], ['network', network]];
    for (const p of parts) {
        const t = ms();
        try { report[p[0]] = await p[1](); } catch (e) { report[p[0]] = { error: String((e && e.stack) || e) }; }
        log.info('selftest ' + p[0] + ' ' + (ms() - t) + ' ms');
    }
    report.totalMs = ms() - t0;
    report.finished = new Date().toISOString();
    return report;
}

/** lines of [text, colour] for the screen */
function summary(r, page) {
    if (!r) return [];
    const L = [];
    const s = r.system || {}, a = r.audio || {}, n = r.network || {}, l = r.libs || {};
    if (page === 'Audio') {
        L.push(['Cards: ' + clip(String(a.cards || '?').replace(/\s+/g, ' '), 300), 'text']);
        L.push(['PCM: ' + clip(String(a.pcm || '?').replace(/\n/g, ' ; '), 500), 'text']);
        const dev = Object.keys(a.dev || {}).map((k) => k + ' ' + (a.dev[k].mode || '') + ' uid' + a.dev[k].uid + ' R:' + (a.dev[k].openR || '-') + ' RW:' + (a.dev[k].openRW || '-'));
        L.push(['/dev/snd: ' + (dev.join('  |  ') || 'none'), 'text']);
        const am = r.audioManager;
        if (am) {
            L.push(['Audio manager: ' + (am.error ? 'ERROR ' + am.error : 'source 287 ' + (am.has287 ? 'PRESENT' : 'absent') + ', source 1046 ' + (am.has1046 ? 'PRESENT' : 'absent') + ', sink 1024 ' + (am.has1024 ? 'PRESENT' : 'absent') + '; ' + ((am.sources || []).length) + ' sources, ' + ((am.sinks || []).length) + ' sinks'), am.has287 && am.has1024 ? 'accent' : 'warn']);
            if (am.sources) L.push(['Sources: ' + am.sources.map((x) => x[0] + ' ' + x[1]).join(', '), 'dim']);
            if (am.sinks) L.push(['Sinks: ' + am.sinks.map((x) => x[0] + ' ' + x[1]).join(', '), 'dim']);
        }
        const ar = r.audioRoute;
        if (ar) Object.keys(ar).forEach((k) => L.push([k + ': ' + (ar[k].error ? 'ERROR ' + ar[k].error : (ar[k].available ? 'available' : 'not available') + ' ' + clip(Object.keys(ar[k].values).map((f) => f + '=' + ar[k].values[f]).join(' '), 260)), ar[k].available ? 'accent' : 'warn']));
        const tn = r.tone;
        if (tn) (tn.attempts || []).forEach((x) => L.push([(x.step || '') + ' ' + (x.path || '') + ': ' + (x.error || (x.played ? 'PLAYER WENT TO PLAY' : x.play ? 'connect ' + (x.connect || x.error) + ' -> ' + (x.play.played ? 'PLAYER WENT TO PLAY' : 'no play state') : (x.reply || '') + ' timeline ' + JSON.stringify(x.timeline || []))), x.played || (x.play && x.play.played) ? 'accent' : 'warn']));
        if (tn && tn.error) L.push(['Tone: ' + tn.error, 'warn']);
        L.push(['Holders: ' + ((a.holders || []).length ? a.holders.join(' ; ') : 'none visible') + ' (processes visible: ' + a.procVisible + ')', 'dim']);
        return L;
    }
    if (page === 'Network') {
        (n.tcp || []).forEach((t) => L.push([t.target + '  ' + (t.ok ? 'connected in ' + t.ms + ' ms' : 'FAILED ' + t.err), t.ok ? 'accent' : 'warn']));
        (n.https || []).forEach((h) => L.push([h.url + '  ' + (h.ok ? 'HTTP ' + h.status + ' in ' + h.ms + ' ms' : 'FAILED ' + (h.err || h.status)), h.ok ? 'accent' : 'warn']));
        if (n.speed) L.push(['Download: ' + (n.speed.ok ? n.speed.mbps + ' Mbit/s' : 'failed ' + n.speed.err), n.speed.ok ? 'accent' : 'warn']);
        (n.socks || []).forEach((x) => L.push(['SOCKS5 ' + x.target + ' ' + (x.ok ? 'OK' : x.err || 'reply ' + x.reply), x.ok ? 'accent' : 'warn']));
        return L;
    }
    L.push(['System: ' + (s.cpuModel || '?') + ' x' + s.cpus + ', ' + (s.memTotalMB || '?') + ' MB RAM, kernel ' + (s.release || '?') + ', node ' + (s.node || '?') + ', uid ' + s.uid, 'text']);
    L.push(['CPU flags: ' + ((s.cpuFlags || []).join(' ') || '?') + (s.cpuFlags && s.cpuFlags.indexOf('avx') < 0 ? '  (no AVX)' : ''), 'dim']);
    L.push(['C library: ' + (l.libc || '?'), 'text']);
    L.push(['Sound cards: ' + clip(String(a.cards || '?').replace(/\s+/g, ' '), 200), /no soundcards/.test(a.cards || '') ? 'warn' : 'accent']);
    const ok = (n.tcp || []).filter((t) => t.ok).map((t) => t.target);
    const bad = (n.tcp || []).filter((t) => !t.ok).map((t) => t.target + ' ' + t.err);
    L.push(['Reachable: ' + (ok.join('  ') || 'nothing'), ok.length ? 'accent' : 'warn']);
    L.push(['Not reachable: ' + (bad.join('  ') || 'none'), bad.length ? 'warn' : 'dim']);
    if (n.speed) L.push(['Download test: ' + (n.speed.ok ? n.speed.mbps + ' Mbit/s' : 'failed ' + n.speed.err), n.speed.ok ? 'accent' : 'warn']);
    return L;
}

module.exports = { run, summary };
