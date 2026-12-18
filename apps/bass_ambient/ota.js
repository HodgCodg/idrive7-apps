'use strict';
/**
 * ota.js - Bass Ambient code updates WITHOUT a Store reinstall (adapted from Car Browser's ota.js).
 *
 * The Store installs a small shell (main.js, this file, ota_key.js) that rarely changes. The app's real code (bass_app.js
 * and its modules) is the PAYLOAD; the one in the Store package is the built-in payload. A newer one is pushed over
 * Tailscale by the owner's server (deploy/bass-ambient/ota-push.py) to 127.0.0.1:8779 (main.js):
 *   GET  /ba/ota/state            what the car runs and which file contents it already holds
 *   PUT  /ba/ota/file?sha=<hex>   one file's bytes (gzip ok), kept by content hash; only changed files are sent
 *   POST /ba/ota/apply            { manifest: "<json text>", sig: "<base64 ECDSA-SHA256 over that exact text>" }
 *   POST /ba/ota/rollback         back to the previous payload (or the built-in one)
 * An applied payload runs from the app's NEXT start (the light app cannot be swapped in place safely).
 * Only a manifest signed by the owner's key (ota_key.js) is applied, and every file must match the sha256 it lists.
 * SAFE BY DESIGN: MainApp wipes an app that exits unexpectedly, so a bad payload must never end the process:
 *   - a payload that throws while loading is marked bad and the built-in one runs instead;
 *   - an uncaught exception from an OTA payload marks it bad and the process stays up (main.js); the next start runs the
 *     previous / built-in payload;
 *   - a payload is "pending" until it has run 60 s; if the process dies while pending, the next start marks it bad;
 *   - a newer Store build drops OTA payloads; a payload built for another shell version is ignored.
 * Files live in <data>/ota/: files/<sha256>, run/<id>/ (hard links; kit -> the built-in kit), state.json. Node 8 syntax.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const PUB = require('./ota_key');

// the data folder holds the current AND the previous payload (a few hundred KB each)
const MAX_FILE = 4 * 1024 * 1024, MAX_TOTAL = 16 * 1024 * 1024, MAX_FILES = 100;
const ENTRY = 'bass_app.js';
const APP = 'bass_ambient';
const HEALTHY_MS = 60000;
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
        return !!m && m.shell === this.shell && this.state.bad.indexOf(id) < 0 && fs.existsSync(path.join(this.runs, id, ENTRY));
    }

    info() {
        const m = this.active && this.active.kind === 'ota' ? this._manifest(this.active.id) : null;
        const nm = this.state.current ? this._manifest(this.state.current) : null;
        return { kind: this.active ? this.active.kind : 'none', id: this.active ? this.active.id : null, content: m ? m.content : null, seq: m ? m.seq : 0, shell: this.shell, pending: !!this.state.pending,
            nextStart: this.state.current ? { id: this.state.current, content: nm ? nm.content : null } : 'builtin', bad: this.state.bad.length };
    }

    /** the payload to run now: the current OTA one, else the built-in one */
    _choose() {
        const id = this.state.current;
        if (id && this._usable(id)) return { kind: 'ota', id: id, dir: path.join(this.runs, id) };
        return { kind: 'builtin', id: 'builtin', dir: this.builtinDir };
    }

    /** load the chosen payload's bass_app.js; one that throws while loading is marked bad and the built-in one runs */
    load() {
        const c = this._choose();
        if (c.kind === 'ota') {
            this.state.pending = this.state.pending || { id: c.id, t: Date.now() };
            this._save();
            try {
                this.active = c;
                require(path.join(c.dir, ENTRY));
                return c;
            } catch (e) {
                this.log.error('ota: payload ' + c.id + ' failed to load: ' + ((e && e.stack) || e));
                this._markBad(c.id);
                Object.keys(require.cache).forEach((k) => { if (k.indexOf(c.dir + path.sep) === 0) delete require.cache[k]; });
            }
        }
        this.active = { kind: 'builtin', id: 'builtin', dir: this.builtinDir };
        require(path.join(this.builtinDir, ENTRY));
        return this.active;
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

    /** after the payload ran HEALTHY_MS without an uncaught exception it is no longer pending */
    healthSoon() {
        clearTimeout(this.healthTimer);
        this.healthTimer = setTimeout(() => { if (this.state.pending) { this.log.info('ota: payload ' + this.state.pending.id + ' is healthy'); this.state.pending = null; this._save(); } }, HEALTHY_MS);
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
        if (m.schema !== 1 || m.app !== APP) throw new Error('not a ' + APP + ' manifest');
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
        if (!seen[ENTRY]) throw new Error(ENTRY + ' missing');
        if (seen.kit || m.files.some((f) => f.path.indexOf('kit/') === 0)) throw new Error('the kit is not part of a payload');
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
        fs.symlinkSync(path.join(this.builtinDir, 'kit'), path.join(dir, 'kit'));   // the payload's require('./kit/...')
        fs.writeFileSync(path.join(dir, 'manifest.json'), manifestText);
        this.state.bad = this.state.bad.filter((b) => b !== id);
        if (this.state.current !== id) this.state.previous = this.state.current;
        this.state.current = id;
        this.state.builtinVersion = this.builtinVersion;
        this.state.pending = null;   // set when it first loads (next start)
        this._save();
        return { id: id, files: m.files.length, seq: m.seq };
    }

    /** a clean exit (MainApp's shutdown, exit code 0) is not the payload's fault: it stays, not pending */
    cleanExit() { if (this.state.pending) { this.state.pending = null; try { this._save(); } catch (e) { /* ignore */ } } }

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
            if (u.pathname === '/ba/ota/state' && req.method === 'GET') return send(200, { info: this.info(), builtin: true, have: this.have(), bad: this.state.bad, previous: this.state.previous });
            if (u.pathname === '/ba/ota/file' && req.method === 'PUT') {
                return body(MAX_FILE + 1024, (b) => {
                    try {
                        const gz = String(req.headers['content-encoding'] || '') === 'gzip';
                        this.putBlob(u.searchParams.get('sha') || '', gz ? zlib.gunzipSync(b) : b);
                        send(200, { ok: true });
                    } catch (e) { send(400, { error: String(e.message || e) }); }
                });
            }
            if (u.pathname === '/ba/ota/apply' && req.method === 'POST') {
                return body(1024 * 1024, (b) => {
                    try {
                        const j = JSON.parse(b.toString('utf8'));
                        const r = this.apply(j.manifest, j.sig);
                        this.log.info('ota: applied ' + r.id + ' (' + r.files + ' files): runs from the next start');
                        send(200, { ok: true, id: r.id, files: r.files, seq: r.seq, runsAt: 'next start', info: this.info() });
                    } catch (e) { try { this.gc(); } catch (e2) { /* ignore */ } send(400, { error: String(e.message || e) }); }
                });
            }
            if (u.pathname === '/ba/ota/rollback' && req.method === 'POST') {
                this.rollback('requested over the air');
                return send(200, { ok: true, runsAt: 'next start', next: this.state.current || 'builtin', info: this.info() });
            }
            return send(404, { error: 'not found' });
        } catch (e) { return send(500, { error: String(e.message || e) }); }
    }
}

module.exports = { Payloads, sha256 };
