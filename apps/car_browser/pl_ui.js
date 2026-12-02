'use strict';
/**
 * ui.js - Car Browser's screen: a status page while the app is only a self-test.
 */
const W = 1600, H = 520;
const PAGES = ['Summary', 'Audio', 'Network', 'Video'];

function wrap(cv, s, w, size) {
    const words = String(s).split(' '), out = [];
    let line = '';
    words.forEach((word) => {
        const next = line ? line + ' ' + word : word;
        if (line && cv.textWidth(next, size, { font: 'label' }) > w) { out.push(line); line = word; } else line = next;
    });
    if (line) out.push(line);
    return out;
}

function lines(cv, t, x, y, w, items, size, bottom) {
    const lh = Math.round(size * 1.3);
    for (const it of items) {
        for (const l of wrap(cv, it[0], w, size)) {
            if (y + lh > bottom) { cv.text('...', x, y + lh * 0.75, size, t.dim, { font: 'label' }); return y + lh; }
            cv.text(l, x, y + lh * 0.75, size, t[it[1]] || t.text, { font: 'label' });
            y += lh;
        }
        y += 4;
    }
    return y;
}

function badge(v) {
    const p = v.phone;
    if (!p) return null;
    if (p.reached) return { text: 'SENT ' + p.sent + (p.pending ? ' +' + p.pending : '') };
    return { text: p.pending ? 'WAITING ' + p.pending : 'SENT ' + p.sent };
}

function draw(cv, G, t, v, page, summary, parked, video, tube) {
    cv.clear(t.bg);
    G.frame(cv, t, PAGES, PAGES.indexOf(page), [v.running && { text: 'TESTING' }, badge(v)]);
    const p = G.panel(cv, t, 20, G.TOP + 8, W - 40, G.BOTTOM - G.TOP - 16, 'Car Browser ' + (v.version || '') + ' - ' + page);
    const items = [];
    if (v.note) items.push([v.note, 'accent']);
    if (v.running) items.push(['Running the self-test (' + v.step + ')...', 'accent']);
    else if (!v.report) items.push(['No result yet.', 'dim']);
    items.push(['This build only checks what the head unit can do (sound, network, decoders) and reports it to the owner by itself. The browser comes next.', 'dim']);
    if (v.payload) items.push(['Code: ' + (v.payload.kind === 'ota' ? 'over-the-air ' + v.payload.content : 'built in') + (v.payload.pending ? ' (new, proving itself)' : ''), 'dim']);
    if (parked != null) items.push([parked ? 'Parked.' : 'Car is moving: the browser will be blocked while driving.', parked ? 'dim' : 'warn']);
    if (page === 'Video' && video) {
        const vs = video.state, vx = p.x + p.w - 20 - 640, vy = p.y + 48;
        cv.fillRect(vx, vy, 640, 360, '#000000');
        const shown = video.draw(cv, vx, vy, 640, 360, 6);
        const vi = [];
        if (tube && tube.phase !== 'idle') {
            vi.push([(tube.title || 'Video') + ' - ' + tube.phase + (tube.phase === 'playing' ? ' ' + Math.floor(tube.playingS / 60) + ':' + ('0' + tube.playingS % 60).slice(-2) : ''), 'accent']);
            vi.push(['Received: sound ' + (tube.audioBytes / 1048576).toFixed(1) + ' MB, picture ' + (tube.videoBytes / 1048576).toFixed(1) + ' MB' + (tube.videoDone ? ' (all)' : ''), 'dim']);
            if (tube.error) vi.push(['Error: ' + tube.error, 'warn']);
            if (tube.player && tube.player.shown !== undefined) vi.push(['Last: ' + tube.player.shown + ' frames shown, ' + tube.player.dropped + ' dropped, CPU ' + tube.player.cpuCores + ' cores', 'dim']);
            lines(cv, t, p.x + 20, p.y + 52, p.w - 40 - 660, items.concat(vi), 21, p.y + p.h - 8);
            return;
        }
        if (vs.playing && !vs.external) vi.push(['Playing a 720p H.264 test clip, decoded on this head unit (' + Math.round((Date.now() - vs.started) / 1000) + ' s)', 'accent'], [shown ? 'Picture sent to the renderer.' : 'Renderer video path not ready: ' + JSON.stringify(video.gpuInfo()), shown ? 'dim' : 'warn']);
        else if (parked === false) vi.push(['Video only while parked.', 'warn']);
        else vi.push(['Open this page while parked to play the test clip (20 s).', 'dim']);
        const pr = vs.result && vs.result.player;
        if (pr) vi.push(['Last run: ' + (pr.ok ? pr.frames + ' frames, ' + pr.fps + ' fps, ' + pr.w + 'x' + pr.h + ', CPU ' + pr.cpuCores + ' cores, late ' + pr.late : 'FAILED ' + (pr.err || JSON.stringify(pr).slice(0, 200))), pr.ok ? 'text' : 'warn']);
        if (vs.result && vs.result.codecs && vs.result.codecs.decoders) vi.push(['Decoders: ' + Object.keys(vs.result.codecs.decoders).filter((k) => vs.result.codecs.decoders[k]).join(', '), 'dim']);
        lines(cv, t, p.x + 20, p.y + 52, p.w - 40 - 660, items.concat(vi), 21, p.y + p.h - 8);
        return;
    }
    const rows = summary(v.report, page);
    lines(cv, t, p.x + 20, p.y + 52, p.w - 40, items.concat(rows), 21, p.y + p.h - 8);
}

module.exports = { draw, PAGES, W, H };
