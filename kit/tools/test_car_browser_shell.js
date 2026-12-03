'use strict';
// The REAL shell (main.js as app.js) in the kit's head-unit stub, taken through over-the-air cycles with real pushes.
// RUN WITH NODE 8:  node8 kit/tools/test_car_browser_shell.js   (builds dist/car_browser, which is git-ignored)
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert'), http = require('http');
const ROOT = path.join(__dirname, '..', '..');
const APP = path.join(ROOT, 'apps', 'car_browser');
cp.execFileSync('python3', [path.join(ROOT, 'kit', 'tools', 'build.py'), 'car_browser', '--preview-only'], { stdio: 'ignore' });
const { headUnit } = require('./hu-stub');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-shell-'));
let frames = 0;
const hu = headUnit(path.join(ROOT, 'dist', 'car_browser'), { dataDir: path.join(tmp, 'data'), fresh: true, image: async () => { frames++; } });
hu.ctx.signals = { watch: async () => ({ available: false, shutdown() {} }), proxy: async () => { throw new Error('no car'); }, call: async () => { throw new Error('no car'); }, on: async () => {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (p) => new Promise((res, rej) => http.get({ hostname: '127.0.0.1', port: 8773, path: p }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res(JSON.parse(b))); }).on('error', rej));
const push = (dir, args) => new Promise((res) => cp.execFile('python3', [path.join(ROOT, 'deploy', 'car-browser-receiver', 'ota-push.py')].concat(args || []), { env: Object.assign({}, process.env, { CB_CAR: 'http://127.0.0.1:8773', CB_SOURCE: 'working', CB_PAYLOAD_DIR: dir, CB_NATIVE_DIR: path.join(tmp, 'none') }) }, (e, out, err) => res({ code: e ? e.code : 0, text: out + err })));
// a payload dir = the real pl_* files, with pl_index.js optionally changed
const payload = (name, edit) => {
    const d = path.join(tmp, name); fs.mkdirSync(d);
    fs.readdirSync(APP).filter((f) => /^pl_.*\.js$/.test(f)).forEach((f) => fs.copyFileSync(path.join(APP, f), path.join(d, f)));
    if (edit) fs.writeFileSync(path.join(d, 'pl_index.js'), edit(fs.readFileSync(path.join(d, 'pl_index.js'), 'utf8')));
    return d;
};
const healthy = async (label) => {
    const before = frames;
    await hu.loopFn(); await hu.handlers.BTN_PAGE({ row: 0 }); await hu.loopFn();
    assert(frames > before, label + ': still renders');
};

hu.start();
setTimeout(async () => {
    try {
        await wait(1500);
        await healthy('built-in');
        let st = await get('/cb/ota/state'); assert.strictEqual(st.info.kind, 'builtin');
        // 1. a good OTA payload: swapped in, rendering and buttons rebound to it
        let r = await push(payload('good', (s) => s + '\n// ota 1\n')); assert.strictEqual(r.code, 0, r.text);
        st = await get('/cb/ota/state'); assert.strictEqual(st.info.kind, 'ota'); const good = st.info.id;
        await healthy('ota good'); await hu.handlers.BTN_RUN({ row: 0 }); await healthy('ota good after RUN');
        // 2. throws while loading: refused, the good one keeps running
        await wait(1100);
        r = await push(payload('badload', () => "throw new Error('boom at load');\n")); assert.notStrictEqual(r.code, 0);
        st = await get('/cb/ota/state'); assert.strictEqual(st.info.id, good, 'good payload kept'); await healthy('after bad load');
        // 3. throws from its own timer AFTER the apply answered: must not end the process, must roll back
        await wait(1100);
        r = await push(payload('late', (s) => s.replace("start() { return run('app start'); }", "start() { setTimeout(() => { throw new Error('late boom'); }, 150); return run('app start'); }")));
        assert.strictEqual(r.code, 0, r.text);
        await wait(800);   // reaching this line at all = the process survived the uncaught exception
        st = await get('/cb/ota/state'); assert.strictEqual(st.info.id, good, 'rolled back to the previous payload'); assert(st.bad.length >= 2);
        await healthy('after late boom');
        // 4. a rejected promise nobody awaited counts as a fault but does not end the process
        process.emit('unhandledRejection', new Error('x'));
        await healthy('after unhandled rejection');
        // 5. rollback on request returns to the previous good payload
        await wait(1100);
        r = await push(payload('good2'), []); assert.strictEqual(r.code, 0, r.text);
        r = await push('/nonexistent', ['--rollback']);
        st = await get('/cb/ota/state'); assert.strictEqual(st.info.id, good, 'back to the previous payload'); await healthy('after rollback');
        console.log('car_browser shell: all checks passed (node ' + process.version + ', ' + frames + ' frames)');
        process.exit(0);
    } catch (e) { console.log('FAIL', e && e.stack || e); process.exit(1); }
}, 1500);
