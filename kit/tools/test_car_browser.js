'use strict';
// Car Browser against the real kit canvas/gauges, no car needed:  node kit/tools/test_car_browser.js
// Runs the self-test on THIS machine (it only reads, and makes outbound connections), checks the report's
// shape, that every page draws, and that the phone-home endpoint serves / acks a report.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const root = path.resolve(__dirname, '..', '..');
const app = path.join(root, 'apps/car_browser');
const src = fs.mkdtempSync(path.join(os.tmpdir(), 'car-browser-'));
fs.mkdirSync(path.join(src, 'kit'));
fs.readdirSync(app).filter((f) => f.endsWith('.js')).forEach((f) => fs.copyFileSync(path.join(app, f), path.join(src, f)));
fs.readdirSync(path.join(root, 'kit/runtime')).filter((f) => f.endsWith('.js')).forEach((f) => fs.copyFileSync(path.join(root, 'kit/runtime', f), path.join(src, 'kit', f)));
['fonts', 'locales'].forEach((d) => { if (fs.existsSync(path.join(root, 'kit/runtime', d))) fs.cpSync(path.join(root, 'kit/runtime', d), path.join(src, 'kit', d), { recursive: true }); });
if (fs.existsSync(path.join(root, 'kit/runtime/locale.json'))) fs.copyFileSync(path.join(root, 'kit/runtime/locale.json'), path.join(src, 'kit', 'locale.json'));
process.on('exit', () => fs.rmSync(src, { recursive: true, force: true }));

const ST = require(path.join(src, 'pl_selftest'));
const { App, PAGES } = require(path.join(src, 'pl_app'));
const { PhoneHome } = require(path.join(src, 'phonehome'));
const AR = require(path.join(src, 'pl_audioroute'));
const G = require(path.join(src, 'kit/gauges'));
const { Recorder: Canvas } = require(path.join(src, 'kit/record'));   // what the GPU renderer gets on the car
const log = { info: () => {}, warn: (m) => console.log('W', m), error: (m) => console.log('E', m) };
const get = (port, p, method) => new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port, path: p, method: method || 'GET' }, (x) => { let b = ''; x.on('data', (d) => (b += d)); x.on('end', () => res({ code: x.statusCode, body: b })); }); r.on('error', rej); r.end(); });

(async () => {
    const t0 = Date.now();
    const report = await ST.run(null, log, { version: 'test' });
    console.log('selftest took ' + (Date.now() - t0) + ' ms');
    ['system', 'libs', 'audio', 'storage', 'commands', 'network'].forEach((k) => { assert(report[k], k + ' missing'); assert(!report[k].error, k + ' failed: ' + report[k].error); });
    assert(report.system.cpus > 0 && /^v\d+/.test(report.system.node));
    assert(Array.isArray(report.commands) && report.commands.length > 5);
    assert(report.network.tcp.length >= 6 && report.network.dns.length === 5);
    JSON.parse(JSON.stringify(report));
    // audio route probe + tone with a fake signals layer
    const calls = [];
    const fake = { signals: {
        watch: async (iface, inst, handlers) => { Object.keys(handlers).forEach((f) => handlers[f]({ f, n: 1 })); return { available: true, error: null, shutdown: () => {} }; },
        proxy: async () => ({ shutdown: () => {} }),
        on: async (p, n, fn) => { fn('PLAYER_STATE_PLAY'); },
        call: async (p, m, params) => { calls.push([m, params.path, fs.existsSync(params.path), fs.statSync(params.path).size]); return { EntError: 'OK' }; },
    }, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tone-')) };
    report.audioRoute = await AR.probe(fake, log, 50);
    assert(report.audioRoute['MediaPlayer@OapGenericMedia'].available);
    fake.signals.call = async (p, m, params) => { if (m === 'playFile') { calls.push([m, params.path, fs.existsSync(params.path), fs.statSync(params.path).size]); return { EntError: 'OK' }; } if (m === 'getListMainSources') return { listMainSources: [{ sourceID: 287, name: 'CarLifeMedia', availability: { availability: 'A_AVAILABLE' }, sourceClassID: 1 }]}; if (m === 'getListMainSinks') return { listMainSinks: [{ sinkID: 1024, name: 'MediaSink_Front', sinkClassID: 1 }] }; if (m === 'connect') return { mainConnectionID: 7, amError: 'E_OK' }; return {}; };
    const mg = await AR.manager(fake, log);
    assert(mg.has287 && mg.has1024, 'manager lists');
    report.tone = await AR.tone(fake, log);
    assert(calls.length >= 1 && calls[0][0] === 'playFile' && calls[0][3] === 44 + 88200 * 2 / 1, 'tone wav: ' + JSON.stringify(calls[0]));
    assert(Array.isArray(report.tone.attempts[0].timeline) && !fs.existsSync(calls[0][1]), 'tone file removed');
    assert(report.exec && Object.keys(report.exec).length >= 3, 'exec test');
    const app = new App({ api: { parked: () => true, kick() {} }, bridge: { connected: () => true }, video: { state: {}, draw: () => false, gpuInfo: () => ({}) },
        tube: { state: () => ({ phase: 'idle' }), active: () => false }, G, ST, status: () => ({ code: 'test', report }), runTests() {}, soundTest() {}, videoTest() {} });
    app.yt.results = [{ id: 'a', title: 'A video', channel: 'C', duration: 61 }];
    app.web.doc = { url: 'https://x', title: 'T', items: [{ t: 'p', text: 'text' }, { t: 'a', text: 'link', href: 'https://y' }] };
    PAGES.concat(['kb']).forEach((p) => {
        const cv = new Canvas(1600, 520);
        cv.own = true;
        if (p === 'kb') { app.page = 'YouTube'; app.edit = 'yt'; } else { app.page = p; app.edit = null; }
        app.draw(cv, require(path.join(src, 'kit/themes')).theme('ice'));
        assert(cv.n > 50, 'page ' + p + ' drew something');
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-data-'));
    let ran = 0;
    const ph = new PhoneHome({ dataDir: dir, log, onRun: () => { ran++; }, status: () => ({ app: 'car_browser' }) });
    ph.start();
    await new Promise((r) => setTimeout(r, 200));
    ph.save('selftest-x.json', report);
    const list = JSON.parse((await get(8773, '/cb/list')).body);
    assert.strictEqual(list.length, 1);
    assert((await get(8773, '/cb/file?name=selftest-x.json')).body.length > 1000);
    await get(8773, '/cb/run');
    assert.strictEqual(ran, 1);
    assert.strictEqual((await get(8773, '/cb/ack?name=selftest-x.json', 'POST')).code, 200);
    assert.strictEqual(JSON.parse((await get(8773, '/cb/list')).body).length, 0);
    assert.strictEqual((await get(8773, '/cb/file?name=../../etc/passwd')).code, 404);
    ph.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('car_browser: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
