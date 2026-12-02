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
const CC = 'org.genivi.am.commandinterface.CommandControl';
function rows(r, key, idKey) {
    const l = r && r[key];
    return Array.isArray(l) ? l.map((x) => [x[idKey], x.name, x.availability && x.availability.availability ? String(x.availability.availability).replace('A_', '') : undefined, x.sourceClassID !== undefined ? x.sourceClassID : x.sinkClassID]) : null;
}
async function manager(ctx, log) {
    const out = { methods: {} };
    let p;
    try { p = await ctx.signals.proxy(CC, '1'); } catch (e) { out.error = 'proxy: ' + e; return out; }
    const raw = {};
    for (const m of ['getListMainSources', 'getListMainSinks', 'getListMainConnections', 'getVolume']) {
        try { raw[m] = await ctx.signals.call(p, m, {}, 6000); out.methods[m] = 'ok'; } catch (e) { out.methods[m] = 'ERR ' + String((e && e.message) || e); }
    }
    out.sources = rows(raw.getListMainSources, 'listMainSources', 'sourceID');
    out.sinks = rows(raw.getListMainSinks, 'listMainSinks', 'sinkID');
    out.connections = raw.getListMainConnections ? short(raw.getListMainConnections) : null;
    out.volume = raw.getVolume ? short(raw.getVolume) : null;
    if (!out.sources && raw.getListMainSources) out.sourcesRaw = short(raw.getListMainSources);
    if (!out.sinks && raw.getListMainSinks) out.sinksRaw = short(raw.getListMainSinks);
    out.has287 = !!(out.sources && out.sources.some((r) => r[0] === 287));
    out.has1046 = !!(out.sources && out.sources.some((r) => r[0] === 1046));
    out.has1024 = !!(out.sinks && out.sinks.some((r) => r[0] === 1024));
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

/** one playFile with a timeline of the player's state changes, so "OK" can be told from "played" */
async function playOnce(ctx, log, p, f, data, tl, say) {
    const a = { path: f };
    try { fs.writeFileSync(f, data); fs.chmodSync(f, 0o644); a.written = true; } catch (e) { a.written = e.code || String(e); return a; }
    const t0 = Date.now();
    tl.length = 0;
    try {
        if (say) say('Playing ' + f);
        const r = await ctx.signals.call(p, 'playFile', { path: f, languageCode: 0 }, 8000);
        a.reply = short(r);
    } catch (e) { a.error = String((e && e.message) || e); }
    await wait(3500);
    a.timeline = tl.map((x) => [x[0] - t0, x[1]]);
    a.played = tl.some((x) => /STATE_PLAY/.test(x[1]));   // not /PLAY/: that matches PLAYER_STATE_STOP
    try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
    return a;
}

async function tone(ctx, log, say) {
    const res = { when: new Date().toISOString(), attempts: [] };
    let p, cc = null;
    try { p = await ctx.signals.proxy(MP, 'OapGenericMedia'); } catch (e) { res.error = 'proxy: ' + e; return res; }
    const tl = [];
    try { await ctx.signals.on(p, 'playerState', (v) => { tl.push([Date.now(), short(v)]); }, log); } catch (e) { /* optional */ }
    const data = wav(2000);
    // A: BMW's own player, source as it is
    for (const f of ['/tmp/car-browser-tone.wav', '/dev/shm/car-browser-tone.wav', path.join(ctx.dataDir, 'tone.wav')]) {
        const a = await playOnce(ctx, log, p, f, data, tl, say);
        a.step = 'A: playFile, source as it is';
        res.attempts.push(a);
        if (a.played) break;
    }
    // B: nothing played -> connect source 1046 (OAPGenericMedia) to sink 1024 (MediaSink_Front) ourselves, play, undo our connection
    if (!res.attempts.some((a) => a.played)) {
        const b = { step: 'B: connect 1046 -> 1024, then playFile' };
        res.attempts.push(b);
        let conn = null, prev = [];
        const on1024 = (l) => ((l && l.listConnections) || []).filter((c) => c.sinkID === 1024).map((c) => c.sourceID);
        try {
            cc = await ctx.signals.proxy(CC, '1');
            const before = await ctx.signals.call(cc, 'getListMainConnections', {}, 6000);
            b.before = short(before);
            prev = on1024(before).filter((x) => x !== 1046);   // e.g. CarPlay media (266): put back afterwards
            const r = await ctx.signals.call(cc, 'connect', { sourceID: 1046, sinkID: 1024 }, 8000);
            b.connect = short(r);
            conn = r && r.mainConnectionID;
            await wait(1000);
            const a = await playOnce(ctx, log, p, '/tmp/car-browser-tone.wav', data, tl, say);
            b.play = a;
            b.played = a.played;
        } catch (e) { b.error = String((e && e.message) || e); }
        try {
            if (cc && conn) b.disconnect = short(await ctx.signals.call(cc, 'disconnect', { mainConnectionID: conn }, 8000));   // only our own connection
            if (cc) {
                await wait(500);
                const after = await ctx.signals.call(cc, 'getListMainConnections', {}, 6000);
                const now = on1024(after);
                b.restored = [];
                for (const src of prev) if (now.indexOf(src) < 0) b.restored.push([src, short(await ctx.signals.call(cc, 'connect', { sourceID: src, sinkID: 1024 }, 8000))]);
                b.after = short(b.restored.length ? await ctx.signals.call(cc, 'getListMainConnections', {}, 6000) : after);
            }
        } catch (e) { b.disconnectError = String((e && e.message) || e); }
        try { cc && cc.shutdown && cc.shutdown(); } catch (e) { /* ignore */ }
    }
    try { p.shutdown && p.shutdown(); } catch (e) { /* ignore */ }
    return res;
}

/**
 * Play a sound file through the route that works on this car (operator heard only this one): connect OAPGenericMedia
 * (1046) to the front sink (1024), playFile, and when stop() is called: disconnect our connection and put back what was
 * on the front sink before (e.g. CarPlay 266). Returns { ok, info, stop() }.
 */
async function playRouted(ctx, log, file, onPlay) {
    const info = { file };
    const on1024 = (l) => ((l && l.listConnections) || []).filter((c) => c.sinkID === 1024).map((c) => c.sourceID);
    let cc = null, p = null, conn = null, prev = [];
    const tl = [];
    try {
        cc = await ctx.signals.proxy(CC, '1');
        p = await ctx.signals.proxy(MP, 'OapGenericMedia');
        let fired = false;
        try { await ctx.signals.on(p, 'playerState', (v) => { tl.push([Date.now(), short(v)]); if (!fired && onPlay && /STATE_PLAY/.test(short(v)) && info.t0) { fired = true; try { onPlay(); } catch (e) { /* ignore */ } } }, log); } catch (e) { /* optional */ }
        prev = on1024(await ctx.signals.call(cc, 'getListMainConnections', {}, 6000)).filter((x) => x !== 1046);
        const r = await ctx.signals.call(cc, 'connect', { sourceID: 1046, sinkID: 1024 }, 8000);
        conn = r && r.mainConnectionID; info.connect = short(r);
        info.t0 = Date.now();
        info.reply = short(await ctx.signals.call(p, 'playFile', { path: file, languageCode: 0 }, 8000));
        info.replyMs = Date.now() - info.t0;
    } catch (e) { info.error = String((e && e.message) || e); }
    const stop = async () => {
        info.timeline = tl.map((x) => [x[0] - (info.t0 || 0), x[1]]);
        try {
            if (cc && conn) info.disconnect = short(await ctx.signals.call(cc, 'disconnect', { mainConnectionID: conn }, 8000));
            if (cc) {
                await wait(500);
                const now = on1024(await ctx.signals.call(cc, 'getListMainConnections', {}, 6000));
                info.restored = [];
                for (const src of prev) if (now.indexOf(src) < 0) info.restored.push([src, short(await ctx.signals.call(cc, 'connect', { sourceID: src, sinkID: 1024 }, 8000))]);
            }
        } catch (e) { info.stopError = String((e && e.message) || e); }
        try { p && p.shutdown && p.shutdown(); cc && cc.shutdown && cc.shutdown(); } catch (e) { /* ignore */ }
        return info;
    };
    return { ok: !info.error, info, stop };
}

module.exports = { probe, tone, manager, playRouted, TARGETS };
