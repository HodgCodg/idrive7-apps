'use strict';
/**
 * pl_app.js - Car Browser beta: YouTube (search, play on the head unit), Web (pages as text with links, through the
 * owner's server as a proxy), Player (the video, full page), Tests (the self-tests). Everything is drawn as tap
 * targets: touch and the iDrive controller both work. Parked only for YouTube, Web and Player.
 */
const W = 1600, TOP = 44, BOTTOM = 512;
const H = 520, PAGE_Y = 100;   // the live page fills the app below its address bar: 1600 x 420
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
        this.text = { yt: '', web: '', page: '' };
        this.yt = { results: [], busy: false, error: null, top: 0, q: '' };
        this.web = { doc: null, lines: null, top: 0, busy: false, error: null, history: [] };
        this.testTop = 0;
        if (this.live) this.live.onEdit = () => { this.edit = 'page'; this.text.page = ''; this.kick(); };   // a text field on the page was tapped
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
        this.yt.error = null; this.yt.starting = item.title; this.ctlUntil = Date.now() + 5000; this.kick();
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
        if (this.live && this.live.installed()) { this.edit = null; this.live.open(target, W, H - PAGE_Y); return this.kick(); }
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
        if (this.page === 'Player') return this.drawPlayer(cv, t, tube);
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
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Delete', () => { if (key === 'page' && !this.text.page) this.live.key('Backspace'); this.text[key] = this.text[key].slice(0, -1); this.kick(); }, { key: 'kdel' });
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Clear', () => { this.text[key] = ''; this.kick(); }, { key: 'kclr' });
        if (key === 'web') bx += 12 + G.button(cv, t, bx, by, 160, 54, '.com', () => { this.text[key] += '.com'; this.kick(); }, { key: 'kcom' });
        if (key === 'page') bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Type', () => { this.live.type(this.text.page); this.edit = null; this.kick(); }, { key: 'ktype' });
        bx += 12 + G.button(cv, t, bx, by, 200, 54, 'Close', () => { this.edit = null; this.kick(); }, { key: 'kclose' });
        const go = key === 'yt' ? () => this.ytSearch() : key === 'page' ? () => { this.live.type(this.text.page); this.live.key('Enter'); this.edit = null; this.kick(); } : () => this.webOpen(this.text.web.trim(), true);
        G.button(cv, t, W - 24 - 300, by, 300, 54, key === 'yt' ? 'Search' : key === 'page' ? 'Type + Enter' : 'Go', go, { key: 'kgo', color: t.cold || t.accent });
    }

    drawYouTube(cv, t) {
        const G = this.G, y0 = TOP + 10;
        this.field(cv, t, 20, y0, 920, 54, 'yt', 'Search YouTube');
        // YouTube's own TV interface in the live browser (the Web tab)
        if (this.live && this.live.installed()) G.button(cv, t, 956, y0, 230, 54, 'YouTube TV', () => this.openTv(), { key: 'yttv', color: t.cold || t.accent });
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
        if (this.live && this.live.s.on) return this.drawLive(cv, t);
        const G = this.G, y0 = TOP + 10, size = 22, lh = 30;
        if (this.live && this.live.s.error) cv.text(clip(cv, this.live.s.error, 1500, 18, 'label'), 24, BOTTOM - 4, 18, t.warn, { font: 'label' });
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

    /** the player: the picture fills the app's area; a tap shows the controls (they stay while paused) */
    drawPlayer(cv, t, tube) {
        const G = this.G, vs = this.video.state, now = Date.now();
        const y0 = cv.chrome ? 0 : TOP, H = cv.h || 520, ah = H - y0;
        cv.fillRect(0, y0, W, ah, '#000000');
        const vh = ah, vw = Math.min(W, Math.round(vh * 16 / 9)), vx = Math.round((W - vw) / 2);
        const active = this.tube.active();
        // the frame file holds the web page while the browser runs: not a video
        const webOwns = !active && !!(this.live && this.live.s.on);
        const shown = webOwns ? false : this.video.draw(cv, vx, y0, vw, vh, 0);
        const paused = tube.phase === 'paused', busy = tube.phase === 'seeking' || tube.phase === 'starting' || tube.phase === 'receiving';
        // a tap anywhere on the picture toggles the controls: registered LAST (the kit takes the first target a tap is in)
        const toggle = () => cv.target(0, y0, W, ah, () => { this.ctlUntil = this.ctlUntil > Date.now() ? 0 : Date.now() + 4000; this.kick(); }, 'video');
        if (!active && (!vs.playing || webOwns)) {
            cv.text(tube.phase && tube.phase !== 'idle' ? tube.phase : 'Nothing playing. Pick a video on the YouTube tab.', W / 2, y0 + ah / 2, 26, t.dim, { align: 'center', font: 'label' });
            if (tube.error) cv.text(clip(cv, 'Error: ' + tube.error, W - 80, 20, 'label'), W / 2, y0 + ah / 2 + 40, 20, t.warn, { align: 'center', font: 'label' });
            return toggle();
        }
        if (busy) cv.text(tube.phase === 'seeking' ? 'Loading ' + dur(Math.floor((tube.posMs || 0) / 1000)) + '...' : 'Starting...', W / 2, y0 + 96, 24, '#ffffff', { align: 'center', font: 'bold' });
        if (vs.playing && !shown && this.api.parked() === false && !(this.video.ruleOff && this.video.ruleOff())) cv.text('Picture hidden while driving. Sound continues.', W / 2, y0 + ah / 2, 24, t.warn, { align: 'center', font: 'label' });
        const show = paused || busy || this.ctlUntil > now || !active;
        if (show) {
            // the controls: title on top; scrub bar, buttons and times at the bottom
            cv.fillRect(0, y0, W, 56, '#000000a0');
            cv.text(clip(cv, tube.title || 'Video', W - 260, 24, 'bold'), 24, y0 + 36, 24, '#ffffff', { font: 'bold' });
            G.button(cv, t, W - 200, y0 + 6, 180, 44, 'Close', () => { this.tube.stop('closed by you'); this.page = 'YouTube'; this.kick(); }, { key: 'pclose' });
            const by = H - 132;
            cv.fillRect(0, by, W, H - by, '#000000a8');
            const durMs = tube.durMs || 0, pos = Math.max(0, Math.min(durMs || Infinity, tube.posMs || 0));
            const bx = 40, bw = W - 80, barY = by + 30;
            cv.roundRect(bx, barY - 4, bw, 8, 4, '#ffffff40');
            if (durMs > 0) {
                const fx = bx + Math.round(bw * pos / durMs);
                cv.roundRect(bx, barY - 4, Math.max(8, fx - bx), 8, 4, t.accent);
                cv.roundRect(fx - 10, barY - 10, 20, 20, 10, '#ffffff');
                // tap the bar anywhere: 80 slices, each a scrub point
                const n = 80;
                for (let i = 0; i < n; i++) {
                    const sx = bx + Math.round(bw * i / n), sw = Math.round(bw / n) + 1;
                    cv.target(sx, barY - 26, sw, 52, () => { this.ctlUntil = Date.now() + 4000; this.tube.seek(durMs * (i + 0.5) / n); }, 'scrub' + i);
                }
            }
            const ty = by + 92;
            cv.text(dur(Math.floor(pos / 1000)) + (durMs ? ' / ' + dur(Math.floor(durMs / 1000)) : ''), bx, ty + 8, 24, '#ffffff', { font: 'label' });
            const cx = W / 2;
            G.button(cv, t, cx - 290, ty - 28, 170, 56, '-10 s', () => { this.ctlUntil = Date.now() + 4000; this.tube.seek((tube.posMs || 0) - 10000); }, { key: 'pback' });
            G.button(cv, t, cx - 100, ty - 28, 200, 56, paused ? 'Play' : 'Pause', () => { this.ctlUntil = Date.now() + 4000; if (paused) this.tube.resume(); else this.tube.pause(); }, { key: 'pplay', color: t.cold || t.accent });
            G.button(cv, t, cx + 120, ty - 28, 170, 56, '+10 s', () => { this.ctlUntil = Date.now() + 4000; this.tube.seek((tube.posMs || 0) + 10000); }, { key: 'pfwd' });
            if (tube.error) cv.text(clip(cv, tube.error, 520, 18, 'label'), W - 40, ty + 8, 18, t.warn, { align: 'right', font: 'label' });
        }
        toggle();
        // the renderer hides an app that has not sent anything for 3 s: this pixel changes every second
        cv.fillRect(W - 2, H - 2, 1, 1, (Math.floor(now / 1000) % 2) ? '#010101' : '#000000');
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

    tab(i) {
        if (PAGES[i]) {
            const was = this.page; this.page = PAGES[i]; this.edit = null;
            if (this.live && was === 'Web' && this.page !== 'Web') this.live.leave();
            if (this.live && this.page === 'Web') { this.live.stay(); if (!this.live.s.on && this.live.installed() && !this.tube.active()) this.live.open(this.live.s.url || '', W, H - PAGE_Y); }
        }
        this.kick();
    }
    /** YouTube TV, the live TV service (tv.youtube.com), in the live browser on the Web tab */
    openTv() { this.live.open('https://tv.youtube.com/', W, H - PAGE_Y); this.tab(1); }
    /** a tap on none of the app's buttons: on the live page, a click there */
    onTap(x, y) { if (this.page === 'Web' && !this.edit && this.live && this.live.s.on && y >= PAGE_Y) this.live.tap(x, y - PAGE_Y); }
    /** a drag: the live page scrolls with the finger */
    onScroll(dy) { return this.page === 'Web' && !this.edit && !!this.live && this.live.s.on && this.live.scroll(dy); }
    /** the live page: an address bar, then Chrome's picture of the page */
    drawLive(cv, t) {
        const G = this.G, L = this.live.s, y = TOP + 4, h = 48;
        cv.roundRect(16, y, 680, h, 10, '#ffffff14');
        const shown = L.title && L.title !== L.url && !/^about:/.test(L.title) ? L.title + '  -  ' + L.url.replace(/^https?:\/\//, '') : L.url;
        cv.text(clip(cv, (L.loading ? 'Loading...  ' : '') + (shown || 'Starting the browser...'), 650, 20, 'label'), 30, y + 31, 20, t.text, { font: 'label' });
        cv.target(16, y, 680, h, () => { this.text.web = L.url || ''; this.edit = 'web'; this.kick(); }, 'lurl');
        G.button(cv, t, 708, y, 210, h, 'YouTube TV', () => this.openTv(), { key: 'ltv', color: t.cold || t.accent });
        G.button(cv, t, 930, y, 150, h, 'Back', () => this.live.cmd('back'), { key: 'lback' });
        G.button(cv, t, 1092, y, 170, h, L.loading ? 'Stop' : 'Reload', () => this.live.cmd(L.loading ? 'stopload' : 'reload'), { key: 'lreload' });
        G.button(cv, t, 1274, y, 150, h, 'Exit', () => { this.live.close('closed by you'); this.kick(); }, { key: 'lexit' });
        cv.text(L.memMB ? L.memMB + ' MB' : '', W - 20, y + 31, 16, t.dim, { align: 'right', font: 'label' });
        cv.fillRect(0, PAGE_Y, W, H - PAGE_Y, '#ffffff');
        if (L.starting) cv.text('Starting the browser...', W / 2, PAGE_Y + 160, 26, '#404040', { align: 'center', font: 'label' });
        this.video.draw(cv, 0, PAGE_Y, W, H - PAGE_Y, 0);
        cv.scroll = true;   // a drag anywhere scrolls the page (onScroll)
        // the renderer hides an app that has not sent anything for 3 s: this pixel changes every second
        cv.fillRect(W - 2, 2, 1, 1, (Math.floor(Date.now() / 1000) % 2) ? '#010101' : '#000000');
    }
    nextPage() { this.tab((PAGES.indexOf(this.page) + 1) % PAGES.length); }
}

module.exports = { App, PAGES };
