'use strict';
/**
 * pl_video.js - the on-car video path test: bin/cbplay (the unit's own libavcodec) decodes assets/clip.h264 into
 * /dev/shm/mgu-video-carbrowser; the app names that file to the renderer (VIDEO, message 13) and draws op 19 where
 * the picture goes (kit/renderd/PROTOCOL.md "Video"). The kit's renderd.js has no video yet: done here over its socket.
 */
const fs = require('fs');
const path = require('path');
const AR = require('./pl_audioroute');
const VID = 1, FILE = '/dev/shm/mgu-video-carbrowser', OP_VIDEO = 19, MSG_VIDEO = 13, MSG_DROP_VIDEO = 14;

function msg(type, payload) {
    const len = payload.length, b = Buffer.alloc(8 + len + ((4 - (len & 3)) & 3));
    b.writeUInt32LE(type, 0); b.writeUInt32LE(b.length - 8, 4); payload.copy(b, 8);
    return b;
}

class Video {
    constructor(api) {
        this.api = api; this.log = api.log;
        this.state = { playing: false, result: null, sentTo: null, gpu: null, started: 0, error: null };
    }
    /** bench testing: the server can switch the picture rule off for N hours, or (forever) until switched back on (/dev/speed-rule) */
    ruleOff() { return !!this.offForever || Date.now() < (this.offUntil || 0); }
    file() { return FILE; }
    /** another player (pl_tube) is writing FILE: show it */
    begin() { try { fs.unlinkSync(FILE); } catch (e) { /* none */ } this.state.playing = true; this.state.sentTo = null; this.state.started = Date.now(); this.state.external = true; }
    end() {
        this.state.playing = false; this.state.external = false;
        const g = this.gpu();
        if (g && g.ready && g.native) { const id = Buffer.alloc(4); id.writeUInt32LE(VID, 0); try { g._write(msg(MSG_DROP_VIDEO, id)); } catch (e) { /* ignore */ } }
    }
    gpu() { const d = this.api.ctx.display; return d && d.gpu; }
    gpuInfo() { const g = this.gpu(); return g ? { native: !!g.native, ready: !!g.ready, connected: !!g.connected } : null; }
    _announce() {
        const g = this.gpu();
        if (!g || !g.ready || !g.native || !fs.existsSync(FILE)) return false;
        if (this.state.sentTo === g) return true;
        const id = Buffer.alloc(4); id.writeUInt32LE(VID, 0);
        g._write(msg(MSG_VIDEO, Buffer.concat([id, Buffer.from(FILE + '\0')])));
        if (!g._cbVideoHooked) { g._cbVideoHooked = true; g.on('ready', () => { if (this.state.playing) { this.state.sentTo = null; this._announce(); } }); }
        this.state.sentTo = g;
        this.log.info('video: VIDEO sent for ' + FILE);
        return true;
    }
    /** op 19 into a recorded frame (Recorder), x y w h r in the page's logical pixels */
    draw(cv, x, y, w, h, r) {
        if (!this.state.playing || !cv || !cv.u || !cv._grow) return false;
        // the one safety rule kept: no picture while the car is actually moving (speed unknown = shown); sound goes on
        if (this.api.parked() === false && !this.ruleOff()) return false;
        if (!this._announce()) return false;
        cv._grow(7); const i = cv.n;
        cv.u[i] = OP_VIDEO; cv.f[i + 1] = x; cv.f[i + 2] = y; cv.f[i + 3] = w; cv.f[i + 4] = h; cv.f[i + 5] = r || 0; cv.u[i + 6] = VID;
        cv.n += 7;
        return true;
    }
    async start(seconds, done) {
        if (this.state.playing) return;
        const s = this.state;
        s.playing = true; s.result = null; s.error = null; s.started = Date.now(); s.sentTo = null;
        try { fs.unlinkSync(FILE); } catch (e) { /* none */ }
        const t = setInterval(() => this._announce() && clearInterval(t), 100);   // as soon as the player made the file
        const codecs = await this.api.native('cbplay', ['--codecs'], { timeout: 8000 });
        // sound: the clip's audio track as a WAV through BMW's player on the front speakers, started with the picture
        const wav = path.join(__dirname, 'assets', 'clip.wav');   // __dirname = this payload's own folder
        let audio = null;
        const play = this.api.native('cbplay', ['assets/clip.h264', FILE, String(seconds || 20), '30'], { timeout: ((seconds || 20) + 15) * 1000 });
        if (fs.existsSync(wav)) {
            // BMW's player reads the file as its own user: a world-readable copy in /tmp
            const tmp = '/tmp/car-browser-clip.wav';
            try { fs.writeFileSync(tmp, fs.readFileSync(wav)); fs.chmodSync(tmp, 0o644); audio = await AR.playRouted(this.api.ctx, this.log, tmp); } catch (e) { audio = { info: { error: String(e) } }; }
        }
        const r = await play;
        clearInterval(t);
        s.audio = audio ? await (audio.stop ? audio.stop() : audio.info) : 'no clip.wav';
        try { fs.unlinkSync('/tmp/car-browser-clip.wav'); } catch (e) { /* ignore */ }
        let stats = null; try { stats = JSON.parse(r.out.trim().split('\n').pop()); } catch (e) { /* see raw */ }
        s.result = { when: new Date().toISOString(), player: stats || r, codecs: (() => { try { return JSON.parse(codecs.out); } catch (e) { return codecs; } })(), gpu: this.gpuInfo(), announced: !!s.sentTo, audio: s.audio };
        s.playing = false;
        const g = this.gpu();
        if (g && g.ready && g.native) { const id = Buffer.alloc(4); id.writeUInt32LE(VID, 0); try { g._write(msg(MSG_DROP_VIDEO, id)); } catch (e) { /* ignore */ } }
        try { fs.unlinkSync(FILE); } catch (e) { /* ignore */ }
        if (done) done(s.result);
    }
}

module.exports = { Video };
