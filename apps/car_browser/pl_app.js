'use strict';
/**
 * pl_app.js - Car Browser beta: YouTube (search, play on the head unit), Web (pages as text with links, through the
 * owner's server as a proxy), Player (the video, full page), Tests (the self-tests). Everything is drawn as tap
 * targets: touch and the iDrive controller both work. Parked only for YouTube, Web and Player.
 */
const W = 1600, TOP = 44, BOTTOM = 512;
const PAGES = ['YouTube', 'Web', 'Player', 'Tests'];
const KEYS = ['1234567890', 'qwertyuiop', 'asdfghjkl\'', 'zxcvbnm,.-', '/:?&=_@#'];

function wrap(cv, s, w, size, font) {
    const out = [];
    String(s).split('\n').forEach((para) => {
        const words = para.split(' '); let line = '';
        words.forEach((word) => {
            const next = line ? line + ' ' + word : word;
            if (line && cv.textWidth(next, size, { font: font || 'label' }) > w) { out.push(line); line = word; } else line = next;
        });
        out.push(line);
    });
    return out;
}
const dur = (s) => (s >= 3600 ? Math.floor(s / 3600) + ':' + ('0' + Math.floor(s / 60) % 60).slice(-2) : Math.floor(s / 60)) + ':' + ('0' + s % 60).slice(-2);
const clip = (cv, s, w, size, font) => { s = String(s); if (cv.textWidth(s, size, { font }) <= w) return s; while (s.length > 1 && cv.textWidth(s + '...', size, { font }) > w) s = s.slice(0, -1); return s + '...'; };

class App {
    constructor(o) {
        Object.assign(this, o);   // api, bridge, video, tube, G, ST, report(), runTests(), soundTest(), videoTest()
        this.page = 'YouTube';
        this.edit = null;                 // 'yt' | 'web' while the keyboard is up
        this.text = { yt: '', web: '' };
        this.yt = { results: [], busy: false, error: null, top: 0, q: '' };
        this.web = { doc: null, lines: null, top: 0, busy: false, error: null, history: [] };
        this.testTop = 0;
    }
    kick() { this.api.kick(); }

    // ---------------------------------------------------------------- actions
    async ytSearch() {
        const q = this.text.yt.trim();
        this.edit = null; this.yt.busy = true; this.yt.error = null; this.yt.q = q; this.kick();
        try {
            const r = await this.bridge.ask('yt_search', { q }, 40000);
            if (r.error) throw new Error(r.error);
            this.yt.results = r.results || []; this.yt.top = 0;
            this.api.log.info('yt search "' + q + '": ' + this.yt.results.length + ' results');
        } catch (e) { this.yt.error = e.message; this.api.log.warn('yt search "' + q + '": ' + e.message); }
        this.yt.busy = false; this.kick();
    }
    async ytPlay(item) {
        this.api.log.info('yt play tapped: ' + item.id + ' ' + item.title);
        this.yt.error = null; this.yt.starting = item.title; this.kick();
        try {
            const r = await this.bridge.ask('yt_play', { vid: item.id }, 20000);
            if (r.error) throw new Error(r.error);
            this.page = 'Player';
        } catch (e) { this.yt.error = e.message; this.api.log.warn('yt play: ' + e.message); }
        this.kick();
    }
    async webOpen(target, push) {
        const isUrl = /^(https?:\/\/)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(target) && !/\s/.test(target);
        const yt = /(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{11})/.exec(target);
        if (yt) return this.ytPlay({ id: yt[1], title: target });
        this.edit = null; this.web.busy = true; this.web.error = null; this.kick();
        try {
            const r = await this.bridge.ask('web_get', isUrl ? { url: target } : { q: target }, 45000);
            if (r.error) throw new Error(r.error);
            if (push && this.web.doc) this.web.history.push(this.web.doc.url);
            this.web.doc = r; this.web.top = 0; this.web.lines = null; this.text.web = r.url;
        } catch (e) { this.web.error = e.message; }
        this.web.busy = false; this.kick();
    }
    webBack() { const u = this.web.history.pop(); if (u) this.webOpen(u, false); }

