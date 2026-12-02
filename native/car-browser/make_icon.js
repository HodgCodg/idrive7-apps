'use strict';
// node native/car-browser/make_icon.js  ->  apps/car_browser/icon.png (140x140, HMI style: white line art, one red accent)
const path = require('path'), fs = require('fs');
const { Canvas } = require(path.join(__dirname, '..', '..', 'kit', 'runtime', 'canvas'));
const W = '#ffffff', A = '#e1001a';
const c = new Canvas(140, 140);
const ell = (cx, cy, rx, ry, w) => {
    const pts = [];
    for (let a = 0; a <= 360; a += 3) pts.push([cx + Math.sin(a * Math.PI / 180) * rx, cy - Math.cos(a * Math.PI / 180) * ry]);
    c.polyline(pts, w, W);
};
const gx = 62, gy = 64, R = 46;
c.arc(gx, gy, R - 5, R, 0, 360, W);         // globe outline
ell(gx, gy, R * 0.42, R - 2.5, 4);          // meridian
c.line(gx, gy - R + 2, gx, gy + R - 2, 4, W);
c.line(gx - R + 2, gy, gx + R - 2, gy, 4, W);   // equator
const lat = (dy) => { const hw = Math.sqrt((R - 3) * (R - 3) - dy * dy); c.line(gx - hw, gy + dy, gx + hw, gy + dy, 4, W); };
lat(-24); lat(24);
// play badge bottom right: transparent gap ring, red disc, white triangle
const bx = 106, by = 106, gap = 31;
for (let y = 0; y < 140; y++) for (let x = 0; x < 140; x++) {
    const dd = Math.hypot(x + 0.5 - bx, y + 0.5 - by);
    if (dd < gap) c.d[(y * 140 + x) * 4 + 3] = 0;
    else if (dd < gap + 1) c.d[(y * 140 + x) * 4 + 3] = Math.round(c.d[(y * 140 + x) * 4 + 3] * (dd - gap));
}
c.arc(bx, by, 0, 26, 0, 360, A);
c.convex([[bx - 8, by - 13], [bx + 14, by], [bx - 8, by + 13]], W);
fs.writeFileSync(path.join(__dirname, '..', '..', 'apps', 'car_browser', 'icon.png'), c.png());
// preview on the HMI's dark background, for eyeballing
const p = new Canvas(140, 140); p.clear('#10151c'); p.blit(c, 0, 0);
fs.writeFileSync(process.env.ICON_PREVIEW || '/dev/null', p.png());
console.log('icon written');
