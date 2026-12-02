'use strict';
/**
 * ota.js - updates of the app's code WITHOUT a Store reinstall.
 *
 * The Store installs a small shell (main.js, this file, phonehome.js) that rarely changes. The app's real code is a
 * PAYLOAD: the pl_*.js files plus compiled helper programs (bin/...). The one shipped in the Store package is the
 * built-in payload. A newer one can be pushed over Tailscale by the owner's server (deploy/car-browser-receiver/ota.py):
 *
 *   GET  /cb/ota/state            what the car runs and which file contents it already holds
 *   PUT  /cb/ota/file?sha=<hex>   one file's bytes (gzip ok), kept by content hash; only changed files are sent
 *   POST /cb/ota/apply            { manifest: "<json text>", sig: "<base64 ECDSA-SHA256 over that exact text>" }
 *   POST /cb/ota/rollback         go back to the previous payload (or the built-in one)
 *
 * Only a manifest signed by the owner's private key (public key: ota_key.js) is ever applied, and every file must match
 * the sha256 it lists, so staged bytes are inert until then. SAFE BY DESIGN: MainApp wipes an app that exits
 * unexpectedly (and uninstalls it the second time), so a bad payload must never take the process down:
 *   - the payload runs inside try/catch; an exception while loading, or 3 within 30 s, rolls back and reloads;
 *   - a payload is "pending" until it has run 20 s healthy; if the process dies while pending, the next start marks it
 *     bad and uses the previous one / the built-in one;
 *   - a payload built for another shell version is ignored (the Store brought a newer shell).
 * Files live in <data>/ota/: files/<sha256> (content addressed), run/<id>/ (hard links with the real names),
 * state.json. Node 8 syntax.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const cp = require('child_process');
const PUB = require('./ota_key');

// the data folder's quota is app.json maxDiskUsage (320 MB); it holds the current AND the previous payload
const MAX_FILE = 64 * 1024 * 1024, MAX_TOTAL = 96 * 1024 * 1024, MAX_FILES = 200;
const SAFE_PATH = /^[A-Za-z0-9_][A-Za-z0-9_.\/-]{0,99}$/;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const mkdirp = (d) => { try { fs.mkdirSync(d); } catch (e) { if (e.code === 'ENOENT') { mkdirp(path.dirname(d)); fs.mkdirSync(d); } else if (e.code !== 'EEXIST') throw e; } };
const rmrf = (p) => {
    let st; try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); try { fs.rmdirSync(p); } catch (e) { /* ignore */ } } else { try { fs.unlinkSync(p); } catch (e) { /* ignore */ } }
};