    // ---------------------------------------------------------------- drawing
    draw(cv, t) {
        const G = this.G;
        cv.clear(t.bg);
        const tube = this.tube.state();
        const badges = [this.video.ruleOff && this.video.ruleOff() && { text: 'SPEED RULE OFF' }, !this.bridge.connected() && { text: 'SERVER OFFLINE' }, tube.phase === 'playing' && { text: 'PLAYING' }];
        G.frame(cv, t, PAGES, PAGES.indexOf(this.page), badges);
        if (this.edit) return this.drawKeyboard(cv, t);
        if (this.page === 'YouTube') this.drawYouTube(cv, t);
        else if (this.page === 'Web') this.drawWeb(cv, t);
        else if (this.page === 'Player') this.drawPlayer(cv, t, tube);
        else this.drawTests(cv, t);
    }

    field(cv, t, x, y, w, h, key, hint) {
        cv.roundRect(x, y, w, h, 10, '#ffffff14');
        cv.strokeRoundRect(x, y, w, h, 10, 1.5, '#ffffff40');
        const s = this.text[key];
        cv.text(clip(cv, s || hint, w - 30, 24, 'label'), x + 16, y + h / 2 + 8, 24, s ? t.text : t.dim, { font: 'label' });
        cv.target(x, y, w, h, () => { this.edit = key; this.kick(); }, 'field-' + key);
    }

    drawKeyboard(cv, t) {
        const G = this.G, key = this.edit, s = this.text[key];
        const y0 = TOP + 10;
        cv.roundRect(20, y0, W - 40, 54, 10, '#ffffff14');
        cv.text(clip(cv, s, W - 100, 28, 'label') + '_', 36, y0 + 37, 28, t.text, { font: 'label' });
        const kw = 148, kh = 58, gap = 8, x0 = 24;
        KEYS.forEach((row, r) => {
            const y = y0 + 64 + r * 64;
            const rx = x0 + (W - 48 - row.length * (kw + gap)) / 2;
            row.split('').forEach((ch, i) => {
                const x = rx + i * (kw + gap);
                cv.roundRect(x, y, kw, kh - 6, 8, '#ffffff1c');
                cv.text(ch, x + kw / 2, y + kh / 2 + 4, 28, t.text, { align: 'center', font: 'bold' });
                cv.target(x, y, kw, kh - 6, () => { this.text[key] += ch; this.kick(); }, 'k' + r + i);
            });
        });
        const by = BOTTOM - 62;
        let bx = 24;
        bx += 12 + G.button(cv, t, bx, by, 260, 54, 'Space', () => { this.text[key] += ' '; this.kick(); }, { key: 'kspace' });
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Delete', () => { this.text[key] = this.text[key].slice(0, -1); this.kick(); }, { key: 'kdel' });
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Clear', () => { this.text[key] = ''; this.kick(); }, { key: 'kclr' });
        if (key === 'web') bx += 12 + G.button(cv, t, bx, by, 160, 54, '.com', () => { this.text[key] += '.com'; this.kick(); }, { key: 'kcom' });
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Close', () => { this.edit = null; this.kick(); }, { key: 'kclose' });
        G.button(cv, t, W - 24 - 300, by, 300, 54, key === 'yt' ? 'Search' : 'Go', () => (key === 'yt' ? this.ytSearch() : this.webOpen(this.text.web.trim(), true)), { key: 'kgo', color: t.cold || t.accent });
    }

