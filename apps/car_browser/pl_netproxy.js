'use strict';
/**
 * pl_netproxy.js - the web engine's way out. The head unit's system name lookup fails for apps (measured), so Chrome
 * is started with --proxy-server pointing here: it hands every host name to this proxy, which looks it up with
 * 1.1.1.1 / 8.8.8.8 itself and connects. HTTPS goes through CONNECT untouched (end to end encrypted).
 */
const http = require('http');
const net = require('net');
const dns = require('dns');
const url = require('url');

function makeResolver() { const r = new dns.Resolver(); r.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']); return r; }
const cache = new Map();
function lookup(R, host, cb) {
    if (net.isIP(host)) return cb(null, host);
    const c = cache.get(host);
    if (c && c.until > Date.now()) return cb(null, c.ip);
    R.resolve4(host, (err, a) => {
        if (err || !a || !a.length) return cb(err || new Error('no address for ' + host));
        cache.set(host, { ip: a[0], until: Date.now() + 300000 });
        if (cache.size > 2000) cache.clear();
        cb(null, a[0]);
    });
}

function start(port, log) {
    const R = makeResolver();
    const stats = { connects: 0, requests: 0, errors: 0 };
    const srv = http.createServer((req, res) => {   // plain http: absolute URL in the request line
        stats.requests++;
        const u = url.parse(req.url);
        if (!u.hostname) { res.writeHead(400); return res.end(); }
        lookup(R, u.hostname, (err, ip) => {
            if (err) { stats.errors++; res.writeHead(502); return res.end('lookup failed: ' + err.message); }
            const headers = Object.assign({}, req.headers); delete headers['proxy-connection'];
            const up = http.request({ host: ip, port: u.port || 80, method: req.method, path: u.path, headers, setHost: false }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
            up.on('error', (e) => { stats.errors++; try { res.writeHead(502); res.end(e.message); } catch (e2) { /* sent */ } });
            req.pipe(up);
        });
    });
    srv.on('connect', (req, sock, head) => {   // https and websockets: a tunnel
        stats.connects++;
        const i = req.url.lastIndexOf(':');
        const host = req.url.slice(0, i).replace(/^\[|\]$/g, ''), port = Number(req.url.slice(i + 1)) || 443;
        sock.on('error', () => { /* ignore */ });
        lookup(R, host, (err, ip) => {
            if (err) { stats.errors++; return sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }
            const up = net.connect(port, ip, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head && head.length) up.write(head); up.pipe(sock); sock.pipe(up); });
            up.on('error', () => { stats.errors++; sock.destroy(); });
            sock.on('close', () => up.destroy());
        });
    });
    srv.on('clientError', (e, sock) => { try { sock.destroy(); } catch (e2) { /* ignore */ } });
    srv.on('error', (e) => log.warn('netproxy: ' + e.message));
    srv.listen(port, '127.0.0.1');
    return { stats, close: () => srv.close() };
}

module.exports = { start };
