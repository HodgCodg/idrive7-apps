'use strict';
/**
 * ui.js - Car Browser's screen: a status page while the app is only a self-test.
 */
const W = 1600, H = 520;
const PAGES = ['Summary', 'Audio', 'Network'];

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

function draw(cv, G, t, v, page, summary, parked) {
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
    const rows = summary(v.report, page);
    lines(cv, t, p.x + 20, p.y + 52, p.w - 40, items.concat(rows), 21, p.y + p.h - 8);
}

module.exports = { draw, PAGES, W, H };
