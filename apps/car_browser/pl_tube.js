'use strict';
/**
 * pl_tube.js - plays a YouTube video ON THE HEAD UNIT. The owner's server only fetches YouTube's original files and
 * forwards their bytes over Tailscale to this payload's port 8774; nothing is rendered or re-encoded there. Here:
 * bin/cbplayer (Rust) decodes the video into the renderer's frame file, BMW's player plays the original audio file
 * (route OAPGenericMedia 1046 -> front sink 1024), and the picture starts when BMW's player reports PLAY.
 *
 * A play or a scrub is a session (sid) that starts at media time `start`:
 *   PUT  /tube/audio?sid&vid&title&start&dur   the audio from `start` (the server cuts the original track, no re-encode)
 *   PUT  /tube/chunk?sid&n[&last=1]            the video: the file's own header, then YouTube's original fragments from
 *                                              the one holding `start`, in ~1 MB pieces. Each is answered once the
 *                                              player has taken it, so no connection is held long (one held for the whole
 *                                              video was cut after 27 s on the car). A chunk of an old session gets 409.
 *   POST /tube/stop   POST /tube/pause   POST /tube/resume   POST /tube/seek?ms=   GET /tube/state
 * Pause keeps the picture and ends the session; resume and scrub start a new one at that time (the server sends from
 * there), since BMW's player has no pause or seek the app may call.
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
// CB_EXEC_WRAP (the car emulator, native/car-browser/carenv): run helper programs through it, e.g. an emulated CPU. Unset on the car.
const wrapped = (bin, args) => { const w = (process.env.CB_EXEC_WRAP || '').split(' ').filter(Boolean); return w.length ? [w[0], w.slice(1).concat([bin], args)] : [bin, args]; };
const AR = require('./pl_audioroute');

const DIR = '/tmp/cb-tube';   // only the audio lands here (BMW's player reads a file); the video never does
const BIN = path.join(__dirname, 'bin', 'cbplayer');

class Tube {
    constructor(api, video, bridge) {
        this.api = api; this.log = api.log; this.video = video; this.bridge = bridge;
        this.s = { phase: 'idle', sid: null, vid: null, title: '', startMs: 0, durMs: 0, posMs: 0, audioBytes: 0, videoBytes: 0, chunks: 0, videoDone: false,
            audioMode: null, player: null, audio: null, error: null, started: 0, log: [] };
        this.proc = null; this.route = null; this.sink = null; this.held = null;
    }
    note(m) { this.s.log.push([Date.now(), m]); if (this.s.log.length > 40) this.s.log.shift(); this.log.info('tube: ' + m); this.api.kick(); }
    state() { const o = Object.assign({}, this.s); o.playingS = Math.round(this.s.posMs / 1000); return o; }
    active() { return !!this.proc || this.s.phase === 'paused' || this.s.phase === 'seeking'; }

    /** end the player and the sound; the last picture stays up unless `drop` */
    async halt(drop) {
        const p = this.proc; this.proc = null;
        if (this.held) { const h = this.held; this.held = null; h(); }   // the chunk the server waits on: refused, it stops
        if (this.sink) { try { this.sink.destroy(); } catch (e) { /* ignore */ } this.sink = null; }
        if (p) { try { p.stdin.write('stop\n'); } catch (e) { /* ignore */ } setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, 2000); }
        if (this.route) { const r = this.route; this.route = null; try { this.s.audio = await r.stop(); } catch (e) { /* ignore */ } }
        if (drop) this.video.end();
    }

    async stop(why) {
        const s = this.s, was = s.phase;
        s.sid = null;
        await this.halt(true);
        if (/^(playing|starting|paused|seeking|receiving)$/.test(was)) {
            s.phase = 'stopped: ' + why;
            const rep = { kind: 'car-browser-tube', when: new Date().toISOString(), title: s.title, why, state: this.state(), payload: this.api.payloadInfo() };
            try { this.api.home.save('tube-' + rep.when.replace(/[:.]/g, '-') + '.json', rep); } catch (e) { /* ignore */ }
        }
        this.api.kick();
    }

    async pause() {
        const s = this.s;
        if (!this.proc || s.phase !== 'playing') return;
        s.sid = null;   // the server's next chunk is refused: it stops sending
        s.phase = 'paused';
        await this.halt(false);
        this.note('paused at ' + Math.round(s.posMs / 1000) + ' s');
    }
    resume() { if (this.s.phase === 'paused') return this.seek(this.s.posMs); }

    /** a new session from `ms` (the server cuts the audio and sends the video from the fragment holding it) */
    async seek(ms) {
        const s = this.s;
        if (!s.vid) return;
        ms = Math.max(0, Math.min(Math.round(ms), Math.max(0, (s.durMs || 0) - 1500)));
        s.sid = null; s.phase = 'seeking'; s.posMs = ms;
        await this.halt(false);
        this.note('seek to ' + Math.round(ms / 1000) + ' s');
        try {
            const r = await this.bridge.ask('yt_play', { vid: s.vid, start: ms }, 20000);
            if (r && r.error) throw new Error(r.error);
        } catch (e) { s.phase = 'failed'; s.error = 'seek: ' + e.message; this.note(s.error); }
    }

    handle(req, res, u) {
        const send = (code, o) => { if (res.headersSent) return; const b = JSON.stringify(o); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(b); };
        const s = this.s, q = u.query;
        if (u.pathname === '/tube/state') return send(200, this.state());
        if (u.pathname === '/tube/stop') { this.stop('server asked'); return send(200, this.state()); }
        if (u.pathname === '/tube/pause') { this.pause(); return send(200, { ok: true }); }
        if (u.pathname === '/tube/resume') { this.resume(); return send(200, { ok: true }); }
        if (u.pathname === '/tube/seek') { this.seek(Number(q.ms) || 0); return send(200, { ok: true }); }
        if (u.pathname === '/tube/audio' && req.method === 'PUT') {
            const sid = String(q.sid || Date.now());
            // a new session: the old one ends (its chunks are refused from now on)
            s.sid = sid;
            this.halt(false).then(() => {
                if (s.sid !== sid) { req.resume(); return send(409, { error: 'superseded' }); }
                try { fs.readdirSync(DIR).forEach((f) => fs.unlinkSync(path.join(DIR, f))); } catch (e) { try { fs.mkdirSync(DIR); } catch (e2) { /* exists */ } }
                const sameVideo = s.vid === String(q.vid || '');
                Object.assign(s, { phase: 'receiving', vid: String(q.vid || ''), title: String(q.title || '').slice(0, 160), startMs: Number(q.start) || 0, durMs: Number(q.dur) || s.durMs || 0,
                    posMs: Number(q.start) || 0, audioBytes: 0, videoBytes: 0, chunks: 0, videoDone: false, player: null, error: null, started: 0 });
                if (!sameVideo) s.log = [];
                const f = path.join(DIR, 'audio-' + sid.replace(/\W/g, '') + '.m4a');
                const out = fs.createWriteStream(f);
                req.on('data', (d) => { s.audioBytes += d.length; });
                req.pipe(out);
                out.on('error', (e) => send(500, { error: e.message }));
                out.on('finish', () => {
                    try { fs.chmodSync(f, 0o644); fs.chmodSync(DIR, 0o755); } catch (e) { /* ignore */ }
                    s.audioFile = f;
                    this.note('audio from ' + Math.round(s.startMs / 1000) + ' s (' + (s.audioBytes / 1048576).toFixed(1) + ' MB)');
                    send(200, { ok: true, bytes: s.audioBytes });
                });
            });
            return;
        }
        if (u.pathname === '/tube/chunk' && req.method === 'PUT') {
            if (!s.sid || String(q.sid) !== s.sid || !s.audioFile) { send(409, { error: 'not the current session' }); return req.destroy(); }
            const parts = [];
            req.on('data', (d) => parts.push(d));
            req.on('end', () => {
                if (String(q.sid) !== s.sid) return send(409, { error: 'superseded' });
                const buf = Buffer.concat(parts);
                s.videoBytes += buf.length; s.chunks++;
                if (!this.proc) this.startPlayer();
                const sink = this.sink;
                if (!sink) return send(409, { error: 'player gone' });
                const last = q.last === '1';
                const done = () => { if (last) { s.videoDone = true; try { sink.end(); } catch (e) { /* ignore */ } } send(200, { ok: true, n: s.chunks }); };
                let ok;
                try { ok = sink.write(buf); } catch (e) { return send(409, { error: 'player gone' }); }
                if (ok) return done();
                // answered when the player has room (the server waits), or refused if the session ends first
                this.held = () => send(409, { error: 'session ended' });
                sink.once('drain', () => { this.held = null; done(); });
            });
            req.on('aborted', () => this.note('chunk upload aborted'));
            return;
        }
        send(404, { error: 'not found' });
    }

    startPlayer() {
        const s = this.s, sid = s.sid;
        this.api.showVideo();
        this.video.begin();
        s.phase = 'starting';
        const p = this.proc = cp.spawn(...wrapped(BIN, ['play', 'fd:3', this.video.file(), String(s.startMs)]), { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
        this.sink = p.stdio[3];
        this.sink.on('error', (e) => { if (e.code !== 'EPIPE') this.note('video pipe: ' + e.message); });
        p.stdin.on('error', () => { /* player gone */ });
        let buf = '';
        p.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 1);
                if (/^ready/.test(line)) this.onReady(p, sid, line.slice(6));
                else if (/^pos /.test(line)) { s.posMs = Number(line.slice(4)) || s.posMs; }
                else if (line[0] === '{') { try { s.player = JSON.parse(line); } catch (e) { s.player = { raw: line }; } }
            }
        });
        p.stderr.on('data', (d) => { s.stderr = ((s.stderr || '') + d).slice(-600); });
        p.on('exit', (code) => {
            if (this.proc === p) { this.proc = null; this.note('player ended (' + code + ')'); if (s.phase === 'playing' || s.phase === 'starting') this.stop(s.videoDone ? 'finished' : 'player ended'); }
        });
    }

    async onReady(p, sid, wh) {
        const s = this.s;
        this.note('first picture ' + wh + ' at ' + Math.round(s.startMs / 1000) + ' s, starting sound');
        let went = false;
        const go = (why) => {
            if (went || this.proc !== p || s.sid !== sid) return; went = true;
            s.started = Date.now(); s.phase = 'playing';
            try { p.stdin.write('go 0\n'); } catch (e) { /* ended */ }
            this.note('picture started (' + why + ')');
        };
        try {
            this.route = await AR.playRouted(this.api.ctx, this.log, s.audioFile, () => go('player PLAY'));
            s.audio = this.route.info; s.audioMode = 'original';
        } catch (e) { this.note('sound: ' + e.message); }
        setTimeout(() => go('no PLAY in 3 s'), 3000);
    }
}

module.exports = { Tube };
