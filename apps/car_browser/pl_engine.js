'use strict';
/**
 * pl_engine.js - a real web engine ON the head unit (Chrome for Testing's chrome-headless-shell, or full Chrome with
 *   Widevine for DRM sites (build-engine-full.sh; same file name, run with --headless), built for the car by
 * native/car-browser/build-engine.sh). This part installs it and measures whether the car can carry it.
 *
 *   PUT  :8774/web/engine     a .tar.gz of engine/ streamed in, unpacked as it arrives into <dataDir>/engine
 *                             (never a /tmp copy: /tmp is RAM charged to the app's memory pool; gzip's CRC checks it)
 *   GET  :8774/web/engine     installed?, the last test
 *   POST :8774/web/test       run the test now
 *
 * The test renders two pages to a picture with a hard kill after 60 s, and records the time, the memory pool before,
 * at its peak and after (the app shares a 1000 MB pool with BMW's other apps), and saves a report that phones home.
 * It does not run when the pool has less than MIN_ROOM_MB left (memory + swap), nor while a video plays.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const cp = require('child_process');

const MIN_ROOM_MB = 400;
const PROXY_PORT = 8775;
const ROOT_ENGINE = '/var/opt/public/car-browser-engine/engine';   // installed by the car-browser-gpu tool
const ENGINE_SOCK = '/run/car-browser-engine/engine.sock';   // pl_netproxy: name lookups the car's system cannot do
const PAGES = ['https://example.com/', 'https://en.wikipedia.org/wiki/BMW_5_Series_(G30)'];

function rmrf(p) {
    let st; try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (fs.existsSync(p)) return; mkdirp(path.dirname(p)); fs.mkdirSync(p); }

/** the memory pool this app is in (cgroup v1) */
function pool() {
    const o = {};
    try {
        const rel = (fs.readFileSync('/proc/self/cgroup', 'utf8').match(/memory:(.*)/) || [])[1];
        const d = '/sys/fs/cgroup/memory' + rel;
        const n = (f) => { try { return Number(fs.readFileSync(path.join(d, f), 'utf8').trim()); } catch (e) { return null; } };
        o.limitMB = Math.round(n('memory.limit_in_bytes') / 1048576);
        o.usageMB = Math.round(n('memory.usage_in_bytes') / 1048576);
        o.memswLimitMB = Math.round(n('memory.memsw.limit_in_bytes') / 1048576);
        o.memswUsageMB = Math.round(n('memory.memsw.usage_in_bytes') / 1048576);
        o.failcnt = n('memory.failcnt');
        const stat = fs.readFileSync(path.join(d, 'memory.stat'), 'utf8');
        const g = (k) => { const m = stat.match(new RegExp('^' + k + ' (\\d+)', 'm')); return m ? Math.round(Number(m[1]) / 1048576) : null; };
        o.inactiveFileMB = g('total_inactive_file');
        o.swapMB = g('total_swap');
        // what can still be taken: memory + swap left, plus file cache the kernel drops first
        o.roomMB = o.memswLimitMB - o.memswUsageMB + (o.inactiveFileMB || 0);
    } catch (e) { o.error = String(e); }
    try { o.load = fs.readFileSync('/proc/loadavg', 'utf8').trim(); } catch (e) { /* ignore */ }
    return o;
}