    drawYouTube(cv, t) {
        const G = this.G, y0 = TOP + 10;
        this.field(cv, t, 20, y0, 1170, 54, 'yt', 'Search YouTube');
        G.button(cv, t, 1206, y0, 180, 54, 'Search', () => this.ytSearch(), { key: 'ytgo', color: t.cold || t.accent, busy: this.yt.busy });
        const rows = 6, rh = 62, ly = y0 + 66;
        const list = this.yt.results;
        if (this.yt.busy) cv.text('Searching...', 40, ly + 40, 24, t.dim, { font: 'label' });
        else if (this.yt.error) cv.text('Error: ' + clip(cv, this.yt.error, 1300, 22, 'label'), 40, ly + 40, 22, t.warn, { font: 'label' });
        else if (!list.length) cv.text(this.bridge.connected() ? 'Search for a video. It plays on this head unit.' : 'Waiting for the server...', 40, ly + 40, 24, t.dim, { font: 'label' });
        if (this.yt.starting && !this.yt.error) cv.text('Starting: ' + clip(cv, this.yt.starting, 1200, 20, 'label'), 40, BOTTOM - 8, 20, t.accent, { font: 'label' });
        list.slice(this.yt.top, this.yt.top + rows).forEach((it, i) => {
            const y = ly + i * rh;
            cv.roundRect(20, y, 1366, rh - 6, 8, '#ffffff0d');
            cv.text(clip(cv, it.title, 1180, 23, 'bold'), 36, y + 27, 23, t.text, { font: 'bold' });
            cv.text(clip(cv, it.channel, 900, 18, 'label'), 36, y + 49, 18, t.dim, { font: 'label' });
            if (it.duration) cv.text(dur(it.duration), 1370, y + 27, 20, t.dim, { font: 'label', align: 'right' });
            cv.target(20, y, 1366, rh - 6, () => this.ytPlay(it), 'yt' + it.id);
        });
        this.pager(cv, t, ly, rows * rh, list.length, rows, (v) => { this.yt.top = v; }, this.yt.top, 'yt');
    }

    pager(cv, t, y, h, n, per, set, top, key) {
        const G = this.G;
        if (n <= per) return;
        G.button(cv, t, 1404, y, 176, 64, 'Up', () => { set(Math.max(0, top - per)); this.kick(); }, { key: key + 'up', busy: top === 0 });
        G.button(cv, t, 1404, y + 80, 176, 64, 'Down', () => { set(Math.min(n - 1, top + per)); this.kick(); }, { key: key + 'down', busy: top + per >= n });
        cv.text(Math.floor(top / per) + 1 + ' / ' + Math.ceil(n / per), 1492, y + 180, 20, t.dim, { align: 'center', font: 'label' });
    }

    drawWeb(cv, t) {
        const G = this.G, y0 = TOP + 10, size = 22, lh = 30;
        this.field(cv, t, 20, y0, 1020, 54, 'web', 'Address or search words');
        G.button(cv, t, 1056, y0, 150, 54, 'Go', () => this.webOpen(this.text.web.trim(), true), { key: 'webgo', color: t.cold || t.accent, busy: this.web.busy });
        G.button(cv, t, 1222, y0, 164, 54, 'Back', () => this.webBack(), { key: 'webback', busy: !this.web.history.length });
        const ly = y0 + 66, rows = Math.floor((BOTTOM - ly) / lh);
        if (this.web.busy) return cv.text('Loading...', 40, ly + 30, 24, t.dim, { font: 'label' });
        if (this.web.error) return cv.text('Error: ' + clip(cv, this.web.error, 1300, 22, 'label'), 40, ly + 30, 22, t.warn, { font: 'label' });
        const d = this.web.doc;
        if (!d) return cv.text(this.bridge.connected() ? 'Type an address (e.g. wikipedia.org) or search words.' : 'Waiting for the server...', 40, ly + 30, 24, t.dim, { font: 'label' });
        if (!this.web.lines) {   // lay the page out once: one entry per screen line
            const L = [{ text: d.title, kind: 'title' }];
            d.items.forEach((it) => {
                const font = it.t === 'h' ? 'bold' : 'label', pre = it.t === 'li' ? '- ' : '';
                wrap(cv, pre + it.text, 1340, size, font).forEach((s) => L.push({ text: s, kind: it.t, href: it.href }));
                if (it.t !== 'a') L.push({ text: '', kind: 'gap' });
            });
            this.web.lines = L;
        }
        const L = this.web.lines;
        L.slice(this.web.top, this.web.top + rows).forEach((l, i) => {
            const y = ly + i * lh;
            const col = l.kind === 'a' ? (t.cold || t.accent) : l.kind === 'title' || l.kind === 'h' ? t.text : '#d8dce2';
            cv.text(l.text, 36, y + 22, l.kind === 'title' ? 24 : size, col, { font: l.kind === 'title' || l.kind === 'h' ? 'bold' : 'label' });
            if (l.href) cv.target(20, y, 1366, lh, () => this.webOpen(l.href, true), 'a' + (this.web.top + i));
        });
        this.pager(cv, t, ly, rows * lh, L.length, rows, (v) => { this.web.top = v; }, this.web.top, 'web');
    }

