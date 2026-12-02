'use strict';
/**
 * audioroute.js - is there a way for this app to make sound through the car's own audio system?
 *
 * The head unit's SOME/IP catalog has slots reserved for online apps (MediaPlayer instance "OapGenericMedia",
 * AmSourceControl "OAPGenericMedia"). probe() only READS those interfaces (state, source lists, capabilities).
 * tone() is the one thing that makes sound: BMW's own media player is asked to play a 1 s quiet 440 Hz WAV
 * (MediaPlayer.playFile). Only on the "Sound test" button, only while parked. Every answer is recorded.
 * Node 8 syntax.
 */
const fs = require('fs');
const path = require('path');

const MP = 'de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer';
const TARGETS = [
    { iface: MP, inst: 'OapGenericMedia', fields: ['playerState', 'playerCapabilities', 'deviceInfo', 'thirdPartyMode', 'currentItemPath'] },
    { iface: 'de.bmw.infotainment.entertainment.mediasource.MediaSource', inst: '1', fields: ['activeSourceId', 'sources'] },
    { iface: 'de.bmw.infotainment.am.amsourceinterface.AmSourceControl', inst: 'OAPGenericMedia', fields: ['SourceAvailabilities'] },
    { iface: 'de.bmw.infotainment.entertainment.dynamicmediaplayer.DynamicMediaPlayer', inst: 'DynamicMediaPlayerMedia', fields: ['currentAudioFocus', 'playerState', 'playerCapabilities'] },
    { iface: 'org.genivi.am.commandinterface.CommandControl', inst: '1', fields: ['listOfMainConnections'] },
    { iface: 'de.bmw.infotainment.am.AudioSystemInformation', inst: '1', fields: ['muteTelState'] },
];
const short = (v) => { let s; try { s = JSON.stringify(v, (k, x) => (Buffer.isBuffer(x) ? 'buf:' + x.toString('hex').slice(0, 80) : x)); } catch (e) { s = String(v); } return s && s.length > 1500 ? s.slice(0, 1500) + '...' : s; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** read-only: subscribe, wait for the first values, report */
async function probe(ctx, log, waitMs) {
    const out = {};
    const subs = [];
    for (const t of TARGETS) {
        const r = out[t.iface.split('.').pop() + '@' + t.inst] = { values: {}, available: false };
        const handlers = {};
        t.fields.forEach((f) => { handlers[f] = (v) => { r.values[f] = short(v); }; });
        try {
            const s = await ctx.signals.watch(t.iface, t.inst, handlers, log);
            subs.push({ s: s, r: r });
            if (s.error) r.error = s.error;
        } catch (e) { r.error = String(e); }
    }
    await wait(waitMs || 5000);
    subs.forEach((x) => { x.r.available = !!x.s.available; try { x.s.shutdown(); } catch (e) { /* ignore */ } });
    return out;
}

/** read-only: the audio manager's own lists. Known community route: source 287 (CarLifeMedia) -> sink 1024 (MediaSink_Front) */
async function manager(ctx, log) {
    const out = { methods: {} };
    let p;
    try { p = await ctx.signals.proxy('org.genivi.am.commandinterface.CommandControl', '1'); } catch (e) { out.error = 'proxy: ' + e; return out; }
    for (const m of ['getListMainSources', 'getListMainSinks', 'getListMainConnections', 'getVolume']) {
        try { out.methods[m] = short(await ctx.signals.call(p, m, {}, 6000)); } catch (e) { out.methods[m] = 'ERR ' + String((e && e.message) || e); }
    }
    const src = out.methods.getListMainSources || '', snk = out.methods.getListMainSinks || '';
    out.has287 = /\b287\b/.test(src); out.has1024 = /\b1024\b/.test(snk);
    try { p.shutdown && p.shutdown(); } catch (e) { /* ignore */ }
    return out;
}

/** a 16-bit mono 44.1 kHz WAV: ms of 440 Hz at about -14 dBFS with a short fade */
function wav(ms) {
    const rate = 44100, n = Math.round(rate * ms / 1000), b = Buffer.alloc(44 + n * 2);
    b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) {
        const fade = Math.min(1, i / 2000, (n - i) / 2000);
        b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 6500 * fade), 44 + i * 2);
    }
    return b;
}

/** candidate places the media player (another user) might be able to read */
function places(ctx) {
    return [path.join(ctx.dataDir, 'tone.wav'), '/dev/shm/car-browser-tone.wav', '/tmp/car-browser-tone.wav', '/var/opt/hdshare/car-browser-tone.wav'];
}

async function tone(ctx, log, say) {
    const res = { when: new Date().toISOString(), attempts: [] };
    let p;
    try { p = await ctx.signals.proxy(MP, 'OapGenericMedia'); } catch (e) { res.error = 'proxy: ' + e; return res; }
    let state = null;
    try { await ctx.signals.on(p, 'playerState', (v) => { state = short(v); }, log); } catch (e) { /* field subscribe is optional */ }
    const data = wav(1000);
    for (const f of places(ctx)) {
        const a = { path: f };
        res.attempts.push(a);
        try { fs.writeFileSync(f, data); fs.chmodSync(f, 0o644); a.written = true; } catch (e) { a.written = e.code || String(e); continue; }
        try {
            // path is UTF-16 on the wire (the kit's call() encodes the string); languageCode 0
            if (say) say('Playing ' + f);
            const r = await ctx.signals.call(p, 'playFile', { path: f, languageCode: 0 }, 8000);
            a.reply = short(r);
        } catch (e) { a.error = String((e && e.message) || e); }
        await wait(1500);
        a.playerState = state;
        try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
    }
    try { p.shutdown && p.shutdown(); } catch (e) { /* ignore */ }
    return res;
}

module.exports = { probe, tone, manager, TARGETS };