/** a tar stream (ustar/GNU) unpacked into dir, the first path component dropped ("engine/...") */
class Untar extends require('stream').Writable {
    constructor(dir) { super(); this.dir = dir; this.buf = Buffer.alloc(0); this.left = 0; this.pad = 0; this.fd = null; this.files = 0; this.bytes = 0; this.longName = null; this.mode = 0; }
    _write(chunk, enc, cb) {
        try { this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk; this.step(); cb(); } catch (e) { cb(e); }
    }
    step() {
        for (;;) {
            if (this.left > 0) {
                if (!this.buf.length) return;
                const n = Math.min(this.left, this.buf.length);
                if (this.fd !== null) fs.writeSync(this.fd, this.buf, 0, n);
                else if (this.collect) this.collect.push(this.buf.slice(0, n));
                this.buf = this.buf.slice(n); this.left -= n; this.bytes += n;
                if (this.left === 0) this.endEntry();
                continue;
            }
            if (this.pad > 0) { const n = Math.min(this.pad, this.buf.length); this.buf = this.buf.slice(n); this.pad -= n; if (this.pad) return; continue; }
            if (this.buf.length < 512) return;
            const h = this.buf.slice(0, 512); this.buf = this.buf.slice(512);
            if (h.every((b) => b === 0)) continue;   // end blocks
            const str = (a, b) => { const s = h.slice(a, b); const z = s.indexOf(0); return s.slice(0, z < 0 ? s.length : z).toString(); };
            let name = str(0, 100); const prefix = str(345, 500);
            if (prefix && h.slice(257, 262).toString() === 'ustar') name = prefix + '/' + name;
            const size = parseInt(str(124, 136).trim() || '0', 8) || 0;
            const type = String.fromCharCode(h[156] || 48);
            this.mode = parseInt(str(100, 108).trim() || '644', 8) & 0o777;
            if (this.longName) { name = this.longName; this.longName = null; }
            this.left = size; this.pad = (512 - (size % 512)) % 512; this.collect = null; this.fd = null;
            if (type === 'L') { this.collect = []; this.kind = 'L'; if (!size) this.endEntry(); continue; }   // GNU long name
            const rel = name.split('/').slice(1).join('/');
            if (!rel || rel.split('/').indexOf('..') >= 0 || path.isAbsolute(rel)) { this.kind = 'skip'; if (!size) this.endEntry(); continue; }
            const out = path.join(this.dir, rel);
            this.kind = type;
            if (type === '5') { mkdirp(out); this.left = 0; continue; }
            if (type === '2') { mkdirp(path.dirname(out)); try { fs.symlinkSync(str(157, 257), out); } catch (e) { /* ignore */ } continue; }
            if (type !== '0' && type !== '\0' && type !== '7') { this.kind = 'skip'; if (!size) this.endEntry(); continue; }
            mkdirp(path.dirname(out));
            this.fd = fs.openSync(out, 'w', this.mode || 0o644); this.path = out; this.files++;
            if (!size) this.endEntry();
        }
    }
    endEntry() {
        if (this.kind === 'L' && this.collect) { const s = Buffer.concat(this.collect).toString(); this.longName = s.replace(/\0[\s\S]*$/, ''); }
        if (this.fd !== null) { fs.closeSync(this.fd); try { fs.chmodSync(this.path, this.mode || 0o644); } catch (e) { /* ignore */ } this.fd = null; }
        this.collect = null;
    }
}

class Engine {
    constructor(api, busy) {
        this.api = api; this.log = api.log; this.busy = busy || (() => false);
        // the tool's network check, kept for the server: on each network change (a phone hotspot that passes no data
        // cannot be seen live) and every 15 min; saved reports go to the server when the car is reachable again
        this.netKey = null; this.netAt = 0;
        const t = setInterval(() => this.netWatch(), 60000); if (t.unref) t.unref();
        setTimeout(() => this.netWatch(), 20000);
        const dd = api.ctx.dataDir || require('os').tmpdir();
        this.own = path.join(dd, 'engine');   // in the app's data folder (its disk quota: about 300 MB)
        this.dir = this.own;
        this.home = path.join(dd, 'engine-home');
        this.s = { installing: false, installed: false, version: null, bytes: 0, test: null, testing: false, error: null };
        this.refresh();
        this.proxy = null;
    }
    netProxy() { if (!this.proxy) this.proxy = require('./pl_netproxy').start(PROXY_PORT, this.log); return this.proxy; }
    close() { if (this.proxy) { try { this.proxy.close(); } catch (e) { /* ignore */ } this.proxy = null; } }
    refresh() {
        // the engine the car-browser-gpu tool installed (outside the quota: full Chrome with Widevine) comes first
        this.dir = fs.existsSync(path.join(ROOT_ENGINE, 'chrome-headless-shell')) ? ROOT_ENGINE : this.own;
        try { this.s.version = fs.readFileSync(path.join(this.dir, 'VERSION'), 'utf8').trim(); this.s.installed = fs.existsSync(path.join(this.dir, 'chrome-headless-shell')); } catch (e) { this.s.installed = false; this.s.version = null; }
    }
    state() {
        // the root installer's own view (its log, what it has written): to see which side stops an upload
        const root = {};
        try { const t = fs.readFileSync('/run/car-browser-engine/log', 'utf8'); root.log = t.slice(-1500).split('\n').filter(Boolean).slice(-10); } catch (e) { root.log = String(e.code || e); }
        try { root.incoming = fs.statSync('/var/opt/public/car-browser-engine/incoming.tar.gz').size; } catch (e) { root.incoming = null; }
        return Object.assign({ pool: pool(), rootInstaller: fs.existsSync(ENGINE_SOCK), dir: this.dir, root }, this.s);
    }
    /** how to run Chrome live (pl_web.js): the same switches as the test, plus a normal browser ID (Google sends
     *  "HeadlessChrome" to a robot check) */
    chrome() {
        this.refresh();
        if (!this.s.installed) return null;
        const major = String(this.s.version || '158').split('.')[0];
        return {
            bin: path.join(this.dir, 'chrome-headless-shell'), cwd: this.dir,
            env: Object.assign({}, process.env, { FONTCONFIG_FILE: path.join(this.dir, 'fonts.conf'), HOME: this.home }),
            args: ['--headless', '--no-first-run', '--no-sandbox', '--disable-gpu', '--no-zygote', '--single-process', '--disable-dev-shm-usage', '--hide-scrollbars',
                '--disable-extensions', '--disable-background-networking', '--user-data-dir=' + path.join(this.home, 'profile'), '--disk-cache-size=30000000',
                // (no proxy switch: cbweb runs Chrome's proxy itself, with its own name lookups)
                '--autoplay-policy=no-user-gesture-required',
                '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Safari/537.36'],
        };
    }

