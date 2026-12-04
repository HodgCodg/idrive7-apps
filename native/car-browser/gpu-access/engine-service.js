'use strict';
/**
 * car-browser-engine (root, Node 8): installs Car Browser's web engine where the app's disk quota (about 300 MB) does
 * not count, so full Chrome with Widevine (about 390 MB unpacked) fits: /var/opt/public/car-browser-engine/engine.
 *
 * Only through a local socket, /run/car-browser-engine/engine.sock (no network port). The app streams to it what the
 * server sent (PUT :8774/web/engine with a signature): one JSON line { manifest, sig }, then the .tar.gz, then it
 * half-closes. The manifest { app: "car_browser-engine", version, sha256, size } must carry a valid signature by the
 * Car Browser OTA key (ota_key.pub beside this file) and match the archive's size and sha256, else nothing is
 * installed. The archive holds one folder, engine/; it is unpacked beside the old engine and swapped in. Answers one
 * JSON line. GET-like: a connection that sends {"status":true} gets the installed version.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const SOCK_DIR = '/run/car-browser-engine';
const SOCK = path.join(SOCK_DIR, 'engine.sock');
const ROOT = '/var/opt/public/car-browser-engine';
const PUB = fs.readFileSync(path.join(__dirname, 'ota_key.pub'), 'utf8');
const MAX = 600 * 1024 * 1024;
let busy = false;

const LOG = '/run/car-browser-engine/log';   // the app can read this (it cannot read the journal)
function log(m) {
    const line = new Date().toISOString() + ' car-browser-engine: ' + m + '\n';
    process.stdout.write(line);
    try { fs.appendFileSync(LOG, line, { mode: 0o644 }); if (fs.statSync(LOG).size > 200000) fs.renameSync(LOG, LOG + '.1'); } catch (e) { /* ignore */ }
}
const IDLE_MS = 90000;   // an upload that sends nothing for this long is dropped, and the installer is free again
function rmrf(p) { try { cp.execFileSync('/bin/rm', ['-rf', p]); } catch (e) { /* ignore */ } }
function version() {
    try { return fs.readFileSync(path.join(ROOT, 'engine', 'VERSION'), 'utf8').trim(); } catch (e) { return null; }
}

function serve(c) {
    let buf = Buffer.alloc(0), head = null, out = null, hash = null, got = 0, m = null, done = false;
    const tgz = path.join(ROOT, 'incoming.tar.gz');
    const answer = (o) => { if (done) return; done = true; try { c.end(JSON.stringify(o) + '\n'); } catch (e) { /* gone */ } };
    const fail = (e) => {
        log('refused: ' + (e && e.message || e));
        if (out) { try { out.destroy(); } catch (x) { /* ignore */ } rmrf(tgz); }
        if (m) busy = false;
        answer({ ok: false, error: String(e && e.message || e) });   // the rest of the upload is read and dropped
    };
    let logged = 0;
    c.setTimeout(IDLE_MS, () => { if (!done) fail('nothing received for ' + IDLE_MS / 1000 + ' s (' + got + ' bytes in)'); c.destroy(); });
    c.on('error', (e) => { if (!done) fail(e); });
    c.on('close', () => { if (!done && m) fail('connection closed after ' + got + ' bytes'); });
    c.on('data', (d) => {
        if (done) return;
        if (!head) {
            buf = Buffer.concat([buf, d]);
            const i = buf.indexOf(10);
            if (i < 0) { if (buf.length > 65536) fail('header too long'); return; }
            try { head = JSON.parse(buf.slice(0, i).toString('utf8')); } catch (e) { return fail('bad header'); }
            if (head.status) return answer({ ok: true, version: version(), busy, dir: path.join(ROOT, 'engine') });
            if (head.netdiag) {   // read-only network check (netdiag.sh, fixed commands): the app's report shows it
                return cp.execFile('/bin/sh', [path.join(__dirname, 'netdiag.sh')], { timeout: 60000, maxBuffer: 4 << 20 }, (e, out) => {
                    log('netdiag ' + (out || '').length + ' bytes');
                    answer({ ok: true, netdiag: String(out || '') + (e ? '\n(netdiag: ' + e.message + ')' : '') });
                });
            }
            try {
                const v = crypto.createVerify('SHA256');
                v.update(String(head.manifest || ''));
                if (!v.verify(PUB, Buffer.from(String(head.sig || ''), 'base64'))) throw new Error('signature does not verify');
                m = JSON.parse(head.manifest);
                if (m.app !== 'car_browser-engine' || !/^[0-9a-f]{64}$/.test(m.sha256) || !(m.size > 0 && m.size < MAX)) throw new Error('bad manifest');
                if (busy) { m = null; throw new Error('an install is running'); }
                busy = true;
                try { fs.mkdirSync(ROOT); } catch (e) { if (e.code !== 'EEXIST') throw e; }
                fs.chmodSync(ROOT, 0o755);
            } catch (e) { return fail(e); }
            log('receiving engine ' + m.version + ' (' + (m.size / 1048576).toFixed(0) + ' MB)');
            hash = crypto.createHash('sha256');
            out = fs.createWriteStream(tgz, { mode: 0o600 });
            out.on('error', fail);
            d = buf.slice(i + 1);
        }
        if (!d.length) return;
        got += d.length;
        if (got > m.size) return fail('more bytes than the manifest says');
        hash.update(d);
        if (got - logged >= 20 * 1048576) { logged = got; log('received ' + (got / 1048576).toFixed(0) + ' MB'); }
        if (!out.write(d)) { c.pause(); out.once('drain', () => c.resume()); }
    });
    c.on('end', () => {
        if (done || !m) return;
        out.end(() => {
            try {
                if (got !== m.size) throw new Error('got ' + got + ' bytes, the manifest says ' + m.size);
                if (hash.digest('hex') !== m.sha256) throw new Error('archive does not match its sha256');
                const tmp = path.join(ROOT, 'unpack');
                rmrf(tmp); fs.mkdirSync(tmp);
                cp.execFileSync('/bin/tar', ['-xzf', tgz, '-C', tmp], { stdio: 'ignore', timeout: 600000 });
                if (!fs.existsSync(path.join(tmp, 'engine', 'chrome-headless-shell'))) throw new Error('no engine/chrome-headless-shell in the archive');
                cp.execFileSync('/bin/chown', ['-R', '0:0', tmp]);
                cp.execFileSync('/bin/chmod', ['-R', 'a+rX,go-w', tmp]);
                rmrf(path.join(ROOT, 'engine.old'));
                if (fs.existsSync(path.join(ROOT, 'engine'))) fs.renameSync(path.join(ROOT, 'engine'), path.join(ROOT, 'engine.old'));
                fs.renameSync(path.join(tmp, 'engine'), path.join(ROOT, 'engine'));
                rmrf(tmp); rmrf(tgz); rmrf(path.join(ROOT, 'engine.old'));
                busy = false;
                log('installed engine ' + version());
                answer({ ok: true, version: version(), dir: path.join(ROOT, 'engine') });
            } catch (e) { fail(e); }
        });
    });
}

try { fs.mkdirSync(SOCK_DIR); } catch (e) { /* exists */ }
fs.chmodSync(SOCK_DIR, 0o755);
try { fs.unlinkSync(SOCK); } catch (e) { /* none */ }
const srv = net.createServer({ allowHalfOpen: true }, serve);   // the sender half-closes, then reads the answer
srv.listen(SOCK, () => { fs.chmodSync(SOCK, 0o666); log('listening on ' + SOCK + ', engine ' + (version() || 'none')); });
