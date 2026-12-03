'use strict';
/**
 * pl_web.js - the live web page ON THE HEAD UNIT: bin/cbweb (Rust) runs Chrome (pl_engine.js installs it), puts each
 * picture of the page into the renderer's frame file (the video's, so never while a video plays), and takes taps,
 * drags and typing. Chrome runs only while the Web tab is in use: it ends a minute after the tab is left, at once
 * when a video starts, and the kernel ends it first if the app pool runs out of memory (oom_score_adj 1000).
 */
const path = require('path');
const cp = require('child_process');

const BIN = path.join(__dirname, 'bin', 'cbweb');
const ZOOM = 1.25;        // text a quarter larger than a desktop's: the screen is far from the eyes
const LINGER_MS = 60000;  // Chrome stays this long after the Web tab is left (coming back is then instant)

class Web {
    constructor(api, engine, video) {
        this.api = api; this.log = api.log; this.engine = engine; this.video = video;
        this.proc = null; this.linger = null;
        this.s = { on: false, starting: false, url: '', title: '', loading: false, edit: false, error: null, memMB: 0, stats: null, w: 0, h: 0 };
    }
    state() { return Object.assign({}, this.s); }
    installed() { return !!this.engine.chrome(); }

    /** start Chrome on `url` in a page area of w x h screen pixels (or go there if it runs) */
    open(url, w, h) {
        const s = this.s;
        this.stay();
        if (this.proc) { if (url) this.cmd('go ' + url); return; }
        const c = this.engine.chrome();
        if (!c) { s.error = 'The web engine is not installed (server console: Install engine).'; return this.api.kick(); }
        this.api.stopVideo();   // one picture source at a time
        this.video.begin();
        Object.assign(s, { on: true, starting: true, url: url || '', title: '', loading: true, edit: false, error: null, stats: null, w, h });
        const args = [this.video.file(), String(w), String(h), String(ZOOM), url || 'https://www.google.com', '--', c.bin].concat(c.args);
        const p = this.proc = cp.spawn(BIN, args, { cwd: c.cwd, env: c.env, stdio: ['pipe', 'pipe', 'pipe'] });
        this.log.info('web: chrome for ' + (url || 'home'));
        let buf = '';
        p.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { this.line(buf.slice(0, i)); buf = buf.slice(i + 1); }
        });
        p.stderr.on('data', (d) => { s.stderr = ((s.stderr || '') + d).slice(-800); });
        p.stdin.on('error', () => { /* ended */ });
        p.on('exit', (code) => {
            if (this.proc !== p) return;
            this.proc = null; s.on = false; s.starting = false; s.edit = false;
            if (code && !s.error) s.error = 'The browser ended (' + code + ').';
            if (!this.api.videoActive()) this.video.end();   // a video that took over keeps its picture
            this.log.info('web: ended (' + code + ') ' + JSON.stringify(s.stats));
            this.api.kick();
        });
        this.api.kick();
    }
    line(l) {
        const s = this.s, sp = l.indexOf(' '), k = sp < 0 ? l : l.slice(0, sp), v = sp < 0 ? '' : l.slice(sp + 1);
        if (k === 'ready') s.starting = false;
        else if (k === 'url') s.url = v;
        else if (k === 'title') s.title = v;
        else if (k === 'loading') s.loading = v === '1';
        else if (k === 'edit') { s.edit = v === '1'; if (s.edit && this.onEdit) this.onEdit(); }
        else if (k === 'mem') s.memMB = Math.round(Number(v) / 1024);
        else if (k === 'err') { s.error = v; this.log.warn('web: ' + v); }
        else if (l[0] === '{') { try { s.stats = JSON.parse(l); } catch (e) { /* ignore */ } }
        this.api.kick();
    }
    cmd(c) { if (this.proc) { try { this.proc.stdin.write(c.replace(/\n/g, ' ') + '\n'); } catch (e) { /* ended */ } } }
    tap(x, y) { this.cmd('tap ' + Math.round(x) + ' ' + Math.round(y)); }
    scroll(dy) { if (!this.proc) return false; this.cmd('scroll ' + Math.round(dy)); return true; }
    type(text) { if (text) this.cmd('text ' + text); }
    key(k) { this.cmd('key ' + k); }

    /** the Web tab is in use: no ending */
    stay() { if (this.linger) { clearTimeout(this.linger); this.linger = null; } }
    /** the Web tab was left: end in a minute */
    leave() { if (this.proc && !this.linger) this.linger = setTimeout(() => { this.linger = null; this.close('tab left'); }, LINGER_MS); }
    close(why) {
        this.stay();
        const p = this.proc;
        if (!p) return;
        this.log.info('web: closing (' + (why || '') + ')');
        this.cmd('stop');
        setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) { /* gone */ } }, 4000);
    }
}

module.exports = { Web };