    install(req, done) {
        if (req.headers['x-engine-manifest']) return this.installRoot(req, done);
        const tmp = this.own + '.new';
        try { rmrf(tmp); mkdirp(tmp); } catch (e) { return done(e); }
        this.s.installing = true; this.s.error = null; this.s.bytes = 0;
        const t0 = Date.now();
        const un = new Untar(tmp), gz = zlib.createGunzip();
        let failed = false;
        const fail = (e) => {
            if (failed) return; failed = true;
            this.s.installing = false; this.s.error = 'install: ' + e.message;
            this.log.warn('engine ' + this.s.error);
            try { req.unpipe(gz); gz.unpipe(un); req.destroy(); } catch (e2) { /* ignore */ }
            try { rmrf(tmp); } catch (e2) { /* ignore */ }
            done(e);
        };
        req.on('data', (d) => { this.s.bytes += d.length; });
        req.on('aborted', () => fail(new Error('upload aborted')));
        gz.on('error', fail); un.on('error', fail);
        un.on('finish', () => {
            if (failed) return;
            try {
                if (!fs.existsSync(path.join(tmp, 'chrome-headless-shell'))) throw new Error('no chrome-headless-shell in the archive');
                rmrf(this.own + '.old');
                if (fs.existsSync(this.own)) fs.renameSync(this.own, this.own + '.old');
                fs.renameSync(tmp, this.own);
                rmrf(this.own + '.old');
            } catch (e) { return fail(e); }
            this.s.installing = false; this.refresh();
            const info = { ms: Date.now() - t0, gzBytes: this.s.bytes, files: un.files, bytes: un.bytes, version: this.s.version };
            this.log.info('engine installed: ' + JSON.stringify(info));
            done(null, info);
            // no automatic Chrome test: a crash there reset the whole head unit (2026-12-04); cbweb starts Chrome
            // with a 1-byte core limit, so the crash handler is not woken
        });
        req.pipe(gz).pipe(un);
    }

