'use strict';
/**
 * remote.js - lets the owner's server check the light show without anyone at the screen.
 *
 * Tailscale on the head unit runs in userspace mode: connections IN arrive on 127.0.0.1 (as for Car Browser's
 * phonehome.js). So this serves on 127.0.0.1:PORT only:
 *   GET  /ba/status           lights, the scene on, the Bass tap, recent log lines
 *   POST /ba/look?kind=k[&speed=1..3]   put an animation on (as tapping it on the Animations page)
 *   POST /ba/off              the car's own color back
 *   POST /ba/test[?ms=8000]   every animation in turn for ms each, then the look from before back; GET /ba/test: results
 *   POST /ba/bench[?n=16]     where a light write's time goes (bench.js); the lights' writing held meanwhile
 *   POST /ba/sync?predict=0|1&offset=ms   Bass's kick timing: aim ahead of the beat or not, and a nudge (ms)
 *   GET  /ba/amb/catalog?q=re, POST /ba/amb/burst   the car's own ambient light interfaces (ambx.js)
 * Localhost only. Node 8 syntax.
 */
const http = require('http');
const url = require('url');
const S = require('./scenes');
const { bench } = require('./bench');
const ambx = require('./ambx');

const PORT = 8779;
const LOG_LINES = 200;

/** keeps the last LOG_LINES lines the app logs (log.info/warn/error still go where they went) */
function tapLog(log) {
    const lines = [];
    ['debug', 'info', 'warn', 'error'].forEach((k) => {
        const f = log[k];
        if (typeof f !== 'function') return;
        log[k] = function () {
            try {
                lines.push(new Date().toISOString().slice(11, 23) + ' ' + k + ' ' + Array.prototype.map.call(arguments, String).join(' '));
                if (lines.length > LOG_LINES) lines.shift();
            } catch (e) { /* never break logging */ }
            return f.apply(log, arguments);
        };
    });
    return lines;
}

class Remote {
    constructor(o) {
        this.o = o;                    // { lights, control, bass, strobe, version, log, lines, panicked: () => bool }
        this.test = null;
        this.server = null;
    }

    lightsNow() {
        const L = this.o.lights;
        return {
            state: L.state, error: L.error, blind: L.blind, writeFirst: L.writeFirst,
            writesPerSec: Math.round(L.rate * 10) / 10, framesPerSec: Math.round(L.fps * 10) / 10, writes: L.writes,
            writeMs: L.writeMs, latency: Math.round(L.latency || 0), predict: L.predict !== false, offset: L.offset || 0,
            kicks: { predicted: L.predicted || 0, reacted: L.reacted || 0 },
            found: L.lights.map((l) => ({ name: l.name, bus: l.bus, nad: l.nad, fault: !!l.fault, blind: !!l.blind })),
            now: L.scene ? L.lights.map((l) => { const x = L._last.get(l); return x ? { name: l.name, rgb: x.rgb, bright: x.bright, msAgo: Date.now() - x.at } : { name: l.name }; }) : null,
        };
    }

    status() {
        const { lights, control, bass, strobe } = this.o;
        return {
            app: 'bass_ambient', version: this.o.version, payload: global.__bassAmbientShell ? global.__bassAmbientShell.payload() : null, time: new Date().toISOString(),
            on: control.on(), look: control.look(), scene: lights.scene, away: !!control._away, panicked: !!this.o.panicked(),
            strobe: strobe ? strobe.running || null : null,
            lights: this.lightsNow(),
            bass: { state: bass.state, why: bass.why, level: bass.level(), beat: bass.beat(), tap: bass.tap(), kick: bass.kick(), sync: bass.sync() },
            test: this.test,
            log: this.o.lines.slice(-80),
        };
    }

    async runTest(ms) {
        const { lights, control, bass, log } = this.o;
        const before = { on: control.on(), look: control.look() };
        const t = this.test = { started: new Date().toISOString(), msEach: ms, done: false, steps: [] };
        const sleep = (x) => new Promise((r) => setTimeout(r, x));
        log.info('remote: test start, ' + S.KINDS.length + ' animations, ' + ms + ' ms each');
        try {
            for (const kind of S.KINDS) {
                for (const speed of kind === 'solid' ? [2] : [1, 2, 3]) {
                    const w0 = lights.writes;
                    control.setLook({ kind, speed });
                    const levels = [], states = {};
                    let beats = 0;
                    const each = Math.max(1000, Math.round(ms / (kind === 'solid' ? 1 : 3)));
                    for (let x = 0; x < each; x += 250) {
                        await sleep(250);
                        if (kind === 'bass') { levels.push(bass.level()); if (bass.beat()) beats++; states[bass.state + (bass.why ? ' ' + bass.why : '')] = 1; }
                    }
                    const step = {
                        kind, speed, ms: each, lightsState: lights.state, error: lights.error,
                        writes: lights.writes - w0, writesPerSec: Math.round(lights.rate * 10) / 10, framesPerSec: Math.round(lights.fps * 10) / 10,
                        sample: this.lightsNow().now,
                    };
                    if (kind === 'bass') {
                        const s = levels.slice().sort((a, b) => a - b);
                        step.bass = { states: Object.keys(states), levelMin: s[0], levelMax: s[s.length - 1], levelMedian: s[s.length >> 1], beatSamples: beats };
                    }
                    t.steps.push(step);
                    log.info('remote: ' + kind + '/' + speed + ' ' + step.writes + ' writes, lights ' + step.lightsState + (step.error ? ' (' + step.error + ')' : ''));
                }
            }
        } catch (e) {
            t.error = String(e && e.stack || e);
        } finally {
            if (before.on) control.setLook(before.look);
            else { control.settings.set('look', before.look); control.carColor(); }
            t.done = true; t.ended = new Date().toISOString();
            log.info('remote: test done, the look from before back');
        }
    }

