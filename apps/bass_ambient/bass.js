'use strict';
/**
 * bass.js - how loud the bass of what is playing is, for the Bass animation (scenes.js 'bass'). Node 8 syntax.
 *
 * The app cannot hear the car's audio itself (/dev/snd and /run/smartx are closed to app uids). Two parts do it:
 *
 *  1. The route. The audio manager (GENIVI CommandControl, instance 1) has a sink 256 "FingerPrintSink": BMW's song
 *     recognition, a 48 kHz stereo capture port in the SmartXbar (smartx_FingerPrintSink_CF_48_STEREO_c). While the
 *     Bass animation runs, the media source that is on the speakers (sink 1 MainSink or 1024 MediaSink_Front) is
 *     also connected to 256. After the connect the speakers' connection is checked: if the audio manager moved the
 *     source off the speakers instead of adding a second route, ours is taken away at once and the speakers' route
 *     put back, and the link says 'refused' (never music lost for a light effect). Only our own connection is ever
 *     disconnected, when the animation stops or the source changes.
 *
 *  2. The tap. The Store tool bass-tap (native/bass-tap) reads that capture port as a non-root user in mgu_alsa, low
 *     passes it (~150 Hz), and sends a line every 20 ms on /run/bass-tap/level.sock:
 *        L <level 0..1> <beat 0|1> <bass dBFS> <full dBFS>
 *        E <what failed>
 *     It only holds the port while someone is connected to the socket.
 *
 *   const b = new Bass({ signals, log }); b.start();  b.level() -> 0..1 (decays to 0 when the tap goes quiet)
 *   b.state -> 'off' | 'no-tool' | 'routing' | 'refused' | 'no-music' | 'silent' | 'live' | 'error'
 *   b.stop()
 */
const net = require('net');
const EventEmitter = require('events');

const CC = 'org.genivi.am.commandinterface.CommandControl';
const SOCK = '/run/bass-tap/level.sock';
const TAP_SINK = 256;                 // FingerPrintSink
const SPEAKERS = [1, 1024];           // MainSink, MediaSink_Front
const MEDIA_CLASS = 1;                // sourceClassID of entertainment sources (radio, CarPlay media, BT, USB ...)
const ROUTE_EVERY_MS = 3000;          // what is playing, asked again this often while running
const STALE_MS = 400;                 // no level line for this long: the level falls to 0
// the audio manager's media source -> part of its router buffer's name (/dev/shm/smartx_<port>_ringbuffer, car 2026-12)
const BUFFER_OF = { CarPlayMedia: 'CarPlayMain_CF_48', AndroidAutoMedia: 'AndroidAutoMedia_CF_48', CarLifeMedia: 'CarLifeMedia_CF_48', SDARS_IP: 'SDARS_IP_CF_48' };
// router buffers whose header bass-tap's search does not find on this firmware: sent to it on each connection
// ('LAYOUT <buffer> <header offset> <data offset> <period> <periods> <channels> <format 1 f32|2 s16|3 s32>'),
// so a firmware difference is fixed over the air, without a new tool
// read off the car 2026-12-18 (DUMP): Intel's layout, but channels-max is 0, which bass-tap 0.2.1's search rejects
const LAYOUTS = [
    'smartx_CarPlayMain_CF_48_STEREO_p 13032 240 1024 3 2 2',
    'smartx_CarLifeMedia_CF_48_STEREO_p 13032 240 1024 3 2 2',
    'smartx_AndroidAutoMedia_CF_48_STEREO_p 13048 240 1024 3 2 2',
    'smartx_SDARS_IP_CF_48_STEREO_p 13016 240 1024 3 2 2',
];
const SILENT_HOLD_MS = 1500;          // that long below SILENT_DB before it says 'silent'
const SILENT_DB = -70;                // full band below this: nothing is playing (or the route carries nothing)
const RETRY_MS = 5000;                // the socket gone: tried again this often
const ONSET_MS = 100;                 // a level jump counts as a kick: up by ONSET_RISE within this long
const ONSET_RISE = 0.3;
const ONSET_MIN = 0.55;               // ... to at least this level
const ONSET_GAP_MS = 180;             // and this long after the last kick (no double kicks on one hit)
const BEAT_HOLD_MS = 250;             // a kick counts this long: a light write (~200 ms) must be able to see it

const connsOf = (r) => ((r && r.listConnections) || []);

