'use strict';
/**
 * Bass Ambient - the SHELL. It changes rarely: the app itself is bass_app.js and its modules (the payload), which ota.js
 * can replace over the air without a Store reinstall (from the app's next start). The shell:
 *   - picks the payload (the newest good OTA one, else the one in the Store package) and loads its bass_app.js;
 *   - serves 127.0.0.1:PORT for the owner's server over Tailscale: /ba/ota/* here, every other path to the payload's
 *     remote.js (global.__bassAmbientShell.route), so a broken payload can always be replaced;
 *   - keeps an uncaught exception from an OTA payload from ending the process (MainApp wipes an app that exits
 *     unexpectedly): the payload is marked bad and the next start runs the one before it.
 * Bump SHELL only when the shell changes in a way old payloads cannot work with. Node 8 syntax.
 */
const http = require('http');
const { URL } = require('url');
const mgu = require('./kit/mgu');
const { Payloads } = require('./ota');

const SHELL = 1;
const PORT = 8779;
const log = mgu.log;

let payloads = null;
try {
    payloads = new Payloads({ log, shell: SHELL, builtinVersion: mgu.SPEC.version, builtinDir: __dirname, dataDir: mgu.DATA_DIR || process.cwd() });   // the emulator's stub kit has no DATA_DIR: its working folder
    payloads.boot();
} catch (e) { log.error('ota off: ' + ((e && e.stack) || e)); payloads = null; }

let route = null;
global.__bassAmbientShell = {
    shell: SHELL,
    route: (fn) => { route = fn; },
    payload: () => (payloads ? payloads.info() : { kind: 'builtin', id: 'builtin', shell: SHELL, ota: 'off' }),
};

const server = http.createServer((req, res) => {
    try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname.indexOf('/ba/ota/') === 0) {
            if (payloads) return payloads.handle(req, res, u);
            res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end('{"error":"ota off on this start (see the log)"}');
        }
        if (route) return route(req, res);
        res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"error":"the app has not started its remote yet"}');
    } catch (e) { try { res.writeHead(500); res.end(String(e)); } catch (e2) { /* ignore */ } }
});
server.on('error', (e) => log.warn('shell: port ' + PORT + ': ' + e.message));
server.listen(PORT, '127.0.0.1', () => log.info('shell ' + SHELL + ': 127.0.0.1:' + PORT));

// the kit's handler logs and exits; an OTA payload's exception must not end the process
const kitHandlers = process.listeners('uncaughtException');
process.removeAllListeners('uncaughtException');
process.on('uncaughtException', (e) => {
    try { if (payloads && payloads.crash(e)) { log.error('ota: the process stays up; the next start runs the payload before it'); return; } } catch (e2) { /* fall through */ }
    kitHandlers.forEach((h) => h(e));
});
process.on('exit', (code) => { if (code === 0 && payloads) payloads.cleanExit(); });
// the kit catches a failed start itself (log.error 'background start: ...' / 'app start'): the process stays up, so an OTA
// payload that fails there is marked bad here, and the next start runs the one before it
const kitError = log.error;
log.error = function (msg) {
    try {
        const a = payloads && payloads.active;
        if (a && a.kind === 'ota' && typeof msg === 'string' && /^(background start|app start)/.test(msg) && payloads.state.bad.indexOf(a.id) < 0) {
            payloads._markBad(a.id);
            kitError.call(log, 'ota: payload ' + a.id + ' failed to start: marked bad, the next start runs ' + (payloads.state.current || 'the built-in one'));
        }
    } catch (e) { /* never break logging */ }
    return kitError.apply(log, arguments);
};

if (payloads) {
    const c = payloads.load();
    log.info('payload: ' + c.kind + (c.kind === 'ota' ? ' ' + c.id + ' (' + (payloads.info().content || '') + ')' : ''));
    payloads.healthSoon();
} else {
    require('./bass_app');
}