    drawPlayer(cv, t, tube) {
        const G = this.G, vs = this.video.state;
        const vh = BOTTOM - TOP - 20, vw = Math.round(vh * 16 / 9), vx = 20, vy = TOP + 10;
        cv.fillRect(vx, vy, vw, vh, '#000000');
        const shown = this.video.draw(cv, vx, vy, vw, vh, 6);
        const x = vx + vw + 24, w = W - x - 20;
        const L = [];
        if (tube.phase !== 'idle') {
            L.push([tube.title || 'Video', 'bold', t.text]);
            L.push([tube.phase + (tube.phase === 'playing' ? '  ' + dur(tube.playingS) : ''), 'label', t.accent]);
            L.push(['Received ' + (tube.videoBytes / 1048576).toFixed(0) + ' MB' + (tube.videoDone ? ' (all)' : ''), 'label', t.dim]);
            if (tube.error) L.push(['Error: ' + tube.error, 'label', t.warn]);
        } else if (vs.playing) L.push(['Test clip', 'bold', t.text]);
        else L.push(['Nothing playing. Pick a video on the YouTube tab.', 'label', t.dim]);
        if (vs.playing && !shown && this.api.parked() === false) L.push(['Picture hidden while driving. Sound continues.', 'label', t.warn]);
        else if (vs.playing && !shown) L.push(['Renderer not ready: ' + JSON.stringify(this.video.gpuInfo()), 'label', t.warn]);
        let y = vy + 30;
        L.forEach((l) => wrap(cv, l[0], w, 22, l[1]).forEach((s) => { cv.text(s, x, y, 22, l[2], { font: l[1] }); y += 30; }));
        if (this.tube.proc) G.button(cv, t, x, BOTTOM - 80, Math.min(w, 260), 60, 'Stop', () => this.tube.stop('stopped by you'), { key: 'stop', color: t.cold || t.accent });
        // the renderer hides an app that has not sent anything for 3 s: this line changes every second
        cv.text(new Date().toTimeString().slice(0, 8), W - 30, BOTTOM - 6, 16, t.dim, { align: 'right', font: 'label' });
    }

    drawTests(cv, t) {
        const G = this.G, y0 = TOP + 10;
        let bx = 20;
        bx += 16 + G.button(cv, t, bx, y0, 0, 54, 'Run tests', () => this.runTests(), { key: 'trun' });
        bx += 16 + G.button(cv, t, bx, y0, 0, 54, 'Sound test', () => this.soundTest(), { key: 'tsound' });
        bx += 16 + G.button(cv, t, bx, y0, 0, 54, 'Video test', () => { this.page = 'Player'; this.videoTest(); }, { key: 'tvideo' });
        const st = this.status();
        const rows = [];
        rows.push(['Code: ' + st.code + '   Server: ' + (this.bridge.connected() ? 'connected' : 'not connected') + '   ' + (this.api.parked() === false ? 'Moving' : 'Parked'), 'dim']);
        if (st.note) rows.push([st.note, 'accent']);
        if (st.running) rows.push(['Running the self-test (' + st.step + ')...', 'accent']);
        ['Summary', 'Audio', 'Network'].forEach((p) => this.ST.summary(st.report, p).forEach((r) => rows.push(r)));
        const ly = y0 + 70, lh = 28, n = Math.floor((BOTTOM - ly) / lh);
        const L = [];
        rows.forEach((r) => wrap(cv, r[0], 1340, 20).forEach((s) => L.push([s, r[1]])));
        L.slice(this.testTop, this.testTop + n).forEach((l, i) => cv.text(l[0], 36, ly + i * lh + 20, 20, t[l[1]] || t.text, { font: 'label' }));
        this.pager(cv, t, ly, n * lh, L.length, n, (v) => { this.testTop = v; }, this.testTop, 'tests');
    }

    tab(i) { if (PAGES[i]) { this.page = PAGES[i]; this.edit = null; } this.kick(); }
    nextPage() { this.tab((PAGES.indexOf(this.page) + 1) % PAGES.length); }
}

module.exports = { App, PAGES };
