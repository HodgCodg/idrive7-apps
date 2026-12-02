'use strict';
/**
 * Car Browser - the SHELL. It changes rarely: everything the app does lives in the payload (pl_*.js and the helper
 * programs in bin/), which ota.js can swap over the air without a Store reinstall (see ota.js). The shell owns the
 * things that cannot be unregistered once made (the screen loop, the button handlers, the pull endpoint) and hands
 * the current payload to them. Bump SHELL only when the shell itself changes in a way old payloads cannot work with.
 */
const SHELL = 1;
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { Canvas } = require('./kit/canvas');
const { PhoneHome } = require('./phonehome');
const { Payloads } = require('./ota');

mgu.run({
    async start(ctx) {
        const { settings } = ctx;
        const log = ctx.log;
        const version = (ctx.spec && ctx.spec.version) || '?';
        let parked = null;
        try {
            const p = require('./kit/parked').watch(ctx, log);
            setInterval(() => { parked = !p.moving(); }, 2000).unref();
        } catch (e) { log.warn('parked check: ' + e); }

        let cur = null, loop = null, payloads = null;
        const nativeOff = async () => ({ ok: false, err: 'over-the-air payloads are off in this run' });
        const api = { ctx, log, version, kit: { G, Canvas, mgu }, parked: () => parked, kick: () => (loop && loop.kick ? loop.kick() : null), native: nativeOff, payloadInfo: () => ({ kind: 'builtin', id: 'builtin', shell: SHELL }) };

        // the shell must always come up: if the payload machinery itself fails (quota, corrupt state), run the built-in payload without it
        try { payloads = new Payloads({ log, shell: SHELL, builtinVersion: version, builtinDir: __dirname, dataDir: ctx.dataDir, onApplied: () => reload() }); payloads.boot(); } catch (e) { log.error('ota off: ' + ((e && e.stack) || e)); payloads = null; }
        const home = new PhoneHome({ dataDir: ctx.dataDir, log, enabled: () => settings.get('upload') !== false, ota: payloads,
            onRun: () => guard(() => cur.run('server request')),
            status: () => ({ app: 'car_browser', version, shell: SHELL, payload: payloads ? payloads.info() : api.payloadInfo() }) });
        api.home = home;

        function load() {
            if (payloads) { try { cur = payloads.load(api); return; } catch (e) { log.error('ota off: ' + ((e && e.stack) || e)); payloads = null; home.ota = null; } }
            cur = require('./pl_index').create(api);
        }
        function reload() {
            const old = cur;
            if (old && old.stop) { try { old.stop(); } catch (e) { /* ignore */ } }
            load();
            if (cur.start) guard(() => cur.start());
            api.kick();
        }
        // every call into the payload is guarded: 3 faults in 30 s roll an OTA payload back to the one before it
        function guard(fn) {
            try {
                const r = fn();
                if (r && r.catch) return r.catch(fault);
                return r;
            } catch (e) { return fault(e); }
        }
        function fault(e) {
            if (!payloads) { log.error('payload error: ' + ((e && e.stack) || e)); return; }
            if (payloads.fault(e)) { try { reload(); } catch (e2) { log.error('reload: ' + ((e2 && e2.stack) || e2)); } }
        }
        // MainApp wipes an app that exits unexpectedly, so an exception from an OTA payload's own timers or callbacks must not
        // end the process. The kit's handler exits; replace it: an OTA payload is marked bad and the previous one reloaded,
        // anything else (the built-in code, the shell) ends the process exactly as the kit does.
        process.removeAllListeners('uncaughtException');
        process.on('uncaughtException', (e) => {
            let handled = false;
            try { if (payloads && payloads.crash(e)) { reload(); handled = true; } } catch (e2) { try { log.error('uncaught handler: ' + ((e2 && e2.stack) || e2)); } catch (e3) { /* ignore */ } }
            if (!handled) { try { log.error('FATAL uncaught: ' + ((e && e.stack) || e)); } catch (e2) { /* ignore */ } process.exit(1); }
        });
        process.on('unhandledRejection', (e) => fault(e));

        load();
        loop = ctx.loop('MAIN', 2, () => guard(() => cur.render()));
        ['BTN_RUN', 'BTN_SOUND', 'BTN_PAGE'].forEach((name) => ctx.ui.onClick(name, () => guard(() => cur.click(name))));
        if (ctx.onTab) ctx.onTab((i) => guard(() => cur.tab(i)));

        home.start();
        if (payloads) payloads.healthSoon();
        await guard(() => cur.render());
        guard(() => cur.start());   // by itself: nobody has to press anything
    },
});
