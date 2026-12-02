'use strict';
/**
 * Car Browser. 0.1.0 is only the self-test: when the app starts (and on request) it finds out what this
 * head unit can do for an on-car web browser (sound devices, network reach, CPU, libraries, storage) and
 * reports it to the owner's server by itself (phonehome.js). Nothing here changes anything on the car.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { Canvas } = require('./kit/canvas');
const UI = require('./ui');
const ST = require('./selftest');
const { PhoneHome } = require('./phonehome');
const AR = require('./audioroute');

mgu.run({
    async start(ctx) {
        const { ui, settings } = ctx;
        const log = ctx.log;
        const version = (ctx.spec && ctx.spec.version) || '?';
        const state = { running: false, step: '', report: null, version };
        let page = UI.PAGES[0];
        let loop = null;
        let parked = null;
        try {
            const p = require('./kit/parked').watch(ctx, log);
            setInterval(() => { parked = !p.moving(); }, 2000).unref();
        } catch (e) { log.warn('parked check: ' + e); }

        const home = new PhoneHome({ dataDir: ctx.dataDir, log, enabled: () => settings.get('upload') !== false, onRun: () => run('server request'),
            status: () => ({ app: 'car_browser', version, running: state.running, step: state.step, last: state.report && state.report.finished }) });

        const render = async () => {
            const cv = ctx.canvas(UI.W, UI.H) || new Canvas(UI.W, UI.H);
            UI.draw(cv, G, ctx.theme(), Object.assign({ phone: home.view() }, state), page, ST.summary, parked);
            await ui.image('MAIN_GFX', cv);
        };
        const repaint = () => (loop && loop.kick ? loop.kick() : render());
        loop = ctx.loop('MAIN', 2, render);

        async function run(why) {
            if (state.running) return;
            state.running = true; state.step = why;
            log.info('self-test start (' + why + ')');
            repaint();
            try {
                const report = await ST.run(ctx, log, { version, why });
                state.step = 'sound routes';
                try { report.audioRoute = await AR.probe(ctx, log, 6000); } catch (e) { report.audioRoute = { error: String((e && e.stack) || e) }; }
                try { report.audioManager = await AR.manager(ctx, log); } catch (e) { report.audioManager = { error: String(e) }; }
                state.report = report;
                home.save('selftest-' + report.started.replace(/[:.]/g, '-') + '.json', report);
            } catch (e) { log.error('self-test: ' + ((e && e.stack) || e)); }
            state.running = false; state.step = '';
            repaint();
        }

        ui.onClick('BTN_RUN', () => run('button'));
        // the one thing that makes sound: a 1 s quiet tone through BMW's own media player, parked only
        ui.onClick('BTN_SOUND', async () => {
            if (state.running || state.toning) return;
            if (parked === false) { state.note = 'Sound test only while parked'; return repaint(); }
            state.toning = true; state.note = 'Sound test: listen for a short tone...'; repaint();
            try {
                const tone = await AR.tone(ctx, log, (m) => { state.note = m; repaint(); });
                if (state.report) state.report.tone = tone;
                home.save('tone-' + tone.when.replace(/[:.]/g, '-') + '.json', { kind: 'car-browser-tone', version, tone, audioRoute: state.report && state.report.audioRoute });
                state.note = 'Sound test done: did you hear a tone? (the result was sent)';
            } catch (e) { log.error('tone: ' + ((e && e.stack) || e)); state.note = 'Sound test failed: ' + e; }
            state.toning = false; repaint();
        });
        ui.onClick('BTN_PAGE', () => { page = UI.PAGES[(UI.PAGES.indexOf(page) + 1) % UI.PAGES.length]; return render(); });
        if (ctx.onTab) ctx.onTab((i) => { if (UI.PAGES[i]) page = UI.PAGES[i]; return render(); });

        home.start();
        await render();
        run('app start');   // by itself: nobody has to press anything
    },
});