class Payloads {
    constructor(o) {
        this.log = o.log;
        this.shell = o.shell;
        this.builtinVersion = o.builtinVersion;   // the Store build: a newer one drops an older OTA payload
        this.builtinDir = o.builtinDir;
        this.root = path.join(o.dataDir, 'ota');
        this.blobs = path.join(this.root, 'files');
        this.runs = path.join(this.root, 'run');
        this.stateFile = path.join(this.root, 'state.json');
        this.onApplied = o.onApplied || (() => {});
        this.pub = o.pub || PUB;
        mkdirp(this.blobs); mkdirp(this.runs);
        this.state = { current: null, previous: null, bad: [], pending: null };
        try { Object.assign(this.state, JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))); } catch (e) { /* first start */ }
        this.active = null;      // { kind: 'builtin' | 'ota', id, dir }
        this.healthTimer = null;
        this.errors = [];
    }

    _save() {
        const tmp = this.stateFile + '.part';
        fs.writeFileSync(tmp, JSON.stringify(this.state));
        fs.renameSync(tmp, this.stateFile);
    }

    /** at every app start, before anything is loaded: a payload still pending died with the process */
    boot() {
        const s = this.state;
        if (s.pending) {
            this.log.warn('ota: payload ' + s.pending.id + ' did not get healthy before the app stopped: marked bad');
            if (s.bad.indexOf(s.pending.id) < 0) s.bad.push(s.pending.id);
            if (s.current === s.pending.id) { s.current = s.previous && s.bad.indexOf(s.previous) < 0 ? s.previous : null; s.previous = null; }
            s.pending = null;
            this._save();
        }
        if (s.current && s.builtinVersion !== this.builtinVersion) { this.log.info('ota: Store build changed (' + s.builtinVersion + ' -> ' + this.builtinVersion + '): built-in payload used'); s.current = null; s.previous = null; this._save(); }
        if (s.current && !this._usable(s.current)) { this.log.warn('ota: current payload ' + s.current + ' is not usable here: built-in used'); s.current = null; this._save(); }
        this.gc();
    }

    _manifest(id) {
        try { return JSON.parse(fs.readFileSync(path.join(this.runs, id, 'manifest.json'), 'utf8')); } catch (e) { return null; }
    }

    _usable(id) {
        const m = this._manifest(id);
        return !!m && m.shell === this.shell && this.state.bad.indexOf(id) < 0 && fs.existsSync(path.join(this.runs, id, 'pl_index.js'));
    }

    info() {
        const m = this.active && this.active.kind === 'ota' ? this._manifest(this.active.id) : null;
        return { kind: this.active ? this.active.kind : 'none', id: this.active ? this.active.id : null, content: m ? m.content : null, seq: m ? m.seq : 0, shell: this.shell, pending: !!this.state.pending };
    }

    /** the payload to run now: the current OTA one, else the built-in one */
    _choose() {
        const id = this.state.current;
        if (id && this._usable(id)) return { kind: 'ota', id: id, dir: path.join(this.runs, id) };
        return { kind: 'builtin', id: 'builtin', dir: this.builtinDir };
    }

    /** load the chosen payload; a failure of an OTA one marks it bad and falls back at once */
    load(api) {
        for (let attempt = 0; attempt < 3; attempt++) {
            const c = this._choose();
            this._uncache(c.dir);
            try {
                const mod = require(path.join(c.dir, 'pl_index'));
                const inst = mod.create(Object.assign({}, api, { payloadInfo: () => this.info(), native: (name, args, opts) => this.native(c, name, args, opts) }));
                this.active = c;
                return inst;
            } catch (e) {
                this.log.error('ota: payload ' + c.id + ' failed to load: ' + ((e && e.stack) || e));
                if (c.kind !== 'ota') throw e;
                this._markBad(c.id);
            }
        }
        throw new Error('no payload could be loaded');
    }

    /** forget the payload's modules so a reload runs fresh code; the built-in dir also holds the shell and the kit: only pl_* there */
    _uncache(dir) {
        const own = dir !== this.builtinDir;
        Object.keys(require.cache).forEach((k) => {
            if (k.indexOf(dir + path.sep) !== 0) return;
            if (own || path.basename(k).indexOf('pl_') === 0) delete require.cache[k];
        });
    }

    /** an exception nobody caught while an OTA payload runs: that payload is bad at once (the caller reloads) */
    crash(e) {
        this.log.error('uncaught: ' + ((e && e.stack) || e));
        if (!this.active || this.active.kind !== 'ota') return false;
        this.log.error('ota: payload ' + this.active.id + ' threw outside any guard: marked bad');
        this._markBad(this.active.id);
        return true;
    }

    _markBad(id) {
        const s = this.state;
        if (s.bad.indexOf(id) < 0) s.bad.push(id);
        if (s.current === id) { s.current = s.previous && s.bad.indexOf(s.previous) < 0 ? s.previous : null; s.previous = null; }
        if (s.pending && s.pending.id === id) s.pending = null;
        this._save();
    }

    /** a payload callback threw: 3 in 30 s and an OTA payload is rolled back (the caller reloads) */
    fault(e) {
        const now = Date.now();
        this.errors = this.errors.filter((t) => now - t < 30000).concat(now);
        this.log.error('payload error: ' + ((e && e.stack) || e));
        if (this.errors.length >= 3 && this.active && this.active.kind === 'ota') {
            this.errors = [];
            this.log.error('ota: 3 errors in 30 s, payload ' + this.active.id + ' rolled back');
            this._markBad(this.active.id);
            return true;
        }
        return false;
    }

    /** after the payload ran 20 s without a fault it is no longer pending */
    healthSoon() {
        clearTimeout(this.healthTimer);
        this.healthTimer = setTimeout(() => { if (this.state.pending) { this.log.info('ota: payload ' + this.state.pending.id + ' is healthy'); this.state.pending = null; this._save(); } }, 20000);
    }

    /** run a helper program of the active OTA payload (bin/<name>); never throws */
    native(c, name, args, opts) {
        return new Promise((resolve) => {
            if (!c || c.kind !== 'ota' || !SAFE_PATH.test('bin/' + name)) return resolve({ ok: false, err: 'no such helper in this payload' });
            const file = path.join(c.dir, 'bin', name);
            const t0 = Date.now();
            try {
                cp.execFile(file, args || [], { timeout: (opts && opts.timeout) || 15000, maxBuffer: 1024 * 1024, cwd: c.dir }, (err, out, errout) => {
                    resolve({ ok: !err, code: err ? (err.code === undefined ? String(err.signal || err.message) : err.code) : 0, out: String(out || ''), err: String(errout || '').slice(0, 800), ms: Date.now() - t0 });
                });
            } catch (e) { resolve({ ok: false, err: String(e.message || e) }); }
        });
    }

    // ---- receiving ------------------------------------------------------------------------------------
    have() { try { return fs.readdirSync(this.blobs).filter((n) => /^[0-9a-f]{64}$/.test(n)); } catch (e) { return []; } }

    putBlob(sha, buf) {
        if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error('bad sha');
        if (sha256(buf) !== sha) throw new Error('content does not match its sha256');
        const f = path.join(this.blobs, sha);
        fs.writeFileSync(f + '.part', buf);
        fs.renameSync(f + '.part', f);
    }

    /** verify and install a signed manifest; returns { id, files } or throws */
    apply(manifestText, sigB64) {
        if (typeof manifestText !== 'string' || typeof sigB64 !== 'string') throw new Error('manifest and sig are required');
        const v = crypto.createVerify('SHA256');
        v.update(manifestText);
        if (!v.verify(this.pub, Buffer.from(sigB64, 'base64'))) throw new Error('signature does not verify');
        const m = JSON.parse(manifestText);
        if (m.schema !== 1 || m.app !== 'car_browser') throw new Error('not a car_browser manifest');
        if (m.shell !== this.shell) throw new Error('built for shell ' + m.shell + ', this is ' + this.shell + ' (Store update needed)');
        const cur = this.state.current ? this._manifest(this.state.current) : null;
        if (cur && !(m.seq > cur.seq)) throw new Error('not newer than the running payload (seq ' + m.seq + ' <= ' + cur.seq + ')');
        if (!Array.isArray(m.files) || !m.files.length || m.files.length > MAX_FILES) throw new Error('bad file list');
        let total = 0;
        const seen = {};
        m.files.forEach((f) => {
            if (!f || !SAFE_PATH.test(f.path) || f.path.indexOf('..') >= 0 || seen[f.path] || !/^[0-9a-f]{64}$/.test(f.sha) || ['644', '755'].indexOf(f.mode) < 0) throw new Error('bad file entry ' + JSON.stringify(f));
            seen[f.path] = 1;
            total += f.size || 0;
            const st = fs.existsSync(path.join(this.blobs, f.sha)) ? fs.statSync(path.join(this.blobs, f.sha)) : null;
            if (!st) throw new Error('file not sent yet: ' + f.path);
            if (st.size !== f.size || st.size > MAX_FILE) throw new Error('size mismatch: ' + f.path);
        });
        if (total > MAX_TOTAL) throw new Error('payload too large');
        if (!seen['pl_index.js']) throw new Error('pl_index.js missing');
        const id = sha256(manifestText).slice(0, 12);
        const dir = path.join(this.runs, id);
        rmrf(dir);
        mkdirp(dir);
        m.files.forEach((f) => {
            const to = path.join(dir, f.path);
            mkdirp(path.dirname(to));
            const from = path.join(this.blobs, f.sha);
            try { fs.chmodSync(from, parseInt(f.mode, 8)); } catch (e) { /* ignore */ }
            try { fs.linkSync(from, to); } catch (e) { fs.copyFileSync(from, to); fs.chmodSync(to, parseInt(f.mode, 8)); }
        });
        fs.writeFileSync(path.join(dir, 'manifest.json'), manifestText);
        this.state.bad = this.state.bad.filter((b) => b !== id);
        if (this.state.current !== id) this.state.previous = this.state.current;
        this.state.current = id;
        this.state.builtinVersion = this.builtinVersion;
        this.state.pending = { id: id, t: Date.now() };
        this._save();
        return { id: id, files: m.files.length, seq: m.seq };
    }

    rollback(reason) {
        const s = this.state;
        if (s.current) this._markBad(s.current);
        s.pending = null;
        this._save();
        this.log.warn('ota: rolled back (' + (reason || 'requested') + ')');
    }

    /** keep the current and previous payloads' run folders and blobs, drop the rest */
    gc() {
        const keep = {}, keepBlob = {};
        [this.state.current, this.state.previous].filter(Boolean).forEach((id) => {
            keep[id] = 1;
            const m = this._manifest(id);
            if (m) m.files.forEach((f) => { keepBlob[f.sha] = 1; });
        });
        try { fs.readdirSync(this.runs).forEach((n) => { if (!keep[n]) rmrf(path.join(this.runs, n)); }); } catch (e) { /* ignore */ }
        try { fs.readdirSync(this.blobs).forEach((n) => { if (!keepBlob[n]) rmrf(path.join(this.blobs, n)); }); } catch (e) { /* ignore */ }
    }

    // ---- HTTP (called by phonehome.js) -----------------------------------------------------------------
    handle(req, res, u) {
        const send = (code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }); res.end(b); };
        const body = (max, cb) => {
            const chunks = []; let n = 0, dead = false;
            req.on('data', (d) => { n += d.length; if (n > max) { dead = true; send(413, { error: 'too large' }); req.destroy(); } else chunks.push(d); });
            req.on('end', () => { if (!dead) cb(Buffer.concat(chunks)); });
        };
        try {
            if (u.pathname === '/cb/ota/state' && req.method === 'GET') return send(200, { info: this.info(), builtin: true, have: this.have(), bad: this.state.bad, previous: this.state.previous });
            if (u.pathname === '/cb/ota/file' && req.method === 'PUT') {
                return body(MAX_FILE + 1024, (b) => {
                    try {
                        const gz = String(req.headers['content-encoding'] || '') === 'gzip';
                        this.putBlob(u.searchParams.get('sha') || '', gz ? zlib.gunzipSync(b) : b);
                        send(200, { ok: true });
                    } catch (e) { send(400, { error: String(e.message || e) }); }
                });
            }
            if (u.pathname === '/cb/ota/apply' && req.method === 'POST') {
                return body(1024 * 1024, (b) => {
                    try {
                        const j = JSON.parse(b.toString('utf8'));
                        const r = this.apply(j.manifest, j.sig);
                        this.log.info('ota: applied ' + r.id + ' (' + r.files + ' files)');
                        let err = null;
                        try { this.onApplied(); } catch (e) { err = String((e && e.message) || e); }
                        if (err || !this.active || this.active.id !== r.id) {
                            if (this.state.current === r.id) this._markBad(r.id);
                            try { this.onApplied(); } catch (e) { /* the built-in one must not fail */ }
                            try { this.gc(); } catch (e) { /* ignore */ }
                            return send(500, { error: 'payload failed to start, rolled back' + (err ? ': ' + err : '') });
                        }
                        this.healthSoon();
                        send(200, { ok: true, id: r.id, files: r.files, seq: r.seq, info: this.info() });
                    } catch (e) { try { this.gc(); } catch (e2) { /* ignore */ } send(400, { error: String(e.message || e) }); }
                });
            }
            if (u.pathname === '/cb/ota/rollback' && req.method === 'POST') {
                this.rollback('requested over the air');
                try { this.onApplied(); } catch (e) { /* ignore */ }
                return send(200, { ok: true, info: this.info() });
            }
            return send(404, { error: 'not found' });
        } catch (e) { return send(500, { error: String(e.message || e) }); }
    }
}

module.exports = { Payloads, sha256 };