    /** a signed engine (x-engine-manifest, x-engine-sig) to the tool's root installer, over its local socket: it
     *  checks the signature and the archive's sha256 and unpacks it outside the app's quota. Then the old engine in
     *  the data folder is removed (it is what filled the quota). */
    installRoot(req, done) {
        if (!fs.existsSync(ENGINE_SOCK)) { this.s.error = 'install: the car-browser-gpu tool (1.1.0 or later) is not installed'; req.resume(); return done(new Error(this.s.error)); }
        this.s.installing = true; this.s.error = null; this.s.bytes = 0;
        const t0 = Date.now();
        let answer = '', finished = false;
        const end = (e, info) => {
            if (finished) return; finished = true;
            this.s.installing = false;
            if (e) { this.s.error = 'install: ' + e.message; this.log.warn('engine ' + this.s.error); try { req.destroy(); } catch (x) { /* ignore */ } return done(e); }
            this.refresh();
            if (this.dir !== this.own) { try { rmrf(this.own); rmrf(this.own + '.new'); rmrf(this.own + '.old'); } catch (x) { /* ignore */ } }
            this.log.info('engine installed by the tool: ' + JSON.stringify(info));
            done(null, info);
            // no automatic Chrome test: a crash there reset the whole head unit (2026-12-04); cbweb starts Chrome
            // with a 1-byte core limit, so the crash handler is not woken
        };
        const sock = require('net').connect(ENGINE_SOCK);
        sock.on('error', (e) => end(e));
        sock.on('data', (d) => { answer += d.toString('utf8'); });
        sock.on('end', () => {
            let r = null;
            try { r = JSON.parse(answer.trim().split('\n').pop()); } catch (e) { return end(new Error('no answer from the installer')); }
            if (!r.ok) return end(new Error(r.error || 'refused'));
            end(null, { ms: Date.now() - t0, gzBytes: this.s.bytes, version: r.version, dir: r.dir });
        });
        sock.write(JSON.stringify({ manifest: String(req.headers['x-engine-manifest']), sig: String(req.headers['x-engine-sig'] || '') }) + '\n');
        req.on('data', (d) => { this.s.bytes += d.length; });
        req.on('aborted', () => end(new Error('upload aborted')));
        req.pipe(sock, { end: false });
        req.on('end', () => sock.end());
    }

