'use strict';
/**
 * bench.js - where a light write's time goes, measured on the car (remote.js POST /ba/bench).
 *
 * The lights' own writing is held meanwhile (lights.hold). Every write is the color the bus shows now (NAD 0: every
 * light of the bus), so nothing visible changes unless the lights of a bus differ (then they show one of them for
 * a moment; the lights are written again afterwards).
 *   seq   one write at a time, buses in turn: how long until the transport takes it (send) and until the body
 *         module answers (reply)
 *   pair  two writes in flight: bus 1 then bus 2 at once, without waiting for the first answer. Does the transport
 *         take the second (its verdict), do both get an answer, and how long does the pair take
 *   same  the same twice in flight on one bus
 * Node 8 syntax.
 */
const { BUSES, writeFrame } = require('./lin');

const hr = () => { const t = process.hrtime(); return t[0] * 1e3 + t[1] / 1e6; };
const r1 = (x) => Math.round(x * 10) / 10;
const stats = (a) => {
    const t = a.filter((x) => x != null).sort((x, y) => x - y);
    if (!t.length) return { n: 0 };
    return { n: t.length, mean: r1(t.reduce((s, x) => s + x, 0) / t.length), min: r1(t[0]), p50: r1(t[t.length >> 1]), max: r1(t[t.length - 1]) };
};

async function bench(lights, n, log) {
    const diag = lights.diag, bdc = lights.bdc;
    const buses = BUSES.map((b, i) => i).filter((bus) => lights.lights.some((l) => l.bus === bus));
    if (!buses.length) return { error: 'no lights' };
    const frameOf = (bus) => {
        const l = lights.lights.find((x) => x.bus === bus);
        const had = lights._last.get(l) || lights.at(l) || { rgb: l.rgb || [120, 60, 255], bright: l.bright || 50 };
        return writeFrame(bus, 0, had.rgb, had.bright, 5);
    };
    // every answer from the body module to a 2E, by its identifier, with when it came
    const got = [];
    const onFrame = (f) => { if (f.ecu === bdc && (f.uds[0] === 0x6e || (f.uds[0] === 0x7f && f.uds[1] === 0x2e))) got.push({ t: hr(), uds: Array.prototype.slice.call(f.uds, 0, 4) }); };
    const wait = (pred, ms) => new Promise((res) => {
        const end = hr() + ms;
        const tick = () => { const g = got.find(pred); if (g || hr() > end) return res(g || null); setTimeout(tick, 2); };
        tick();
    });
    const isFor = (frame, after) => (g) => g.t >= after && !g.used && ((g.uds[0] === 0x6e && g.uds[1] === frame[0] && g.uds[2] === frame[1]) || g.uds[0] === 0x7f);
    const quiet = diag.quiet; diag.quiet = true;
    diag.on('frame', onFrame);
    await lights.hold('bench', true);
    const out = { n, bdc, buses, seq: [], pair: [], same: [] };
    try {
        await new Promise((res) => setTimeout(res, 300));
        for (let i = 0; i < n; i++) {
            const f = frameOf(buses[i % buses.length]);
            const t0 = hr();
            const v = await diag.send(bdc, 0x2e, f, { maxRetries: 0 });
            const t1 = hr();
            const g = await wait(isFor(f, t0), 1500);
            if (g) g.used = true;
            out.seq.push({ send: r1(t1 - t0), reply: g ? r1(g.t - t0) : null, verdict: v, uds: g ? g.uds : null });
        }
        const two = async (fa, fb) => {
            const t0 = hr();
            const va = await diag.send(bdc, 0x2e, fa, { maxRetries: 0 });
            const t1 = hr();
            const vb = await diag.send(bdc, 0x2e, fb, { maxRetries: 0 });
            const t2 = hr();
            const ga = await wait(isFor(fa, t0), 1500); if (ga) ga.used = true;
            const gb = await wait(isFor(fb, t0), 1500); if (gb) gb.used = true;
            return { sendA: r1(t1 - t0), sendB: r1(t2 - t0), verdictA: va, verdictB: vb, replyA: ga ? r1(ga.t - t0) : null, replyB: gb ? r1(gb.t - t0) : null,
                udsA: ga ? ga.uds : null, udsB: gb ? gb.uds : null };
        };
        if (buses.length > 1) for (let i = 0; i < Math.max(2, n >> 2); i++) { out.pair.push(await two(frameOf(buses[0]), frameOf(buses[1]))); await new Promise((res) => setTimeout(res, 100)); }
        for (let i = 0; i < 2; i++) { out.same.push(await two(frameOf(buses[0]), frameOf(buses[0]))); await new Promise((res) => setTimeout(res, 100)); }
    } catch (e) {
        out.error = String(e && e.message || e);
    } finally {
        diag.removeListener('frame', onFrame);
        diag.quiet = quiet;
        lights._last.clear();                 // written again from scratch: the bench may have left a bus one color
        lights.hold('bench', false);
    }
    out.summary = {
        seqSend: stats(out.seq.map((x) => x.send)), seqReply: stats(out.seq.map((x) => x.reply)),
        pairTook: stats(out.pair.map((x) => Math.max(x.replyA || 0, x.replyB || 0) || null)),
        pairBothAnswered: out.pair.filter((x) => x.udsA && x.udsB && x.udsA[0] === 0x6e && x.udsB[0] === 0x6e).length + '/' + out.pair.length,
        sameBothAnswered: out.same.filter((x) => x.udsA && x.udsB && x.udsA[0] === 0x6e && x.udsB[0] === 0x6e).length + '/' + out.same.length,
    };
    if (log) log.info('bench: ' + JSON.stringify(out.summary));
    return out;
}

module.exports = { bench };
