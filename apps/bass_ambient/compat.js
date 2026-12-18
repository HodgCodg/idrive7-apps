'use strict';
/**
 * compat.js - what Ambient config 2.8.18 takes from the newer idrive7-apps kit and this repository's kit (shared with
 * the other apps here, so not changed) does not have. Only the app's own code: the kit stays as it is.
 *   segment(cv, t, x, y, w, h, items)   a row of choices, items [{ label, run, on, key }] (the newer G.segment)
 */
const { withAlpha } = require('./kit/canvas');

function segment(cv, t, x, y, w, h, items) {
    if (!cv.own) return 0;
    const S = t.sel || t.accent, p = 4, iw = (w - 2 * p) / Math.max(1, items.length);
    const size = Math.min(20, Math.max(17, h * 0.46));
    cv.roundRect(x, y, w, h, 6, '#00000073');
    cv.strokeRoundRect(x, y, w, h, 6, 1, '#ffffff2e');
    items.forEach((it, i) => {
        const ix = x + p + i * iw, iy = y + p, ih = h - 2 * p;
        if (it.on) {
            cv.roundRect(ix, iy, iw, ih, 4, withAlpha(S, 0.42));
            cv.fillRect(ix + 8, iy + ih - 3, iw - 16, 2, S);
        } else if (i && !items[i - 1].on) cv.fillRect(ix, iy + 6, 1, ih - 12, withAlpha('#ffffff', 0.12));
        cv.text(String(it.label), ix + iw / 2, iy + ih / 2 + size * 0.36, size, it.on ? t.text : t.dim, { align: 'center' });
        if (it.run && cv.target) cv.target(ix, iy, iw, ih, it.run, it.key || it.label, 4);
    });
    return w;
}

module.exports = { segment };
