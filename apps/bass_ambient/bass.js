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
const SILENT_DB = -70;                // full band below this: nothing is playing (or the route carries nothing)
const RETRY_MS = 5000;                // the socket gone: tried again this often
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
            this._lvl = v; if (+p[2]) this._beatAt = this.now(); this._bass = +p[3]; this._full = +p[4]; this._at = this.now();
            if (this.state === 'refused' || this.state === 'no-music' || this.state === 'unshared') return;
            if (this._ours) this._set(this._full < SILENT_DB ? 'silent' : 'live', '');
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
