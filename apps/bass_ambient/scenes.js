'use strict';
/**
 * scenes.js - what each light shows at a moment. Pure: a scene and a light in, { rgb, bright } out.
 *
 * A scene: { kind, upper: { rgb, bright }, lower: { rgb, bright }, speed }
 *   solid      upper and lower lights each their own color (the same color for both: one color)
 *   breathing  the color slowly brighter and dimmer
 *   rainbow    the whole cabin through every color
 *   fade       slowly from the upper color to the lower one and back
 *   wave       a band of color rolling from one side of the cabin to the other (bus by bus)
 *   welcome    a sweep of the color from the dash to the rear, once (then solid)
 *   pulse      red for 1.5 s, then the color (Sport)
 *   bass       the whole cabin in the upper (glow) color, brighter with the bass of what is playing (bass.js,
 *              setBass); on a kick the whole cabin flashes the lower (kick) color. One color for every light at a
 *              moment, so each update is one write per bus (lights.js: a write takes ~270 ms). Which write shows a
 *              kick is lights.js's choice (ctx.kick): each kick once on each bus, or ahead of it when the beat is
 *              steady (bass.js predicts it), so it lands on the beat.
 * speed: 1 slow, 2 normal, 3 fast.
 */
const KINDS = ['solid', 'breathing', 'rainbow', 'fade', 'wave', 'bass'];
const ONCE = { welcome: 2600, pulse: 2000 };
const NAMES = { solid: 'Solid', breathing: 'Breathing', rainbow: 'Rainbow', fade: 'Smooth fade', wave: 'Color wave', welcome: 'Welcome sweep', pulse: 'Sport pulse', bass: 'Bass' };
const PERIOD = { 1: 1.6, 2: 1, 3: 0.55 };      // x the base time of each animation

function hsv(h, s, v) {
    const f = (n) => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [Math.round(f(5) * 255), Math.round(f(3) * 255), Math.round(f(1) * 255)];
}
function hueOf(rgb) {
    const [r, g, b] = rgb.map((x) => x / 255), mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (!d) return 0;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
}
/** A hue picked on the ring: within 5 degrees of red, yellow, green, cyan, blue or magenta, exactly that one (a
 * finger is not that precise, and a little green in a red shows orange on the car's LEDs); others as they are. */
function snapHue(h) {
    const s = (Math.round(h / 60) * 60) % 360;
    return Math.abs(((h - s + 540) % 360) - 180) <= 5 ? s : (h + 360) % 360;
}
/** The < / > buttons: the next multiple of 15 degrees (d +-15), so red, green and blue come up exactly. */
const stepHue = (h, d) => ((Math.round((h + d) / 15) * 15) % 360 + 360) % 360;
const mix = (a, b, f) => a.map((x, i) => Math.round(x + (b[i] - x) * f));
const hex = (rgb) => '#' + rgb.map((x) => ('0' + Math.max(0, Math.min(255, x | 0)).toString(16)).slice(-2)).join('');

/** The time a once-only scene lasts (ms), 0 for one that runs on. */
const lasts = (scene) => ONCE[scene && scene.kind] || 0;
/** Whether a scene moves (the lights are written over and over). */
const moves = (scene) => !!scene && scene.kind !== 'solid';

/*
 * The decor lights (the strip under each door's accent, the dash decor, the console decor) are upper lights; with the
 * setting decorWith = 'lower' they go with the lower ones, as BMW's own menu has them (a G01: upper = the door lines,
 * lower = decor, footwells, pockets, #140).
 */
let decorLower = false;
function setDecor(v) { decorLower = v === 'lower'; }
const partOf = (light) => (light.part === 'upper' && decorLower && /\bdecor\b/i.test(light.name || '') ? 'lower' : light.part);

