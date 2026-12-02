'use strict';
/**
 * pl_index.js - the app's real code (the "payload"). The shell (main.js) loads it through ota.js: either this
 * built-in copy or a newer signed one pushed over the air. It must only use node built-ins, its own pl_*.js files
 * and what the shell hands over in `api` (kit pieces, the PhoneHome queue, native helper runner).
 *
 * create(api) returns { render(), click(name), tab(i), start(), stop() }.
 */
const UI = require('./pl_ui');
const ST = require('./pl_selftest');
const AR = require('./pl_audioroute');
const { Video } = require('./pl_video');
const { Tube } = require('./pl_tube');
const fs = require('fs');
const path = require('path');

/** how much can the app's data folder hold? (app.json maxDiskUsage asks for 320 MB; does the platform give it?) Once, in 16 MB steps up to 192 MB. */
function quotaProbe(dataDir) {
    const mark = path.join(dataDir, 'quota.json'), tmp = path.join(dataDir, 'quota.tmp');
    try { return JSON.parse(fs.readFileSync(mark, 'utf8')); } catch (e) { /* not measured yet */ }
    const r = { mb: 0, stop: null }, chunk = Buffer.alloc(16 * 1024 * 1024, 1);
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'w');
        for (let i = 0; i < 12; i++) { fs.writeSync(fd, chunk, 0, chunk.length); r.mb += 16; }
        r.stop = 'reached 192 MB';
    } catch (e) { r.stop = e.code || String(e); }
    try { if (fd !== null) fs.closeSync(fd); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    try { fs.writeFileSync(mark, JSON.stringify(r)); } catch (e) { /* ignore */ }
    return r;
}

function create(api) {
    const { ctx, log, home, version, kit } = api;
    const state = { running: false, step: '', report: null, version, note: '', payload: api.payloadInfo() };
    let page = UI.PAGES[0];
    let stopped = false;
    const video = new Video(api);
    const tube = new Tube(Object.assign({}, api, { showVideo: () => { page = 'Video'; api.kick(); } }), video);
    // parked only: the car moving stops a video
    const moveWatch = setInterval(() => { if (api.parked() === false && tube.proc) tube.stop('car moving'); }, 1000);
    // a port of the payload's own (the shell's 8773 routes are fixed): does Tailscale bring other ports in too?
    let side = null;
    try {
        side = require('http').createServer((q, r) => {
            const u = require('url').parse(q.url, true);
            try { if (u.pathname.indexOf('/tube/') === 0) return tube.handle(q, r, u); } catch (e) { log.error('tube: ' + ((e && e.stack) || e)); r.writeHead(500); return r.end(String(e)); }
            r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ ok: true, payload: api.payloadInfo() }));
        });
        side.on('error', (e) => log.warn('side port: ' + e.message));
        side.listen(8774, '127.0.0.1');
    } catch (e) { log.warn('side port: ' + e); }
    // the Video page plays the test clip by itself while parked (the buttons are fixed by the Store install)
    const enterPage = () => {
        if (page !== 'Video' || video.state.playing || tube.proc || api.parked() === false) return;
        if (video.state.result && Date.now() - video.state.finished < 5000) return;
        video.start(20, (res) => { video.state.finished = Date.now(); home.save('video-' + res.when.replace(/[:.]/g, '-') + '.json', { kind: 'car-browser-video', version, payload: api.payloadInfo(), video: res }); repaint(); });
        repaint();
    };

    const render = async () => {
        if (stopped) return;
        const cv = ctx.canvas(UI.W, UI.H) || new kit.Canvas(UI.W, UI.H);
        state.payload = api.payloadInfo();
        UI.draw(cv, kit.G, ctx.theme(), Object.assign({ phone: home.view() }, state), page, ST.summary, api.parked(), video, tube.state());
        await ctx.ui.image('MAIN_GFX', cv);
    };
    const repaint = () => api.kick();

    async function run(why) {
        if (state.running || stopped) return;
        state.running = true; state.step = why;
        log.info('self-test start (' + why + ')');
        repaint();
        try {
            const report = await ST.run(ctx, log, { version, why });
            state.step = 'sound routes';
            try { report.audioRoute = await AR.probe(ctx, log, 6000); } catch (e) { report.audioRoute = { error: String((e && e.stack) || e) }; }
            try { report.audioManager = await AR.manager(ctx, log); } catch (e) { report.audioManager = { error: String(e) }; }
            try { report.native = await api.native('cbprobe', [], { timeout: 10000 }); } catch (e) { report.native = { error: String(e) }; }
            try { report.quota = quotaProbe(ctx.dataDir); } catch (e) { report.quota = { error: String(e) }; }
            report.payload = api.payloadInfo();
            state.report = report;
            home.save('selftest-' + report.started.replace(/[:.]/g, '-') + '.json', report);
        } catch (e) { log.error('self-test: ' + ((e && e.stack) || e)); }
        state.running = false; state.step = '';
        repaint();
    }

    async function sound() {
        if (state.running || state.toning) return;
        if (api.parked() === false) { state.note = 'Sound test only while parked'; return repaint(); }
        state.toning = true; state.note = 'Sound test: listen for a short tone...'; repaint();
        try {
            const tone = await AR.tone(ctx, log, (m) => { state.note = m; repaint(); });
            if (state.report) state.report.tone = tone;
            home.save('tone-' + tone.when.replace(/[:.]/g, '-') + '.json', { kind: 'car-browser-tone', version, payload: api.payloadInfo(), tone, audioRoute: state.report && state.report.audioRoute });
            state.note = 'Sound test done: did you hear a tone? (the result was sent)';
        } catch (e) { log.error('tone: ' + ((e && e.stack) || e)); state.note = 'Sound test failed: ' + e; }
        state.toning = false; repaint();
    }

    return {
        render,
        click(name) {
            if (name === 'BTN_RUN') return run('button');
            if (name === 'BTN_SOUND') return sound();
            if (name === 'BTN_PAGE') { page = UI.PAGES[(UI.PAGES.indexOf(page) + 1) % UI.PAGES.length]; enterPage(); return render(); }
        },
        tab(i) { if (UI.PAGES[i]) page = UI.PAGES[i]; enterPage(); return render(); },
        run,   // the server's /cb/run
        start() { return run('app start'); },
        stop() { stopped = true; clearInterval(moveWatch); try { tube.stop('app code replaced'); } catch (e) { /* ignore */ } try { side && side.close(); } catch (e) { /* ignore */ } },
    };
}

module.exports = { create };
