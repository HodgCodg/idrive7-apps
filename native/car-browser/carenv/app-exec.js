#!/usr/bin/env node
'use strict';
/**
 * app-exec.js - runs an app process of the kit emulator (emu.js) inside the car container instead of on this PC:
 * Node 8.16.2 on glibc 2.27, the app pool's memory room, /tmp in RAM, 4 CPUs, no working system DNS (as on the car),
 * an LTE-like link, and with CARENV_CPU=goldmont the car's CPU family (QEMU's Denverton = Goldmont, no AVX) for Node
 * and every program the app starts. emu.js forks this in node's place (MGU_EMU_APP_EXEC); the fork's IPC channel is
 * carried over a Unix socket (ipc-shim.js). Build the image once: docker build -t carenv native/car-browser/carenv
 *
 *   MGU_EMU_APP_EXEC=native/car-browser/carenv/app-exec.js node kit/tools/emu.js car_browser
 *
 * CARENV_MEM (600m), CARENV_SWAP (total, 800m), CARENV_NETEM ("delay 40ms 10ms rate 25mbit", "" = none),
 * CARENV_NODE (Node 8's folder), CARENV_CPU (goldmont = emulated CPU; default native speed, for memory figures).
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..', '..');
const NB = path.join(ROOT, 'native', 'car-browser');
const [stub, stage, data] = process.argv.slice(2);
const NODE = process.env.CARENV_NODE || '/tmp/node8/node-v8.16.2-linux-x64';
const NAME = 'carenv-app';
const QEMU = '/usr/bin/qemu-x86_64';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carenv-'));
fs.chmodSync(tmp, 0o777);
const ipcPath = path.join(tmp, 'ipc.sock');
let conn = null;
const pending = [];
const srv = net.createServer((c) => {
    conn = c;
    pending.splice(0).forEach((m) => c.write(m));
    let buf = '';
    c.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l && process.connected) process.send(JSON.parse(l)); }
    });
}).listen(ipcPath);
process.on('message', (m) => { const l = JSON.stringify(m) + '\n'; if (conn) conn.write(l); else pending.push(l); });

const sock = process.env.MGU_RENDERD_SOCKET || '';   // the renderer's socket file itself (its folder is often /tmp)
const goldmont = process.env.CARENV_CPU === 'goldmont';
const wrap = goldmont ? ['/carenv/qemu', '-cpu', 'Denverton-v2'] : [];
const js = path.join(path.resolve(stage), 'source', 'javascript');
const vols = [
    [ROOT, ROOT, 'ro'], [path.resolve(data), path.resolve(data), 'rw'], [tmp, tmp, 'rw'], [NODE, '/node', 'ro'],
    [HERE, '/carenv/files', 'ro'],
    // the payload's helper programs (an OTA brings them on the car) and the web engine (installed in its data folder)
    [path.join(NB, 'out', 'bin'), path.join(js, 'bin'), 'ro'],
    [path.join(NB, 'out', 'engine'), path.join(path.resolve(data), 'engine'), 'ro'],
];
if (goldmont) vols.push([QEMU, '/carenv/qemu', 'ro']);
if (sock) vols.push([sock, sock, 'rw']);
fs.mkdirSync(path.join(path.resolve(data), 'engine'), { recursive: true });
fs.mkdirSync(path.join(js, 'bin'), { recursive: true });   // mount points inside read-only mounts must exist
const env = { MGU_RENDERD_SOCKET: process.env.MGU_RENDERD_SOCKET || '', MGU_EMU_CLOSED: process.env.MGU_EMU_CLOSED || '', CARENV_IPC: ipcPath,
    NETEM: process.env.CARENV_NETEM !== undefined ? process.env.CARENV_NETEM : 'delay 40ms 10ms rate 25mbit',
    RUN_AS: process.getuid() + ':' + process.getgid(), CB_EXEC_WRAP: wrap.join(' ') };
const args = ['run', '--rm', '-i', '--name', NAME, '--cpuset-cpus=0-3', '--memory=' + (process.env.CARENV_MEM || '600m'),
    '--memory-swap=' + (process.env.CARENV_SWAP || '800m'), '--tmpfs', '/tmp:rw,mode=1777,size=512m', '--dns', '127.0.0.9',
    '--cap-add', 'NET_ADMIN', '-p', '127.0.0.1:8773:9773', '-p', '127.0.0.1:8774:9774', '-w', path.resolve(data)];
vols.forEach((v) => args.push('-v', v[0] + ':' + v[1] + ':' + v[2]));
Object.keys(env).forEach((k) => args.push('-e', k + '=' + env[k]));
args.push('carenv', ...wrap, '/node/bin/node', '-r', '/carenv/files/ipc-shim.js', stub, stage, data);

cp.spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
const ch = cp.spawn('docker', args, { stdio: ['ignore', 'inherit', 'inherit'] });
const end = () => { cp.spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' }); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ } };
ch.on('exit', (code, sig) => { srv.close(); end(); process.exit(code === null ? 1 : code); });
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => { end(); process.exit(0); }));
process.on('disconnect', () => { end(); process.exit(0); });