class Bass extends EventEmitter {
    constructor(o) {
        super();
        this.signals = o.signals; this.log = o.log || { info() {}, warn() {} };
        this.now = o.now || Date.now;
        this.sock = o.sock || SOCK;
        this.state = 'off'; this.why = '';
        this._lvl = 0; this._beatAt = -1e9; this._at = 0; this._full = -120; this._bass = -120;
        this._ours = null;            // { conn, source }: our connection to the tap sink
        this._run = false;
    }

    /** 0..1, how hard the bass hits now; 0 once the tap has said nothing for STALE_MS */
    level() { return this.now() - this._at > STALE_MS ? 0 : this._lvl; }
    /** 1 for BEAT_HOLD_MS after a line that saw a kick */
    beat() { return this.now() - this._beatAt < BEAT_HOLD_MS && this.now() - this._at <= STALE_MS ? 1 : 0; }

    /**
     * The kicks for lights.js: { seq (one more each kick), at (when the last one came), next (when the next one is
     * due, only while the beat is steady: else null), period }. Steady: at least 4 of the last 8 gaps between
     * kicks, all of those within 15 % of their median, 280-1100 ms (55-215 BPM).
     */
    kick() {
        const now = this.now();
        if (now - this._at > STALE_MS) return { seq: this._seq || 0, at: this._beatAt, next: null, period: 0 };
        const per = this._period || 0;
        let next = null;
        if (per && now - this._beatAt < per * 4) next = this._beatAt + per * Math.max(1, Math.ceil((now - this._beatAt) / per - 0.15));
        return { seq: this._seq || 0, at: this._beatAt, next, period: per };
    }

    /** how far the predictions were off (ms), over the last 16 kicks that had one: { n, mean, abs } */
    sync() {
        const e = this._errs || [];
        if (!e.length) return { n: 0 };
        return { n: e.length, mean: Math.round(e.reduce((a, x) => a + x, 0) / e.length), abs: Math.round(e.reduce((a, x) => a + Math.abs(x), 0) / e.length) };
    }

    _onKick(now) {
        const gap = now - this._beatAt;
        // the prediction that was out for this kick: how far off it was
        if (this._period && this._beatAt > 0) {
            const pred = this._beatAt + this._period * Math.max(1, Math.round(gap / this._period));
            if (Math.abs(now - pred) < this._period / 2) { (this._errs = this._errs || []).push(now - pred); if (this._errs.length > 16) this._errs.shift(); }
        }
        this._seq = (this._seq || 0) + 1;
        const gaps = this._gaps = this._gaps || [];
        if (gap >= 280 && gap <= 1100) gaps.push(gap);
        else if (gap > 1100) gaps.length = 0;
        // (a kick halfway between two: an off-beat; it counts as a kick, not as a gap)
        if (gaps.length > 8) gaps.shift();
        this._period = 0;
        if (gaps.length >= 4) {
            const s = gaps.slice().sort((a, b) => a - b), med = s[s.length >> 1];
            if (gaps.every((g) => Math.abs(g - med) <= med * 0.15)) this._period = gaps.reduce((a, g) => a + g, 0) / gaps.length;
        }
    }
    get db() { return { bass: this._bass, full: this._full }; }

    start() {
        if (this._run) return this;
        this._run = true;
        this._set('routing', '');
        this._connect();
        this._route().catch((e) => this.log.warn('bass: route: ' + e));
        this._timer = setInterval(() => this._route().catch((e) => this.log.warn('bass: route: ' + e)), ROUTE_EVERY_MS);
        return this;
    }

    async stop() {
        if (!this._run) { this._set('off', ''); return; }   // a state left by a route that ended after a stop
        this._run = false;
        clearInterval(this._timer); clearTimeout(this._retry);
        if (this._s) { try { this._s.destroy(); } catch (e) { /* ignore */ } this._s = null; }
        await this._unroute().catch((e) => this.log.warn('bass: unroute: ' + e));
        this._lvl = 0; this._set('off', '');
    }

    _set(state, why) {
        if (!this._run && state !== 'off') return;      // stopped: only 'off' (a route still finishing must not set another)
        if (state === this.state && why === this.why) return;
        this.state = state; this.why = why || '';
        this.log.info('bass: ' + state + (why ? ' (' + why + ')' : ''));
        this.emit('change', state);
    }

