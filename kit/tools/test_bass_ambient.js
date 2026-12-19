'use strict';
// Bass Ambient (apps/bass_ambient): the Bass scene follows the level, flashes the lower color on a kick; bass.js routes
// the playing media source to the song-recognition sink, reads the tap's socket, undoes a route that took the music
// off the speakers, and disconnects only its own connection. Node 8 syntax.
//   node kit/tools/test_bass_ambient.js
const path = require('path'), net = require('net'), fs = require('fs'), os = require('os');
const A = path.join(__dirname, '..', '..', 'apps', 'bass_ambient');
const S = require(path.join(A, 'scenes'));
const { Bass } = require(path.join(A, 'bass'));
let fails = 0, checks = 0;
const ok = (c, msg) => { checks++; if (!c) { fails++; console.log('FAIL ' + msg); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = { info() {}, warn() {} };

// the scene
const scene = { kind: 'bass', speed: 2, upper: { rgb: [0, 0, 255], bright: 100 }, lower: { rgb: [255, 0, 0], bright: 80 } };
const up = { part: 'upper', name: 'Dash line center', y: 0.15 }, low = { part: 'lower', name: 'Footwell driver front', y: 0.2 };
let b = { level: 0, beat: 0 };
S.setBass(() => b);
ok(S.KINDS.indexOf('bass') >= 0 && S.moves(scene) && S.NAMES.bass === 'Bass', 'bass is a moving kind with a name');
ok(S.lightAt(scene, up, 0).bright === 30, 'silence: the floor (30% at Normal)');
b = { level: 0, beat: 0, live: false };
ok(S.lightAt(scene, up, 0).bright === 100 && S.lightAt(scene, low, 0).bright === 100, 'no music: a steady glow at full brightness, the footwells too');
b = { level: 0, beat: 0 };
ok(Object.keys(S.BASS_FLOOR).every((k) => S.BASS_FLOOR[k] >= 0.25), 'no floor under 25% (the footwells are not seen at 15%)');
// steady bass no longer holds the lights near full (0.1.8: level 0.7 gave 82% at Normal, a kick 100%)
b = { level: 0.7, beat: 0 };
ok(S.lightAt(scene, up, 0).bright <= 55, 'steady bass (0.7) at Normal stays near the floor: ' + S.lightAt(scene, up, 0).bright);
ok(S.lightAt(Object.assign({}, scene, { speed: 3 }), up, 0).bright <= 35, 'steady bass (0.7) at Punchy stays at the floor: ' + S.lightAt(Object.assign({}, scene, { speed: 3 }), up, 0).bright);
ok(S.lightAt(Object.assign({}, scene, { speed: 1 }), up, 0).bright > S.lightAt(scene, up, 0).bright, 'Gentle keeps more light than Normal on the same bass');
b = { level: 1, beat: 0 };
ok(S.lightAt(scene, up, 0).bright === 100 && String(S.lightAt(scene, low, 0).rgb) === '0,0,255' && S.lightAt(scene, low, 0).bright === 100, 'full bass: every light the glow color, full');
ok(String(S.lightAt(scene, up, 0, { kick: true }).rgb) === '255,0,0' && String(S.lightAt(scene, low, 0, { kick: false }).rgb) === '0,0,255', 'the kick as lights.js hands it in');
b = { level: 0.5, beat: 1 };
ok(String(S.lightAt(scene, up, 0).rgb) === '255,0,0' && String(S.lightAt(scene, low, 0).rgb) === '255,0,0', 'a kick: the upper lights take the lower color');
b = { level: 0.5, beat: 0 };
ok(String(S.lightAt(scene, up, 0).rgb) === '0,0,255', 'no kick: the upper color');
ok(S.lightAt(Object.assign({}, scene, { speed: 3 }), up, 0).bright < S.lightAt(Object.assign({}, scene, { speed: 1 }), up, 0).bright, 'Fast goes darker between hits than Slow');
S.setBass(null);
ok(S.lightAt(scene, up, 0).bright === 30, 'no level source: the floor');

// a jump in the level is a kick even when the tap does not flag one; a steady level is not; no double kick on one hit
{
    let t = 1000;
    const bb = new Bass({ signals: {}, log, now: () => t });
    const feed = (v, beat) => { bb._line('L ' + v + ' ' + (beat ? 1 : 0) + ' -20 -10'); };
    feed(0.7, 0); t += 20; feed(0.72, 0); t += 20; feed(0.69, 0);
    ok(!bb.beat(), 'a steady level: no kick');
    t += 20; feed(0.25, 0); t += 20; feed(0.9, 0);
    ok(bb.beat() === 1 && (bb._seq || 0) === 1, 'a jump 0.25 -> 0.9 within 100 ms: a kick');
    t += 20; feed(0.3, 0); t += 20; feed(0.95, 0);
    ok((bb._seq || 0) === 1, 'a second jump 40 ms later: the same hit, not another kick');
    t += 300; feed(0.2, 0); t += 20; feed(0.3, 1);
    ok((bb._seq || 0) === 2, "the tap's own beat still counts");
}

// a fake audio manager
function manager(o) {
    const st = { conns: [{ mainConnectionID: 7, sourceID: 266, sinkID: 1024, connectionState: 'CS_CONNECTED' }], next: 100, calls: [] };
    const sources = [{ sourceID: 266, sourceClassID: 1 }, { sourceID: 275, sourceClassID: 2 }, { sourceID: 1, sourceClassID: 1 }];
    const signals = {
        proxy: async () => ({}),
        call: async (p, m, a) => {
            st.calls.push([m, a]);
            if (o.slow) await new Promise((r) => setTimeout(r, o.slow));
            if (m === 'getListMainConnections') return { listConnections: st.conns.slice() };
            if (m === 'getListMainSources') return { listMainSources: sources };
            if (m === 'connect') {
                const id = st.next++;
                if (o.moves && a.sinkID === 256) st.conns = st.conns.filter((c) => c.sourceID !== a.sourceID);
                if (o.ghost && a.sinkID === 256) return { mainConnectionID: st.next++, amError: 'E_OK' };   // accepted, never made (CarPlay on the car)
                st.conns.push({ mainConnectionID: id, sourceID: a.sourceID, sinkID: a.sinkID, connectionState: 'CS_CONNECTED' });
                return { mainConnectionID: id, amError: 'E_OK' };
            }
            if (m === 'disconnect') { st.conns = st.conns.filter((c) => c.mainConnectionID !== a.mainConnectionID); return { amError: 'E_OK' }; }
            throw new Error('unknown ' + m);
        },
    };
    return { st, signals, sources };
}

(async () => {
    const sock = path.join(os.tmpdir(), 'bass-test-' + process.pid + '.sock');
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    let client = null;
    let oldTool = false;   // bass-tap 0.1: never says how it hears
    let hello = 'M pcm smartx:FingerPrintSink_CF_48_STEREO\n';   // 0.2: how it hears, at once
    const srv = net.createServer((c) => { client = c; if (!oldTool) c.write(hello); }).listen(sock);
    await wait(50);

    // shares: CarPlay media (266) on the front sink gets a second route to 256
    const m = manager({});
    const bass = new Bass({ signals: m.signals, log, sock });
    bass.start();
    await wait(900);
    ok(m.st.conns.some((c) => c.sourceID === 266 && c.sinkID === 256), 'the playing media source routed to the tap sink');
    ok(m.st.conns.some((c) => c.mainConnectionID === 7), 'the speakers\' route untouched');
    ok(!!client, 'connected to the tap socket');
    client.write('L 0.800 1 -12.0 -6.0\n');
    await wait(30);
    ok(bass.state === 'live' && Math.abs(bass.level() - 0.8) < 1e-9 && bass.beat() === 1, 'a level line: live, level and kick');
    await wait(450);
    ok(bass.level() === 0 && bass.beat() === 0, 'nothing for 400 ms: the level falls to 0');
    client.write('L 0.000 0 -90.0 -95.0\n');
    await wait(30);
    ok(bass.state === 'live', 'a short gap below -70 dB: still live');
    await wait(1550);
    client.write('L 0.000 0 -90.0 -95.0\n');
    await wait(30);
    ok(bass.state === 'silent', 'full band below -70 dB for 1.5 s: silent');
    client.write('E open smartx:FingerPrintSink: Device busy\n');
    await wait(30);
    ok(bass.state === 'error' && /busy/.test(bass.why), 'an E line: error with the reason');
    await bass.stop();
    ok(!m.st.conns.some((c) => c.sinkID === 256) && m.st.conns.some((c) => c.mainConnectionID === 7), 'stop: only our route taken away');
    ok(bass.state === 'off', 'stopped');

    // refuses: a car that MOVES the source to the tap gets the speakers back at once, and is not tried again
    const m2 = manager({ moves: true });
    const b2 = new Bass({ signals: m2.signals, log, sock });
    b2.start();
    await wait(1200);
    ok(b2.state === 'refused', 'moved instead of shared: refused');
    ok(m2.st.conns.some((c) => c.sourceID === 266 && c.sinkID === 1024), 'the music is back on the speakers');
    ok(!m2.st.conns.some((c) => c.sinkID === 256), 'no route to the tap left');
    const n = m2.st.calls.filter((c) => c[0] === 'connect' && c[1].sinkID === 256).length;
    await b2._route();
    ok(m2.st.calls.filter((c) => c[0] === 'connect' && c[1].sinkID === 256).length === n, 'the same source not routed again');
    await b2.stop();

    // nothing playing from a media source (only navigation 275 on the speakers)
    const m3 = manager({});
    m3.st.conns = [{ mainConnectionID: 9, sourceID: 275, sinkID: 1, connectionState: 'CS_CONNECTED' }];
    const b3 = new Bass({ signals: m3.signals, log, sock });
    b3.start();
    await wait(300);
    ok(b3.state === 'no-music' && b3.why === '275>1' && !m3.st.calls.some((c) => c[0] === 'connect'), 'no media source: nothing routed');
    await b3.stop();

    // no tool: the socket missing
    const b4 = new Bass({ signals: manager({}).signals, log, sock: sock + '.none' });
    b4.start();
    await wait(900);
    ok(b4.state === 'no-tool', 'no socket: asks for the tool');
    await b4.stop();

    // accepted but never made (CarPlay to the song-recognition sink on the car): 'unshared', its id disconnected, not tried again
    const m6 = manager({ ghost: true });
    const b6 = new Bass({ signals: m6.signals, log, sock });
    b6.start();
    await wait(1500);
    ok(b6.state === 'unshared' && !b6._ours, 'accepted but never connected: unshared (' + b6.state + ')');
    ok(m6.st.calls.some((c) => c[0] === 'disconnect'), 'its connection id given back');
    const tries = m6.st.calls.filter((c) => c[0] === 'connect').length;
    await wait(3500);
    ok(m6.st.calls.filter((c) => c[0] === 'connect').length === tries && b6.state === 'unshared', 'not tried again for the same source');
    await b6.stop();

    // probe: another source to the tap, listened to, ALWAYS disconnected; refused while a voice source is connected
    const m7 = manager({});
    const b7 = new Bass({ signals: m7.signals, log, sock });
    const pr = await b7.probe(1, 600);
    ok(pr.made && pr.musicKept && pr.ok, 'probe: made, the music kept (' + JSON.stringify(pr).slice(0, 120) + ')');
    ok(!m7.st.conns.some((c) => c.sinkID === 256), 'probe: its connection taken away at the end');
    const m8 = manager({ moves: true });
    const pr8 = await new Bass({ signals: m8.signals, log, sock }).probe(266, 600);
    ok(!pr8.ok && /left the speakers/.test(pr8.why) && !m8.st.conns.some((c) => c.sinkID === 256), 'probe: a move undone at once');
    const m9 = manager({});
    m9.st.conns.push({ mainConnectionID: 50, sourceID: 275, sinkID: 1, connectionState: 'CS_CONNECTED' });
    m9.sources.push({ sourceID: 276, sourceClassID: 3 });
    m9.st.conns.push({ mainConnectionID: 51, sourceID: 276, sinkID: 1, connectionState: 'CS_CONNECTED' });
    const pr9 = await new Bass({ signals: m9.signals, log, sock }).probe(1, 600);
    ok(!pr9.ok && /call or voice/.test(pr9.why) && !m9.st.calls.some((c) => c[0] === 'connect'), 'probe: not while a call or voice source is on');

    // stopped while a route is on its way (seen on the car 2026-12-18): nothing left on the tap sink, 'off', and it starts again
    const m5 = manager({ slow: 150 });
    const b5 = new Bass({ signals: m5.signals, log, sock });
    b5.start();
    await wait(50);
    await b5.stop();
    await wait(900);
    ok(!m5.st.conns.some((c) => c.sinkID === 256), 'stopped mid-route: no connection left on the tap sink');
    ok(b5.state === 'off', 'stopped mid-route: off, not a late state (' + b5.state + ')');
    b5._set = Bass.prototype._set; b5._run = true; b5._set('error', 'x'); b5._run = false;
    await b5.stop();
    ok(b5.state === 'off', 'an error left after a stop: stop() makes it off again');
    b5.start();
    await wait(1200);
    ok(m5.st.conns.some((c) => c.sinkID === 256), 'and it routes again after that');
    await b5.stop();
    await wait(400);
    ok(!m5.st.conns.some((c) => c.sinkID === 256), 'its route taken away again');

    // bass-tap 0.1 (no M line): routed after the 2.5 s it is given to say
    oldTool = true;
    const m10 = manager({});
    const b10 = new Bass({ signals: m10.signals, log, sock });
    b10.start();
    await wait(1000);
    ok(!m10.st.calls.some((c) => c[0] === 'connect'), 'old tool: no route in the first second');
    await wait(3000);
    ok(m10.st.conns.some((c) => c.sinkID === 256), 'old tool: routed after the wait');
    await b10.stop();
    oldTool = false;

    // bass-tap 0.2 hearing the router's buffers (M shm): no route at all, levels straight to live
    const m11 = manager({});
    const b11 = new Bass({ signals: m11.signals, log, sock });
    hello = 'M shm smartx_CarPlayMain_CF_48_STEREO_p\n';
    b11.start();
    await wait(300);
    for (let i = 0; i < 10; i++) { client.write('L 0.800 1 -12.0 -10.0\n'); await wait(20); }
    ok(b11.state === 'live' && b11.tap().mode === 'shm' && b11.level() > 0.5, 'shm: live from the level lines (' + b11.state + ')');
    await wait(3500);
    ok(!m11.st.calls.some((c) => c[0] === 'connect'), 'shm: never a route');
    await b11.stop();

    srv.close(); try { fs.unlinkSync(sock); } catch (e) { /* gone */ }

    // ---- in sync: the tempo, and the writes (one per bus, worked out when each starts, each kick once a bus)
    let tnow = 0;
    const bk = new Bass({ signals: manager({}).signals, log, sock: '/nonexistent', now: () => tnow });
    for (const t of [0, 500, 1000, 1500, 2000]) { tnow = t; bk._at = t; bk._onKick(t); bk._beatAt = t; }
    tnow = 2100; bk._at = 2100;
    let kk = bk.kick();
    ok(Math.abs(kk.period - 500) < 1 && kk.next === 2500 && kk.seq === 5, 'a steady 120 BPM: the next kick predicted (' + JSON.stringify(kk) + ')');
    tnow = 2510; bk._at = 2510; bk._onKick(2510); bk._beatAt = 2510;
    ok(bk.sync().n >= 1 && bk.sync().abs === 10, 'how far the prediction was off is kept (' + JSON.stringify(bk.sync()) + ')');
    for (const t of [2700, 3400, 3500]) { tnow = t; bk._at = t; bk._onKick(t); bk._beatAt = t; }
    tnow = 3550; bk._at = 3550;
    ok(bk.kick().next === null, 'an unsteady beat: no prediction');

    const { Lights } = require(path.join(A, 'lights'));
    const L = require(path.join(A, 'lin'));
    const BUS = [[0x0f, 0x0c], [0x15, 0x01, 0x05]];
    const wrote = [];
    const fdiag = { physical: async (target, sid, data) => {
        await wait(30);
        if (target !== L.BDC) return null;
        const bus = data[0] === 0xda ? 0 : 1;
        if (sid === 0x22) { const r = [0x62].concat(data); for (let i = 0; i < 26; i++) r.push.apply(r, BUS[bus][i] ? [BUS[bus][i], 0, 0, 0, 100, 0, 0, 0, 0, 0] : [0xff, 0xff, 0xff, 0xff, 0x7f, 3, 7, 7, 7, 7]); return r.concat([2]); }
        wrote.push({ t: Date.now(), bus, nad: data[2], rgb: data.slice(5, 8).join() });
        return [0x6e, data[0], data[1]];
    } };
    const li = new Lights({ diag: fdiag, log });
    await li.find();
    let ks = { seq: 0, at: -1e9, next: null, period: 0 };
    li.kickSrc = () => ks;
    let lvl = 0;
    const lvTimer = setInterval(() => { lvl = (lvl + 0.13) % 1; }, 20);      // the bass moving: every write new
    S.setBass(() => ({ level: lvl, beat: 0 }));
    li.show(scene);
    await wait(400);
    ok(wrote.length >= 6 && wrote.every((w) => w.nad === 0), 'bass: one write a bus (NAD 0), never a light on its own (' + wrote.length + ')');
    ok(wrote.slice(0, 6).every((w, i) => i === 0 || w.bus !== wrote[i - 1].bus), 'the buses in turn');
    ok(li.writeMs.n >= 6 && li.writeMs.p50 >= 28 && li.latency >= 25, 'each write timed (' + JSON.stringify(li.writeMs) + ')');
    wrote.length = 0;
    ks = { seq: 1, at: Date.now(), next: null, period: 0 };
    await wait(300);
    const red = wrote.filter((w) => w.rgb === '254,0,0');
    ok(red.length === 2 && red[0].bus !== red[1].bus && wrote.slice(0, 3).filter((w) => w.rgb === '254,0,0').length === 2, 'a kick: the next write of each bus flashes it, once (' + wrote.map((w) => w.bus + ':' + w.rgb).join(' ') + ')');
    // predicted: the write that lands within half a write of the next kick shows it, ahead of the kick
    wrote.length = 0;
    li.latency = 30;
    const due = Date.now() + 60;
    ks = { seq: 1, at: Date.now() - 400, next: due, period: 500 };
    await wait(120);
    const prw = wrote.find((w) => w.rgb === '254,0,0');
    ok(prw && Math.abs(prw.t - due) <= 30 && li.predicted >= 1, 'a predicted kick lands on it (' + (prw ? prw.t - due : 'none') + ' ms off)');
    const before = wrote.filter((w) => w.rgb === '254,0,0').length;
    ks = { seq: 2, at: Date.now(), next: null, period: 500 };
    await wait(200);
    const flashedBus = prw ? prw.bus : -1;
    ok(wrote.filter((w) => w.rgb === '254,0,0' && w.bus === flashedBus).length === wrote.filter((w) => w.rgb === '254,0,0' && w.bus === flashedBus && w.t <= due + 40).length,
        'the kick it predicted is not flashed again on that bus when it comes (' + before + ')');
    li.predict = false; wrote.length = 0;
    ks = { seq: 2, at: Date.now() - 400, next: Date.now() + 60, period: 500 };
    await wait(150);
    ok(!wrote.some((w) => w.rgb === '254,0,0'), 'predict off: only a kick that came is shown');
    clearInterval(lvTimer);
    li.stop && li.stop();
    console.log((fails ? 'FAILED ' + fails : 'ok') + ' (' + checks + ' checks)');
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
