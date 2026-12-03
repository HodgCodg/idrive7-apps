'use strict';
// Over-the-air payload test. RUN IT WITH NODE 8 (the car's runtime): node8 kit/tools/test_car_browser_ota.js
// Stages the shell pieces in a temp dir, serves the real pull endpoint, and pushes with the real deploy/ota-push.py.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert'), http = require('http');
const ROOT = path.join(__dirname, '..', '..');
const APP = path.join(ROOT, 'apps', 'car_browser');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ota-'));
const shellDir = path.join(tmp, 'shell'), data = path.join(tmp, 'data');
fs.mkdirSync(shellDir); fs.mkdirSync(data);
fs.readdirSync(APP).filter((f) => /\.js$/.test(f) && f !== 'main.js').forEach((f) => fs.copyFileSync(path.join(APP, f), path.join(shellDir, f)));
const { Payloads } = require(path.join(shellDir, 'ota'));
const { PhoneHome } = require(path.join(shellDir, 'phonehome'));
const log = { info() {}, warn() {}, error(m) { if (process.env.DBG) console.log('E', m); } };
let reloads = 0, p = null, home = null;
const make = () => {
    p = new Payloads({ log, shell: 1, builtinVersion: 'T1', builtinDir: shellDir, dataDir: data, onApplied: () => { reloads++; p.load({ log, payloadInfo: () => p.info(), parked: () => true, kick() {}, ctx: {}, home: {}, version: 'T1', kit: {} }); } });
    p.boot(); p.load({ log, payloadInfo: () => p.info(), parked: () => true, kick() {}, ctx: {}, home: {}, version: 'T1', kit: {} });
    return p;
};
const push = (args, env) => new Promise((res) => cp.execFile('python3', [path.join(ROOT, 'deploy', 'car-browser-receiver', 'ota-push.py')].concat(args || []), { env: Object.assign({}, process.env, { CB_CAR: 'http://127.0.0.1:8773', CB_SOURCE: 'working' }, env || {}) }, (e, out, err) => res({ code: e ? e.code : 0, out: String(out), err: String(err) })));
const req = (method, url, body, headers) => new Promise((res, rej) => {
    const u = require('url').parse('http://127.0.0.1:8773' + url);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.path, method, headers }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res({ code: x.statusCode, body: b })); });
    r.on('error', rej); if (body) r.write(body); r.end();
});
const signed = (manifest, key) => {
    const text = JSON.stringify(manifest);
    const sig = cp.execFileSync('openssl', ['dgst', '-sha256', '-sign', key], { input: text });
    return { manifest: text, sig: sig.toString('base64') };
};

(async () => {
    make();
    assert.strictEqual(p.info().kind, 'builtin');
    home = new PhoneHome({ dataDir: data, log, ota: { handle: (a, b, c) => p.handle(a, b, c) } });; home.start();   // p is re-made by make()
    await new Promise((r) => setTimeout(r, 300));

    // 1. a first push applies and the payload becomes the OTA one
    let r = await push([]);
    assert.strictEqual(r.code, 0, 'push: ' + r.out + r.err);
    assert(/applied/.test(r.out), r.out);
    assert.strictEqual(p.info().kind, 'ota'); assert.strictEqual(reloads, 1);
    const first = p.info().id;
    // 2. a second identical push sends nothing (delta) and is refused as not newer only if seq did not grow: wait 1 s
    await new Promise((x) => setTimeout(x, 1100));
    r = await push(['--dry-run']);
    assert(/0 to send/.test(r.out), 'delta: ' + r.out);
    // 3. the helper program runs from the payload
    // binaries are linked for the head unit's loader (/lib/ld-linux-x86-64.so.2): run only where that path exists
    const bin = path.join(p.active.dir, 'bin', 'cbprobe');
    assert((fs.statSync(bin).mode & 0o111) !== 0, 'helper is executable');
    if (fs.existsSync('/lib/ld-linux-x86-64.so.2')) {
        const n = await p.native(p.active, 'cbprobe', [], { timeout: 8000 });
        assert(n.ok && /"tool":"cbprobe"/.test(n.out), 'native: ' + JSON.stringify(n));
    }
    // 4. a tampered manifest and a manifest signed by another key are refused
    const st = JSON.parse((await req('GET', '/cb/ota/state')).body);
    assert(st.have.length >= 5);
    const m = JSON.parse(p._manifest(first) ? fs.readFileSync(path.join(p.runs, first, 'manifest.json'), 'utf8') : '{}');
    m.seq += 5;
    const other = path.join(tmp, 'other.pem'); cp.execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', other]);
    let a = await req('POST', '/cb/ota/apply', JSON.stringify(signed(m, other)), { 'Content-Type': 'application/json' });
    assert.strictEqual(a.code, 400); assert(/signature/.test(a.body), a.body);
    const good = signed(m, process.env.CB_OTA_KEY || path.join(os.homedir(), '.car-browser-ota', 'ota-private.pem'));
    a = await req('POST', '/cb/ota/apply', JSON.stringify({ manifest: good.manifest.replace('"seq":', '"seq": '), sig: good.sig }), { 'Content-Type': 'application/json' });
    assert.strictEqual(a.code, 400); assert(/signature/.test(a.body), 'tampered: ' + a.body);
    // 5. a payload that throws while loading is rolled back at once and the built-in/previous one keeps running
    const bad = path.join(tmp, 'bad'); fs.mkdirSync(bad);
    fs.writeFileSync(path.join(bad, 'pl_index.js'), "throw new Error('boom');\n");
    await new Promise((x) => setTimeout(x, 1100));
    r = await push([], { CB_PAYLOAD_DIR: bad, CB_NATIVE_DIR: path.join(tmp, 'none') });
    assert.notStrictEqual(r.code, 0); assert(/rolled back/.test(r.out + r.err), r.out + r.err);
    assert.strictEqual(p.info().kind, 'ota'); assert.strictEqual(p.info().id, first, 'previous payload kept running');
    assert(p.state.bad.length === 1);
    // 6. a payload that dies right after apply (never healthy) is marked bad at the next start
    await new Promise((x) => setTimeout(x, 1100));
    r = await push([]);
    assert.strictEqual(r.code, 0, r.out + r.err);
    const second = p.info().id; assert.notStrictEqual(second, first);
    assert(p.state.pending && p.state.pending.id === second);
    make();   // the process "restarted" before 20 s of health
    assert(p.state.bad.indexOf(second) >= 0, 'marked bad'); assert.strictEqual(p.info().id, first, 'came back to the previous payload');
    // 7. three faults in 30 s roll an OTA payload back
    assert(!p.fault(new Error('x'))); assert(!p.fault(new Error('x'))); assert(p.fault(new Error('x')));
    assert.strictEqual(p.state.current, null);
    // 8. a Store build with another version drops the OTA payload
    await new Promise((x) => setTimeout(x, 1100));
    r = await push([]);
    assert.strictEqual(r.code, 0, r.out + r.err);
    const idNow = p.state.current; assert(idNow);
    p.builtinVersion = 'T2'; const p2 = new Payloads({ log, shell: 1, builtinVersion: 'T2', builtinDir: shellDir, dataDir: data }); p2.boot();
    assert.strictEqual(p2.state.current, null);
    console.log('car_browser OTA: all checks passed (node ' + process.version + ')');
    process.exit(0);
})().catch((e) => { console.log('FAIL', e && e.stack || e); process.exit(1); });