    start() {
        const send = (res, code, obj) => {
            const b = JSON.stringify(obj);
            res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
            res.end(b);
        };
        this.server = http.createServer((req, res) => {
            try {
                const u = url.parse(req.url, true);
                const p = u.pathname, post = req.method === 'POST';
                if (p === '/ba/status') return send(res, 200, this.status());
                if (p === '/ba/test' && !post) return send(res, 200, this.test || {});
                if (p === '/ba/tap') {
                    const cmd = String(u.query.cmd || '').replace(/[^A-Za-z0-9_ .-]/g, '').slice(0, 200);
                    this.o.bass.tapCommand(cmd, Math.max(500, Math.min(8000, Number(u.query.ms) || 2500))).then((l) => send(res, 200, { cmd, lines: l }));
                    return;
                }
                if (p === '/ba/audio') { this.o.bass.audio().then((a) => send(res, 200, a), (e) => send(res, 500, { error: String(e) })); return; }
                if (!post) return send(res, 404, { error: 'not found' });
                if (p === '/ba/look') {
                    if (S.KINDS.indexOf(u.query.kind) < 0) return send(res, 400, { error: 'kind: one of ' + S.KINDS.join(', ') });
                    const patch = { kind: u.query.kind };
                    if (u.query.speed) patch.speed = Math.max(1, Math.min(3, Number(u.query.speed) || 2));
                    this.o.control.setLook(patch);
                    return send(res, 200, { ok: true, look: this.o.control.look() });
                }
                if (p === '/ba/probe') {
                    const src = Number(u.query.source), ms = Math.max(1000, Math.min(10000, Number(u.query.ms) || 4000));
                    if (!(src > 0)) return send(res, 400, { error: 'source=<id>' });
                    this.o.bass.probe(src, ms).then((r) => send(res, 200, r), (e) => send(res, 500, { error: String(e) }));
                    return;
                }
                if (p === '/ba/amb/catalog') {
                    try { return send(res, 200, ambx.find(String(u.query.q || 'ambient'))); } catch (e) { return send(res, 500, { error: String(e) }); }
                }
                if (p === '/ba/amb/burst' && post) {
                    let body = '';
                    req.on('data', (d) => { body += d; if (body.length > 200000) req.destroy(); });
                    req.on('end', () => {
                        let b;
                        try { b = JSON.parse(body || '{}'); } catch (e) { return send(res, 400, { error: 'body: ' + e.message }); }
                        ambx.burst(this.o.signals, b, this.o.log).then((r) => send(res, 200, r), (e) => send(res, 500, { error: String(e) }));
                    });
                    return;
                }
                if (p === '/ba/bench' && post) {
                    if (this._benching) return send(res, 409, { error: 'a bench is running' });
                    this._benching = true;
                    const n = Math.max(4, Math.min(60, Number(u.query.n) || 16));
                    bench(this.o.lights, n, this.o.log).then((r) => { this._benching = false; send(res, 200, r); }, (e) => { this._benching = false; send(res, 500, { error: String(e) }); });
                    return;
                }
                if (p === '/ba/sync' && post) {
                    const L = this.o.lights;
                    if (u.query.predict != null) L.predict = u.query.predict !== '0';
                    if (u.query.offset != null) L.offset = Math.max(-400, Math.min(400, Number(u.query.offset) || 0));
                    return send(res, 200, { predict: L.predict !== false, offset: L.offset || 0, latency: Math.round(L.latency || 0) });
                }
                if (p === '/ba/off') { this.o.control.carColor(); return send(res, 200, { ok: true }); }
                if (p === '/ba/test') {
                    if (this.test && !this.test.done) return send(res, 409, { error: 'a test is running' });
                    const ms = Math.max(3000, Math.min(30000, Number(u.query.ms) || 8000));
                    this.runTest(ms);
                    return send(res, 200, { ok: true, msEach: ms });
                }
                return send(res, 404, { error: 'not found' });
            } catch (e) { return send(res, 500, { error: String(e) }); }
        });
        // the shell (main.js) owns the port, so a broken payload can still be replaced; without it (tests) listen here
        if (global.__bassAmbientShell) { global.__bassAmbientShell.route((req, res) => this.server.emit('request', req, res)); this.o.log.info('remote: on the shell\'s port'); return; }
        this.server.on('error', (e) => { this.o.log.warn('remote: ' + e.message); this.server = null; });
        this.server.listen(PORT, '127.0.0.1', () => this.o.log.info('remote: on 127.0.0.1:' + PORT));
    }
}

module.exports = { Remote, tapLog, PORT };