    /** one page to a picture, with a hard kill; samples the pool while it runs */
    page(url, i) {
        return new Promise((resolve) => {
            const shot = path.join(this.home, 'shot' + i + '.png');
            try { fs.unlinkSync(shot); } catch (e) { /* none */ }
            const args = ['--headless', '--no-first-run', '--no-sandbox', '--disable-gpu', '--no-zygote', '--single-process', '--disable-dev-shm-usage', '--hide-scrollbars',
                '--window-size=1600,520', '--disable-extensions', '--disable-background-networking', '--user-data-dir=' + path.join(this.home, 'profile'),
                '--disk-cache-size=10000000', '--timeout=20000', '--proxy-server=http://127.0.0.1:' + PROXY_PORT, '--proxy-bypass-list=<-loopback>', '--screenshot=' + shot, url];
            const env = Object.assign({}, process.env, { FONTCONFIG_FILE: path.join(this.dir, 'fonts.conf'), HOME: this.home });
            this.netProxy();
            const t0 = Date.now();
            const before = pool();
            let peak = before.memswUsageMB || 0, err = '';
            const p = cp.spawn(path.join(this.dir, 'chrome-headless-shell'), args, { cwd: this.dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
            p.stderr.on('data', (d) => { err = (err + d).slice(-1500); });
            const sample = setInterval(() => { const m = pool().memswUsageMB; if (m > peak) peak = m; }, 250);
            const kill = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, 60000);
            const fin = (code, sig, spawnErr) => {
                clearInterval(sample); clearTimeout(kill);
                const after = pool();
                let png = -1; try { png = fs.statSync(shot).size; } catch (e) { /* none */ }
                resolve({ url, proxy: Object.assign({}, this.proxy && this.proxy.stats), ms: Date.now() - t0, code, signal: sig || null, spawnError: spawnErr || null, png, peakDeltaMB: peak - (before.memswUsageMB || 0),
                    before, after, failcntDelta: (after.failcnt || 0) - (before.failcnt || 0), stderr: err.split('\n').filter((l) => l && !/^\s*$/.test(l)).slice(-6) });
            };
            p.on('error', (e) => fin(null, null, String(e)));
            p.on('exit', (code, sig) => fin(code, sig));
        });
    }

    async test(why) {
        if (this.s.testing || !this.s.installed) return this.s.test;
        const rep = { kind: 'car-browser-engine', why, when: new Date().toISOString(), version: this.s.version, payload: this.api.payloadInfo(), pool: pool(), pages: [] };
        if (this.busy()) rep.skipped = 'a video is playing';
        // full Chrome: its screenshot mode never makes a picture, and this starts Chrome straight from Node (no 1-byte
        // core limit): a crash here reset the head unit. Full engines are only ever started by cbweb.
        else if (/-full$/.test(this.s.version || '')) rep.skipped = 'full Chrome is tested through the Web tab (cbweb), not here';
        else if (rep.pool.roomMB !== undefined && rep.pool.roomMB < MIN_ROOM_MB) rep.skipped = 'memory pool has ' + rep.pool.roomMB + ' MB room (< ' + MIN_ROOM_MB + ')';
        if (!rep.skipped) {
            this.s.testing = true; this.api.kick();
            try { mkdirp(this.home); } catch (e) { /* ignore */ }
            for (let i = 0; i < PAGES.length; i++) {
                const r = await this.page(PAGES[i], i);
                rep.pages.push(r);
                this.log.info('engine test ' + r.url + ': ' + r.ms + ' ms, exit ' + r.code + (r.signal ? ' ' + r.signal : '') + ', picture ' + r.png + ' bytes, pool +' + r.peakDeltaMB + ' MB at peak, failcnt +' + r.failcntDelta);
                if (r.spawnError || (r.png <= 0 && r.code !== 0)) break;   // it does not start: no point in the second page
                if (pool().roomMB < MIN_ROOM_MB) { rep.stopped = 'memory pool room fell below ' + MIN_ROOM_MB + ' MB'; break; }
            }
            this.s.testing = false;
        }
        rep.finished = new Date().toISOString();
        try { rep.dataDirMB = Math.round(Number(cp.execSync('du -sk ' + JSON.stringify(this.api.ctx.dataDir), { timeout: 20000 }).toString().split(/\s/)[0]) / 1024); } catch (e) { /* ignore */ }
        this.s.test = rep;
        try { this.api.home.save('engine-' + rep.when.replace(/[:.]/g, '-') + '.json', rep); } catch (e) { this.log.warn('engine report: ' + e); }
        this.api.kick();
        return rep;
    }

    netWatch() {
        if (!fs.existsSync(ENGINE_SOCK)) return;
        let key = '';
        try { const n = require('os').networkInterfaces(); key = Object.keys(n).filter((k) => /^(wlan|eth|usb|enx)/.test(k)).sort().map((k) => k + '=' + n[k].map((a) => a.address).join(',')).join(' '); } catch (e) { /* none */ }
        if (key === this.netKey && Date.now() - this.netAt < 900000) return;
        this.netKey = key; this.netAt = Date.now();
        let out = '';
        const sock = require('net').connect(ENGINE_SOCK);
        sock.setTimeout(90000, () => sock.destroy());
        sock.on('error', () => {});
        sock.on('data', (d) => { out += d.toString('utf8'); });
        sock.on('end', () => {
            let r; try { r = JSON.parse(out.trim()); } catch (e) { return; }
            if (!r.netdiag) return;
            const when = new Date().toISOString();
            try { this.api.home.save('netdiag-' + when.replace(/[:.]/g, '-') + '.json', { kind: 'netdiag', when, ifaces: key, out: r.netdiag }); this.api.kick(); } catch (e) { this.log.warn('netdiag save: ' + e); }
        });
        sock.end(JSON.stringify({ netdiag: true }) + '\n');
    }

    handle(req, res, u) {
        const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (u.pathname === '/web/netdiag') {   // the tool's read-only network check (car-browser-gpu 1.1.3+), run as root
            if (!fs.existsSync(ENGINE_SOCK)) return send(503, { error: 'the car-browser-gpu tool is not installed' });
            let out = '';
            const sock = require('net').connect(ENGINE_SOCK);
            sock.setTimeout(90000, () => sock.destroy(new Error('timeout')));
            sock.on('data', (d) => { out += d.toString('utf8'); });
            sock.on('error', (e) => send(500, { error: e.message }));
            sock.on('end', () => { let r; try { r = JSON.parse(out.trim()); } catch (e) { return send(500, { error: 'bad answer', out: out.slice(0, 500) }); } send(r.netdiag ? 200 : 501, r.netdiag ? r : { error: 'this tool version has no network check (1.1.3+)', answer: r }); });
            sock.end(JSON.stringify({ netdiag: true }) + '\n');
            return;
        }
        if (u.pathname === '/web/engine' && req.method === 'PUT') {
            if (this.s.installing) { send(409, { error: 'already installing' }); return req.destroy(); }   // cut it: reading it would pull it all over the car's data
            return this.install(req, (e, info) => send(e ? 500 : 200, e ? { error: e.message } : Object.assign({ ok: true }, info)));
        }
        if (u.pathname === '/web/engine') return send(200, this.state());
        if (u.pathname === '/web/test' && req.method === 'POST') { this.test('server asked').then((r) => send(200, r)); return; }
        send(404, { error: 'not found' });
    }
}

module.exports = { Engine, pool, Untar };
