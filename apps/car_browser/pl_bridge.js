'use strict';
/**
 * pl_bridge.js - asks the owner's server for things (YouTube search, a web page, a video). The head unit cannot dial
 * the server (Tailscale runs in userspace there), so requests wait here and the server collects them over Tailscale
 * on the payload's port 8774 (deploy/car-browser-receiver/proxy.py):
 *   GET  /req?wait=25    pending requests (held up to `wait` s when there are none): [{ id, kind, ... }]
 *   POST /resp?id=N      the answer for request N (JSON)
 */
class Bridge {
    constructor(log) { this.log = log; this.q = []; this.waiting = new Map(); this.polls = []; this.seen = 0; this.n = 0; }
    connected() { return Date.now() - this.seen < 40000; }
    ask(kind, params, timeoutMs) {
        const id = ++this.n;
        const req = Object.assign({}, params || {}, { id, kind });   // the request number wins: a parameter named id must not replace it
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => { this.waiting.delete(id); this.q = this.q.filter((r) => r.id !== id); reject(new Error(this.connected() ? 'the server did not answer in time' : 'the server is not connected')); }, timeoutMs || 30000);
            this.waiting.set(id, (v) => { clearTimeout(t); resolve(v); });
            this.q.push(req);
            this._flush();
        });
    }
    /** a server poll is waiting: hand it everything queued (otherwise the next poll takes it) */
    _flush() {
        if (!this.q.length || !this.polls.length) return;
        const take = this.polls.shift();
        take(this.q.splice(0));
    }
    handle(req, res, u) {
        const send = (code, o) => { const b = JSON.stringify(o); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(b); };
        this.seen = Date.now();
        if (u.pathname === '/req') {
            if (this.q.length) { const out = this.q.splice(0); return send(200, out); }
            const wait = Math.min(30, Number(u.query.wait) || 0) * 1000;
            if (!wait) return send(200, []);
            let done = false;
            const fin = (out) => { if (done) return; done = true; this.polls = this.polls.filter((p) => p !== take); send(200, out); };
            const take = (out) => fin(out);
            this.polls.push(take);
            setTimeout(() => fin([]), wait);
            req.on('close', () => { done = true; this.polls = this.polls.filter((p) => p !== take); });
            return;
        }
        if (u.pathname === '/resp' && req.method === 'POST') {
            let b = '';
            req.on('data', (d) => { if (b.length < 4e6) b += d; });
            req.on('end', () => {
                const fn = this.waiting.get(Number(u.query.id));
                this.waiting.delete(Number(u.query.id));
                let v; try { v = JSON.parse(b); } catch (e) { v = { error: 'bad answer' }; }
                if (fn) fn(v);
                send(200, { ok: !!fn });
            });
            return;
        }
        send(404, { error: 'not found' });
    }
}

module.exports = { Bridge };