    // the tap's socket
    _connect() {
        if (!this._run) return;
        let buf = '';
        const s = net.connect(this.sock);
        this._s = s;
        this._tapMode = undefined; this._tapSrc = ''; this._connAt = this.now(); this._prefer = undefined;
        s.on('connect', () => { for (const l of LAYOUTS) s.write('LAYOUT ' + l + '\n'); });
        s.setEncoding('utf8');
        s.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { this._line(buf.slice(0, i)); buf = buf.slice(i + 1); }
            if (buf.length > 4096) buf = '';
        });
        const gone = (e) => {
            if (this._s !== s) return;
            this._s = null; this._lvl = 0;
            if (!this._run) return;
            if (e && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED')) this._set('no-tool', 'install the Bass tap tool from the Store');
            this._retry = setTimeout(() => this._connect(), RETRY_MS);
        };
        s.on('error', gone);
        s.on('close', () => gone(null));
    }

    _line(l) {
        const p = l.split(' ');
        if (p[0] === 'L' && p.length >= 5) {
            const v = +p[1];
            if (!(v >= 0 && v <= 1)) return;
            const now = this.now();
            // a kick: the tap's beat, or the level jumping (the tap's detector compares with a 0.5 s average, so on
            // dense bass it misses hits that clearly show in the level): up ONSET_RISE within ONSET_MS, to at least ONSET_MIN
            const hist = this._hist = (this._hist || []).filter((h) => now - h.t <= ONSET_MS);
            const low = hist.reduce((m, h) => Math.min(m, h.v), v);
            hist.push({ t: now, v });
            const onset = v >= ONSET_MIN && v - low >= ONSET_RISE && now - this._beatAt >= ONSET_GAP_MS;
            this._lvl = v; if (+p[2] || onset) { this._onKick(now); this._beatAt = now; } this._bass = +p[3]; this._full = +p[4]; this._at = now;
            if (this._full >= SILENT_DB) this._loudAt = this.now();
            // silent only after SILENT_HOLD_MS without sound: the gaps between kicks and short breaks are not silence
            const quiet = !(this.now() - (this._loudAt || 0) < SILENT_HOLD_MS);
            if (this._tapMode === 'shm') { this._set(quiet ? 'silent' : 'live', ''); return; }
            if (this.state === 'refused' || this.state === 'no-music' || this.state === 'unshared') return;
            if (this._ours) this._set(quiet ? 'silent' : 'live', '');
        } else if (p[0] === 'M') {
            // bass-tap 0.2: how it hears. shm: straight from the router's buffers (any source, no route needed);
            // pcm: the song-recognition sink (the route below); none: no buffer has sound
            const was = this._tapMode;
            this._tapMode = p[1]; this._tapSrc = p[1] === 'shm' ? p[2] || '' : '';
            const cpu = /cpu=([\d.]+)/.exec(l); this._tapCpu = cpu ? +cpu[1] : null;
            if (was !== p[1]) this._route().catch((e) => this.log.warn('bass: route: ' + e));   // the first word, or a change
            if (p[1] === 'none' && this._run) this._set('no-music', '');
        } else if (p[0] === 'E') {
            this._lvl = 0;
            this._set('error', p.slice(1).join(' ').slice(0, 120));
        }
    }

    async _proxy() {
        if (!this._cc) this._cc = await this.signals.proxy(CC, '1');
        return this._cc;
    }
    async _call(m, args) { return this.signals.call(await this._proxy(), m, args || {}, 6000); }

    /** the media source on the speakers now, or null */
    async _playing() {
        const conns = connsOf(await this._call('getListMainConnections'));
        let classes = this._classes;
        if (!classes) {
            const l = ((await this._call('getListMainSources')) || {}).listMainSources || [];
            classes = this._classes = {};
            this._names = {};
            l.forEach((s) => { classes[s.sourceID] = s.sourceClassID; this._names[s.sourceID] = s.name; });
        }
        const on = conns.filter((c) => SPEAKERS.indexOf(c.sinkID) >= 0 && /CONNECTED/.test(String(c.connectionState)) && !/DIS/.test(String(c.connectionState)));
        const media = on.filter((c) => classes[c.sourceID] === MEDIA_CLASS);
        return { conns, src: media.length ? media[0].sourceID : null, speakers: on };
    }

    async _route() {
        if (!this._run || this._busy) return;
        // bass-tap 0.2 says how it hears within a second of connecting; 0.1 never says (then: the route)
        if (this._tapMode === undefined && this._s && this.now() - this._connAt < 2500) return;
        if (this._tapMode === 'shm' || this._tapMode === 'none') {
            this._refused = null;
            this._busy = true;
            try {
                if (this._ours) await this._unroute();
                // the playing source's own router buffer first (the loudest one could be the mix with the nav's voice)
                const now = await this._playing();
                const name = now.src != null && this._names ? this._names[now.src] : null;
                const want = (name && BUFFER_OF[name]) || '';
                if (want !== this._prefer && this._s) { this._prefer = want; this._s.write(want ? 'PREFER ' + want + '\n' : 'AUTO\n'); this.log.info('bass: tap prefers ' + (want || 'the loudest buffer')); }
            } finally { this._busy = false; }
            return;
        }
        this._busy = true;
        try {
            const now = await this._playing();
            if (!this._run) return;                         // stopped meanwhile: no new route
            if (this._ours && this._ours.source === now.src) return;
            if (this._ours) await this._unroute();
            if (now.src == null) {
                // which connections there are, as the car numbers them: the first test on a car shows where music runs
                const raw = now.conns.map((c) => c.sourceID + '>' + c.sinkID).join(' ') || 'none';
                if (raw !== this._rawSeen) { this._rawSeen = raw; this.log.info('bass: no media source on sinks ' + SPEAKERS.join('/') + '; connections ' + JSON.stringify(now.conns).slice(0, 400)); }
                this._set('no-music', raw);
                return;
            }
            if (this._refused === now.src) return;           // this source was moved off the speakers once: not again
            this._set('routing', 'source ' + now.src + ' to sink ' + TAP_SINK);
            const r = await this._call('connect', { sourceID: now.src, sinkID: TAP_SINK });
            const conn = r && r.mainConnectionID;
            if (!conn) { this._set('error', 'connect refused: ' + JSON.stringify(r).slice(0, 80)); return; }
            if (!this._run) { await this._call('disconnect', { mainConnectionID: conn }); return; }   // stopped while connecting: never left behind
            this._ours = { conn, source: now.src, speakers: now.speakers.filter((c) => c.sourceID === now.src).map((c) => c.sinkID) };
            // the speakers must still have it: else this was a move, not a second route
            await new Promise((res) => setTimeout(res, 600));
            const after = connsOf(await this._call('getListMainConnections'));
            // accepted but never made (seen on the car 2026-12-18: CarPlayMedia to the song-recognition sink, while the
            // satellite radio worked): the tap would only ever hear silence, so say so instead
            if (!after.some((c) => c.mainConnectionID === conn)) {
                this._ours = null;
                await this._call('disconnect', { mainConnectionID: conn }).catch(() => {});
                const name = (this._names && this._names[now.src]) || 'source ' + now.src;
                this.log.warn('bass: ' + name + ' to the tap was accepted but never connected: the car does not share it');
                this._refused = now.src;
                this._set('unshared', name);
                return;
            }
            const kept = this._ours.speakers.every((sk) => after.some((c) => c.sourceID === now.src && c.sinkID === sk && !/DIS/.test(String(c.connectionState))));
            if (!kept) {
                const lost = this._ours.speakers;
                this.log.warn('bass: source ' + now.src + ' left the speakers when routed to the tap: undone');
                await this._unroute();
                for (const sk of lost) {
                    if (!connsOf(await this._call('getListMainConnections')).some((c) => c.sourceID === now.src && c.sinkID === sk)) {
                        await this._call('connect', { sourceID: now.src, sinkID: sk }).catch((e) => this.log.warn('bass: put back: ' + e));
                    }
                }
                this._refused = now.src;
                this._set('refused', 'the car moves the music instead of sharing it');
                return;
            }
            this._set(this._s ? 'silent' : 'no-tool', this._s ? '' : 'install the Bass tap tool from the Store');
        } finally { this._busy = false; }
    }

    /**
     * remote.js /ba/probe: can another source reach the tap? (2026-12-18: a cabin microphone source, so Bass hears
     * CarPlay through the speakers.) Guarded: not while Bass runs, nor while a call / voice source (class 3) is
     * connected; the speakers' media connection checked after 600 ms and the probe undone at once if it moved; ours
     * ALWAYS disconnected at the end. Returns what the tap heard (bass and full-band dB, levels, kicks).
     */
    async probe(src, ms) {
        if (this._run) return { ok: false, why: 'Bass is running: turn it off first' };
        if (this._probing) return { ok: false, why: 'a probe is running' };
        this._probing = true;
        const r = { source: src, ms };
        let conn = 0, sock = null;
        try {
            const sources = ((await this._call('getListMainSources')) || {}).listMainSources || [];
            const cls = {}, names = {};
            sources.forEach((x) => { cls[x.sourceID] = x.sourceClassID; names[x.sourceID] = x.name; });
            r.name = names[src] || null;
            const before = connsOf(await this._call('getListMainConnections'));
            r.before = before.map((c) => c.sourceID + '>' + c.sinkID);
            const busy = before.filter((c) => cls[c.sourceID] === 3 && c.sourceID !== src);
            if (busy.length) return Object.assign(r, { ok: false, why: 'a call or voice source is connected: ' + busy.map((c) => names[c.sourceID] || c.sourceID).join(', ') });
            const speakers = before.filter((c) => SPEAKERS.indexOf(c.sinkID) >= 0 && cls[c.sourceID] === MEDIA_CLASS);
            const res = await this._call('connect', { sourceID: src, sinkID: TAP_SINK });
            r.connect = res;
            conn = res && res.mainConnectionID;
            if (!conn) return Object.assign(r, { ok: false, why: 'connect refused' });
            await new Promise((x) => setTimeout(x, 600));
            const after = connsOf(await this._call('getListMainConnections'));
            r.after = after.map((c) => c.sourceID + '>' + c.sinkID + ' ' + String(c.connectionState).replace('CS_', ''));
            r.made = after.some((c) => c.mainConnectionID === conn);
            r.musicKept = speakers.every((sp) => after.some((c) => c.mainConnectionID === sp.mainConnectionID));
            if (!r.musicKept) { this.log.warn('bass: probe ' + src + ' moved the music: undone'); return Object.assign(r, { ok: false, why: 'the music left the speakers: undone' }); }
            if (!r.made) return Object.assign(r, { ok: false, why: 'accepted but never connected' });
            // listen
            const lines = [];
            await new Promise((done) => {
                let buf = '';
                sock = net.connect(this.sock);
                sock.setEncoding('utf8');
                sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
                sock.on('error', (e) => { r.tapError = String(e.code || e); done(); });
                setTimeout(done, ms);
            });
            const L = lines.map((l) => l.split(' ')).filter((p) => p[0] === 'L');
            const num = (i) => L.map((p) => +p[i]).sort((a, b) => a - b);
            const stat = (v) => (v.length ? { min: v[0], median: v[v.length >> 1], max: v[v.length - 1] } : null);
            const after2 = connsOf(await this._call('getListMainConnections'));
            r.musicKeptAtEnd = speakers.every((sp) => after2.some((c) => c.mainConnectionID === sp.mainConnectionID));
            Object.assign(r, { ok: true, lines: L.length, level: stat(num(1)), beats: L.filter((p) => +p[2]).length, bassDb: stat(num(3)), fullDb: stat(num(4)),
                errors: lines.filter((l) => l[0] === 'E').slice(0, 3) });
            return r;
        } catch (e) {
            return Object.assign(r, { ok: false, why: String(e && e.message || e) });
        } finally {
            if (sock) { try { sock.destroy(); } catch (e) { /* ignore */ } }
            if (conn) { try { r.disconnect = await this._call('disconnect', { mainConnectionID: conn }); } catch (e) { r.disconnect = String(e); } }
            this._probing = false;
            this.log.info('bass: probe ' + src + ': ' + JSON.stringify({ ok: r.ok, why: r.why, made: r.made, fullDb: r.fullDb }).slice(0, 200));
        }
    }

    /** where the tap hears the music: { mode: shm | pcm | none | undefined, src: the router's buffer } */
    tap() { return { mode: this._tapMode, src: this._tapSrc, cpu: this._tapCpu, prefer: this._prefer || '' }; }

    /** remote.js /ba/tap: one command to bass-tap (SCAN, USE <buffer>, AUTO, PCM) on a connection of its own; its lines */
    tapCommand(cmd, ms) {
        return new Promise((resolve) => {
            const lines = []; let buf = '';
            const c = net.connect(this.sock);
            const end = () => { try { c.destroy(); } catch (e) { /* ignore */ } resolve(lines); };
            c.setEncoding('utf8');
            c.on('connect', () => { if (cmd) c.write(cmd + '\n'); });
            c.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l[0] !== 'L' || lines.length < 400) lines.push(l); } });
            c.on('error', (e) => { lines.push('error ' + (e.code || e)); end(); });
            setTimeout(end, ms || 2000);
        });
    }

    /** what the audio manager has now (remote.js /ba/audio) */
    async audio() {
        const conns = connsOf(await this._call('getListMainConnections'));
        const sources = ((await this._call('getListMainSources')) || {}).listMainSources || [];
        const sinks = ((await this._call('getListMainSinks')) || {}).listMainSinks || [];
        return { ours: this._ours, conns, sources: sources.map((x) => ({ id: x.sourceID, name: x.name, cls: x.sourceClassID })), sinks: sinks.map((x) => ({ id: x.sinkID, name: x.name })) };
    }

    async _unroute() {
        const o = this._ours;
        this._ours = null;
        if (o && o.conn) await this._call('disconnect', { mainConnectionID: o.conn });
    }
}

module.exports = { Bass, TAP_SINK, SPEAKERS, SOCK };