/** The Bass animation's level: a function giving { level: 0..1, beat: 0|1 } (bass.js), or null. */
let bassOf = null;
function setBass(fn) { bassOf = typeof fn === 'function' ? fn : null; }
// the dimmest the lights go between hits, by speed (Slow keeps more light, Fast the least). Car-tested 2026-12-18:
// the footwells' glow on the floor is not seen at 15% (the dash lines are), so no floor goes below 25%.
const BASS_FLOOR = { 1: 0.5, 2: 0.3, 3: 0.25 };
// how the level lifts the lights between kicks: level ** curve. 0.1.8 was linear, and steady bass (level 0.6-1 for
// most of a song) kept the lights near full, so a kick hardly showed (operator 2026-12-19: "not aggressive enough").
// A steeper curve leaves the lights at the floor until the bass really peaks.
const BASS_CURVE = { 1: 2, 2: 4, 3: 8 };

/** What a light shows: the scene, the light ({ part, name, y }), t ms since the scene started; ctx (bass): { kick }. */
function lightAt(scene, light, t, ctx) {
    const own = scene[partOf(light) === 'upper' ? 'upper' : 'lower'] || scene.upper;
    const base = scene.upper, k = PERIOD[scene.speed] || 1;
    switch (scene.kind) {
    case 'breathing': {
        const f = 0.5 - 0.5 * Math.cos(2 * Math.PI * t / (4000 * k));
        return { rgb: own.rgb, bright: Math.round(own.bright * (0.12 + 0.88 * f)) };
    }
    case 'rainbow':
        return { rgb: hsv((t / (12000 * k) * 360) % 360, 1, 1), bright: base.bright };
    case 'fade': {
        const f = 0.5 - 0.5 * Math.cos(2 * Math.PI * t / (8000 * k));
        return { rgb: mix(scene.upper.rgb, scene.lower.rgb, f), bright: Math.round(scene.upper.bright + (scene.lower.bright - scene.upper.bright) * f) };
    }
    case 'wave': {
        // the base color's hue, a band 120 degrees wide rolling from one LIN bus to the other (on a G20 the passenger's
        // doors, then the dash and the driver's doors): every light of a bus one color, so a frame is one write a bus
        // (NAD 0) and the wave stays smooth; a light without a bus (the picture's) by where it sits, front to rear
        const at = typeof light.bus === 'number' ? light.bus * 0.25 : light.y;
        const h = hueOf(base.rgb) + 60 * Math.sin(2 * Math.PI * (t / (5000 * k) - at));
        return { rgb: hsv((h + 360) % 360, 1, 1), bright: base.bright };
    }
    case 'welcome': {
        // the lights come on from the dash to the rear
        const front = t / ONCE.welcome * 1.4 - 0.2, f = Math.max(0, Math.min(1, (front - light.y) / 0.2));
        return { rgb: own.rgb, bright: Math.round(own.bright * f) };
    }
    case 'bass': {
        const b = (bassOf && bassOf()) || { level: 0, beat: 0 }, lv = Math.max(0, Math.min(1, +b.level || 0));
        // no music to follow (nothing playing, a pause): a steady glow, every light at its brightness
        if (b.live === false) return { rgb: base.rgb, bright: base.bright };
        const floor = BASS_FLOOR[scene.speed] != null ? BASS_FLOOR[scene.speed] : BASS_FLOOR[2];
        const kick = ctx && ctx.kick !== undefined ? !!ctx.kick : !!b.beat;
        if (kick) return { rgb: (scene.lower || base).rgb, bright: Math.max(base.bright, (scene.lower || base).bright) };
        const curve = BASS_CURVE[scene.speed] != null ? BASS_CURVE[scene.speed] : BASS_CURVE[2];
        return { rgb: base.rgb, bright: Math.round(base.bright * (floor + (1 - floor) * Math.pow(lv, curve))) };
    }
    case 'pulse': {
        // one long red: the lights are written one after the other, quick flashes would never reach them all
        return t < 1500 ? { rgb: [255, 0, 0], bright: 100 } : own;
    }
    default:
        return own;
    }
}

module.exports = { KINDS, NAMES, lightAt, setBass, BASS_FLOOR, BASS_CURVE, setDecor, partOf, lasts, moves, hsv, hueOf, snapHue, stepHue, hex, mix };
