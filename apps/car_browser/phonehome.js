'use strict';
/**
 * phonehome.js - gets the app's reports to the owner without anyone copying files.
 *
 * Tailscale on the head unit runs in userspace mode: the app cannot connect OUT to the tailnet, but
 * connections IN arrive on 127.0.0.1. So the app serves its report queue on 127.0.0.1:PORT and the owner's
 * server pulls it (deploy/receiver/receiver.py):
 *   GET  /cb/status            { app, version, running, queued, last }
 *   GET  /cb/run               start the self-test again (the server can re-run tests without anyone in the car)
 *   GET  /cb/list              [{ name, size }] waiting
 *   GET  /cb/file?name=x       one report
 *   POST /cb/ack?name=x        the server has it: deleted here (the app's data folder has a small quota)
 * Localhost only. Node 8 syntax.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = 8773;

class PhoneHome {
    constructor(opts) {
        this.dir = path.join(opts.dataDir, 'reports');
        this.log = opts.log;
        this.enabled = opts.enabled || (() => true);
        this.onRun = opts.onRun || (() => {});
        this.status = opts.status || (() => ({}));
        this.ota = opts.ota || null;   // ota.js: /cb/ota/* (updates of the app's code without a Store reinstall)
        this.contact = 0;
        this.sent = 0;
        this.server = null;
        try { fs.mkdirSync(this.dir); } catch (e) { /* exists */ }
    }

    save(name, report) {
        const file = path.join(this.dir, name);
        const tmp = file + '.part';
        fs.writeFileSync(tmp, JSON.stringify(report));
        fs.renameSync(tmp, file);
        this.log.info('report saved: ' + name);
        return file;
    }

    pending() {
        try { return fs.readdirSync(this.dir).filter((f) => /\.json$/.test(f)).sort(); } catch (e) { return []; }
    }

    view() {
        return { pending: this.pending().length, sent: this.sent, reached: !!this.contact && Date.now() - this.contact < 5 * 60000, contact: this.contact ? new Date(this.contact).toISOString() : null };
    }

    start() {
        // half-written files from a run that was cut short
        try { fs.readdirSync(this.dir).filter((f) => /\.part$/.test(f)).forEach((f) => { try { fs.unlinkSync(path.join(this.dir, f)); } catch (e) {} }); } catch (e) {}
        if (this.server || process.env.CB_NO_UPLOAD) return;
        const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) }); res.end(body); };
        this.server = http.createServer((req, res) => {
            try {
                const u = new (require('url').URL)(req.url, 'http://x');
                const name = path.basename(u.searchParams.get('name') || '');
                if (!this.enabled()) return send(res, 403, 'text/plain', 'sending is off');
                const first = !this.contact || Date.now() - this.contact >= 5 * 60000;
                this.contact = Date.now();
                if (first) this.log.info('server reached');
                if (this.ota && u.pathname.indexOf('/cb/ota/') === 0) return this.ota.handle(req, res, u);
                if (u.pathname === '/cb/status') return send(res, 200, 'application/json', JSON.stringify(Object.assign({ queued: this.pending().length }, this.status())));
                if (u.pathname === '/cb/run') { this.onRun(); return send(res, 200, 'application/json', '{"ok":true}'); }
                if (u.pathname === '/cb/list') {
                    return send(res, 200, 'application/json', JSON.stringify(this.pending().map((f) => {
                        let size = 0; try { size = fs.statSync(path.join(this.dir, f)).size; } catch (e) {}
                        return { name: f, size: size };
                    })));
                }
                const file = path.join(this.dir, name);
                if (!/\.json$/.test(name) || !fs.existsSync(file)) return send(res, 404, 'text/plain', 'no such report');
                if (u.pathname === '/cb/file' && req.method === 'GET') {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': fs.statSync(file).size });
                    return fs.createReadStream(file).pipe(res);
                }
                if (u.pathname === '/cb/ack' && req.method === 'POST') {
                    try { fs.unlinkSync(file); this.sent++; } catch (e) {}
                    return send(res, 200, 'application/json', '{"ok":true}');
                }
                return send(res, 404, 'text/plain', 'not found');
            } catch (e) { return send(res, 500, 'text/plain', String(e)); }
        });
        this.server.on('error', (e) => { this.log.warn('pull endpoint: ' + e.message); this.server = null; });
        this.server.listen(PORT, '127.0.0.1', () => this.log.info('pull endpoint on 127.0.0.1:' + PORT));
    }
}

module.exports = { PhoneHome, PORT };
