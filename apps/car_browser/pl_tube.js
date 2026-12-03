'use strict';
/**
 * pl_tube.js - plays a YouTube video ON THE HEAD UNIT. The owner's server only fetches YouTube's original files (H.264
 * video track, AAC audio track) and forwards their bytes over Tailscale to this payload's port 8774; nothing is
 * rendered or re-encoded there. Here: bin/cbtube converts the audio to WAV for BMW's player (the route that sounds on
 * this car: OAPGenericMedia 1046 -> front sink 1024), decodes the video into the renderer's frame file, and starts the
 * picture when BMW's player reports PLAY, so picture and sound start together.
 *
 *   PUT  /tube/audio?title=..   the audio track (m4a/webm), streamed to /tmp/cb-tube/audio.*
 *   PUT  /tube/video            the video track, streamed; playback starts once audio is ready and some video arrived
 *   POST /tube/stop             GET /tube/state
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const AR = require('./pl_audioroute');

const DIR = '/tmp/cb-tube';
const BIN = path.join(__dirname, 'bin', 'cbtube');
const START_BYTES = 3 * 1024 * 1024;

class Tube {
    constructor(api, video) {
        this.api = api; this.log = api.log; this.video = video;
        this.s = { phase: 'idle', title: '', audioBytes: 0, videoBytes: 0, videoDone: false, wav: null, player: null, audio: null, error: null, started: 0, offsetMs: 0, log: [] };
        this.proc = null; this.route = null;
    }
    note(m) { this.s.log.push([Date.now(), m]); if (this.s.log.length > 40) this.s.log.shift(); this.log.info('tube: ' + m); this.api.kick(); }
    state() { const o = Object.assign({}, this.s); o.playingS = this.s.started ? Math.round((Date.now() - this.s.started) / 1000) : 0; return o; }

    reset() {
        this.stop('new video');
        try { fs.readdirSync(DIR).forEach((f) => fs.unlinkSync(path.join(DIR, f))); } catch (e) { try { fs.mkdirSync(DIR); } catch (e2) { /* exists */ } }
        Object.assign(this.s, { phase: 'receiving', audioBytes: 0, videoBytes: 0, videoDone: false, wav: null, audioFile: null, audioMode: null, player: null, audio: null, error: null, started: 0 });
    }

    /** stream a request body into a file; resolves with its size */
    receive(req, file, count) {
        return new Promise((resolve, reject) => {
            const out = fs.createWriteStream(file);
            let n = 0;
            req.on('data', (d) => { n += d.length; this.s[count] += d.length; });
            req.on('aborted', () => this.note(count + ': upload aborted after ' + n + ' bytes'));
            req.pipe(out);
            out.on('finish', () => {
                let size = -1; try { size = fs.statSync(file).size; } catch (e) { /* gone */ }
                this.note(count + ': ' + n + ' bytes arrived, file ' + size + ' bytes' + (req.headers['transfer-encoding'] ? ' (' + req.headers['transfer-encoding'] + ')' : ''));
                resolve(size >= 0 ? size : n);
            });
            out.on('error', (e) => { this.note(count + ': write failed: ' + e.message); reject(e); });
            req.on('error', (e) => { this.note(count + ': request error: ' + e.message); reject(e); });
        });
    }

    handle(req, res, u) {
        const send = (code, o) => { const b = JSON.stringify(o); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(b); };
        if (u.pathname === '/tube/state') return send(200, this.state());
        if (u.pathname === '/tube/stop') { this.stop('server asked'); return send(200, this.state()); }
        if (u.pathname === '/tube/audio' && req.method === 'PUT') {
            this.reset();
            this.s.title = String(u.query.title || '').slice(0, 120);
            this.s.offsetMs = Number(u.query.offset || 0) || 0;
            const ext = /webm/.test(String(req.headers['content-type'] || '')) ? 'webm' : 'm4a';
            const f = path.join(DIR, 'audio.' + ext);
            this.note('receiving audio for "' + this.s.title + '"');
            this.receive(req, f, 'audioBytes').then(() => {
                send(200, { ok: true, bytes: this.s.audioBytes });
                try { fs.chmodSync(f, 0o644); fs.chmodSync(DIR, 0o755); } catch (e) { /* ignore */ }
                this.s.audioFile = f;
                this.note('audio received (' + (this.s.audioBytes / 1048576).toFixed(1) + ' MB)');
                this.maybeStart();
            }).catch((e) => send(500, { error: String(e) }));
            return;
        }
        if (u.pathname === '/tube/video' && req.method === 'PUT') {
            // the video goes straight into the player through a pipe: /tmp is RAM here, charged to the app's (full)
            // memory pool, so a long video must never land in a file. TCP backpressure paces the server.
            if (this.s.phase !== 'receiving' || !this.s.audioFile) { req.resume(); return send(409, { error: 'audio first (phase ' + this.s.phase + ')' }); }
            this.note('video streaming in');
            this.vreq = req;
            let n = 0;
            req.on('data', (d) => { n += d.length; this.s.videoBytes = n; });
            req.on('aborted', () => this.note('video: upload aborted after ' + n + ' bytes'));
            req.on('end', () => { this.s.videoDone = true; this.note('video: all ' + n + ' bytes arrived'); });
            let answered = false;
            const answer = (code, o) => { if (!answered) { answered = true; send(code, o); } };
            req.on('end', () => answer(200, { ok: true, bytes: n }));
            this.s.phase = 'starting';
            this.play(req, (e) => answer(500, { error: String(e), bytes: n })).catch((e) => {
                const s = this.s; s.error = String((e && e.stack) || e); s.phase = 'failed'; this.note('failed: ' + e); this.stop('error');
                answer(500, { error: String(e), bytes: n });
            });
            return;
        }
        send(404, { error: 'not found' });
    }

    maybeStart() {
        const s = this.s;
        return;   // video now starts when its stream arrives (/tube/video)
        // eslint-disable-next-line no-unreachable
        this.play().catch((e) => { s.error = String((e && e.stack) || e); s.phase = 'failed'; this.note('failed: ' + e); this.stop('error'); });
    }

    async play(src, onPipeError) {
        const s = this.s;
        this.api.showVideo();   // the app's page goes to Video
        this.video.begin();
        const p = this.proc = cp.spawn(BIN, ['play', 'fd:3', this.video.file()], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
        const sink = p.stdio[3];
        sink.on('error', (e) => { if (e.code !== 'EPIPE') this.note('video pipe: ' + e.message); try { src.unpipe(sink); src.destroy(); } catch (e2) { /* ignore */ } if (onPipeError) onPipeError(e); });
        p.stdin.on('error', () => { /* player gone */ });
        src.pipe(sink);
        let buf = '', ready = null;
        const readyP = new Promise((r) => { ready = r; });
        p.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 1);
                if (/^ready/.test(line)) ready(line);
                else if (line[0] === '{') { try { s.player = JSON.parse(line); } catch (e) { s.player = { raw: line }; } }
            }
        });
        p.stderr.on('data', (d) => { s.stderr = ((s.stderr || '') + d).slice(-600); });
        p.on('exit', (code) => { this.proc = null; this.note('picture ended (' + code + ')'); this.stop('picture ended'); });
        const r = await Promise.race([readyP, new Promise((x) => setTimeout(() => x(null), 20000))]);
        if (!r) throw new Error('player not ready in 20 s');
        this.note('first picture ' + r.slice(6) + ', starting sound');
        // sound: the picture starts when BMW's player reports PLAY (~0.75 s after the call). First the original file
        // (BMW's player plays music files; no conversion, no RAM); if it does not reach PLAY in 3.5 s, a WAV (proven).
        let went = false;
        const go = (why) => { if (went || !this.proc) return; went = true; s.started = Date.now(); s.phase = 'playing'; try { this.proc.stdin.write('go ' + (s.offsetMs || 0) + '\n'); } catch (e) { /* ended */ } this.note('picture started (' + why + ')'); };
        this.route = await AR.playRouted(this.api.ctx, this.log, s.audioFile, () => go('player PLAY, original file'));
        s.audio = this.route.info;
        await new Promise((r) => setTimeout(r, 3500));
        if (!went && this.proc) {
            this.note('player did not start the original file: converting to WAV');
            try { s.audioOriginal = await this.route.stop(); } catch (e) { /* ignore */ }
            this.route = null;
            const wav = path.join(DIR, 'audio.wav');
            s.wav = await new Promise((res) => cp.execFile(BIN, ['wav', s.audioFile, wav], { timeout: 180000, maxBuffer: 1 << 20 }, (err, out) => {
                try { res(JSON.parse(String(out).trim().split('\n').pop())); } catch (e) { res({ ok: false, err: String(err || out) }); }
            }));
            if (!s.wav.ok) throw new Error('audio: ' + s.wav.err);
            try { fs.chmodSync(wav, 0o644); } catch (e) { /* ignore */ }
            this.note('WAV ready: ' + s.wav.seconds + ' s in ' + s.wav.ms + ' ms');
            if (!this.proc) return;
            s.audioMode = 'wav';
            this.route = await AR.playRouted(this.api.ctx, this.log, wav, () => go('player PLAY, WAV'));
            s.audio = this.route.info;
            setTimeout(() => go('no PLAY in 3 s'), 3000);
        } else s.audioMode = 'original';
    }

    async stop(why) {
        const s = this.s;
        if (this.proc) { try { this.proc.stdin.write('stop\n'); } catch (e) { /* ignore */ } const pp = this.proc; setTimeout(() => { try { pp.kill('SIGKILL'); } catch (e) { /* ignore */ } }, 3000); }
        if (this.vreq) { const q = this.vreq; this.vreq = null; try { q.destroy(); } catch (e) { /* ignore */ } }   // the server stops sending
        if (this.route) { const r = this.route; this.route = null; try { s.audio = await r.stop(); } catch (e) { /* ignore */ } }
        if (s.phase === 'playing' || s.phase === 'starting') {
            s.phase = 'stopped: ' + why;
            this.video.end();
            const rep = { kind: 'car-browser-tube', when: new Date().toISOString(), title: s.title, why, state: this.state(), payload: this.api.payloadInfo() };
            try { this.api.home.save('tube-' + rep.when.replace(/[:.]/g, '-') + '.json', rep); } catch (e) { /* ignore */ }
            this.api.kick();
        }
    }
}

module.exports = { Tube };
