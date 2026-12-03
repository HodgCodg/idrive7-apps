'use strict';
// node -r ipc-shim.js: the parent's IPC channel (emu.js's fork) arrives as JSON lines on a Unix socket from app-exec.js
const net = require('net');
const sock = net.connect(process.env.CARENV_IPC);
let buf = '';
sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l) process.emit('message', JSON.parse(l)); }
});
sock.on('close', () => process.exit(0));
Object.defineProperty(process, 'connected', { get: () => !sock.destroyed, configurable: true });
process.send = (m) => { sock.write(JSON.stringify(m) + '\n'); return true; };

// kit/tools/hu-stub.js (the stand-in head unit, not the app) uses mkdirSync's `recursive`, which Node 8 lacks
const fs = require('fs'), path = require('path');
const mkdir = fs.mkdirSync;
fs.mkdirSync = function (p, o) {
    if (o && typeof o === 'object' && o.recursive) {
        if (fs.existsSync(p)) return;
        fs.mkdirSync(path.dirname(p), o);
        return mkdir.call(fs, p, o.mode);
    }
    return mkdir.apply(fs, arguments);
};

// the app listens on 127.0.0.1 (on the car Tailscale delivers there): ports 9773/9774 of the container lead to 8773/8774
[[9773, 8773], [9774, 8774]].forEach(([from, to]) => {
    net.createServer((c) => {
        const t = net.connect(to, '127.0.0.1');
        c.pipe(t).pipe(c);
        c.on('error', () => t.destroy()); t.on('error', () => c.destroy());
    }).on('error', () => { /* ignore */ }).listen(from, '0.0.0.0');
});
