#!/usr/bin/env python3
"""Checks for bass_ambient_pc.py without a sound card or a screen: python3 test_bass_ambient_pc.py"""
import math
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bass_ambient_pc as B  # noqa: E402

fails = 0
n = 0


def ok(c, what):
    global fails, n
    n += 1
    if not c:
        fails += 1
        print('FAIL', what)


def song(bpm, secs, kick_amp=0.8, hiss=0.05, seed=1):
    """blocks of a made-up song (as demo_blocks, not in real time)"""
    rnd = random.Random(seed)
    per = 60.0 / bpm
    for b in range(int(secs * B.RATE / B.BLOCK)):
        out = []
        for i in range(B.BLOCK):
            t = (b * B.BLOCK + i) / B.RATE
            ph = t % per
            out.append(math.exp(-ph * 18) * math.sin(2 * math.pi * 55 * ph) * kick_amp + (rnd.random() - 0.5) * hiss)
        yield out


def listen(blocks, bass, t0=0.0):
    """feed blocks with a fake clock: each line at its own time"""
    dsp = B.Dsp()
    clock = [t0]
    lines = []
    real = bass.line

    def line(v, beat, full_db, t=None):
        lines.append((clock[0], v, beat, full_db))
        real(v, beat, full_db, clock[0])
    bass.line = line
    k = 0
    acc_f = 0.0
    beat = 0
    for mono in blocks:
        _, f, bt = dsp.block(mono)
        acc_f += f * f
        beat |= bt
        k += 1
        clock[0] += 10
        if k == 2:
            bass.line(dsp.lvl, beat, B.db(math.sqrt(acc_f / 2)))
            k, acc_f, beat = 0, 0.0, 0
    return lines


# the detector: 120 BPM for 10 s -> about 20 kicks, about 500 ms apart
bass = B.Bass()
lines = listen(song(120, 10), bass)
kicks = [t for t, v, b, _ in lines if b]
ok(18 <= bass.kick_seq <= 22, '120 BPM, 10 s: ~20 kicks (got %d)' % bass.kick_seq)
gaps = [b - a for a, b in zip(kicks, kicks[1:])]
ok(gaps and all(440 <= g <= 560 for g in gaps[2:]), 'kicks ~500 ms apart (%s)' % gaps[:8])
lv = [v for _, v, _, _ in lines[100:]]
ok(max(lv) > 0.9 and min(lv) < 0.3, 'the level fills 0..1 (%.2f..%.2f)' % (min(lv), max(lv)))

# quiet: a 30 dB quieter song gives the same kicks (the level is over the peak)
q = B.Bass()
listen(song(120, 10, kick_amp=0.025, hiss=0.0015), q)
ok(abs(q.kick_seq - bass.kick_seq) <= 2, 'any volume: the same kicks (%d vs %d)' % (q.kick_seq, bass.kick_seq))

# hiss only: no kicks
h = B.Bass()
listen(song(120, 5, kick_amp=0.0, hiss=0.05), h)
ok(h.kick_seq <= 1, 'no bass, no kicks (got %d)' % h.kick_seq)

# the app side: live, stale, silent
s = bass.snapshot(lines[-1][0])
ok(s['live'], 'live while it plays')
ok(bass.snapshot(lines[-1][0] + 500)['level'] == 0, 'no line for 400 ms: level 0')
ok(not bass.snapshot(lines[-1][0] + 1600)['live'], 'quiet 1.5 s: no music')
z = B.Bass()
listen(([0.0] * B.BLOCK for _ in range(300)), z)
ok(not z.snapshot(3000)['live'] and z.kick_seq == 0, 'digital silence: no music, no kicks')

# the look
look = B.Look((0, 0, 255), (255, 0, 0), 100, 2)
ok(look.light({'live': False, 'level': 0}, False) == ((0, 0, 255), 100), 'no music: steady glow at full')
ok(look.light({'live': True, 'level': 0}, False) == ((0, 0, 255), 30), 'Normal: 30% between hits')
ok(look.light({'live': True, 'level': 0.5}, False)[1] == 34, 'Normal: half the bass hardly lifts it (0.5^4)')
ok(look.light({'live': True, 'level': 1}, False) == ((0, 0, 255), 100), 'full bass: full')
ok(look.light({'live': True, 'level': 0.2}, True) == ((255, 0, 0), 100), 'a kick: the kick color')
ok(B.Look((0, 0, 255), (255, 0, 0), 80, 2).light({'live': True, 'level': 0.2}, True)[1] == 80, 'a kick: the look\'s brightness, as scenes.js (not more)')
look.speed = 3
ok(look.light({'live': True, 'level': 0}, False)[1] == 25, 'Fast: 25%')
look.speed = 1
ok(look.light({'live': True, 'level': 0}, False)[1] == 50, 'Slow: 50%')

# the car's writes: one each 200 ms, shown when it ends, each kick once
bass2 = B.Bass()
look2 = B.Look((0, 0, 255), (255, 0, 0), 100, 2)
car = B.CarWrites(bass2, look2, 200)
bass2.line(0.5, 0, -20, 0)
t = 0
shown = []
for step in range(0, 2000, 5):
    t = step
    if step % 20 == 0:
        bass2.line(0.5, 1 if step == 1000 else 0, -20, t)
    shown.append((t, car.tick(t)))
red = [t for t, (rgb, _) in shown if rgb == (255, 0, 0)]
ok(red and 1000 < red[0] <= 1400 and red[-1] - red[0] < 200, 'a kick shows for one write, a write after it (%s..%s)' % (red[:1], red[-1:]))
ok(car.kicks_shown == 1, 'each kick once (%d)' % car.kicks_shown)
changes = sum(1 for a, b in zip(shown, shown[1:]) if a[1] != b[1])
ok(changes <= 2000 / 200 + 1, 'at most a change a write (%d)' % changes)
inst = B.CarWrites(bass2, look2, 0)
bass2.line(0.5, 1, -20, 3000)
ok(inst.tick(3001)[0] == (255, 0, 0), 'instant: the kick at once')

# the screen value: LED light, not monitor value
ok(B.screen_color((255, 255, 255), 100) == '#ffffff' and B.screen_color((255, 0, 0), 0) == '#000000', 'screen color ends')
ok(B.screen_color((255, 255, 255), 50) == '#bababa', 'half the light: sRGB ~0.73 (%s)' % B.screen_color((255, 255, 255), 50))
ok(B.parse_color('#783cff') == (120, 60, 255), 'hex colors')

# which monitors glow
mons = [(0, 0, 1920, 1080, True, 'DISPLAY1'), (1920, 0, 2560, 1440, False, 'DISPLAY2'), (-1920, 0, 1920, 1080, False, 'DISPLAY3')]
ok([t[1] for t in B.pick_targets(mons, None, False)] == ['2 DISPLAY2', '3 DISPLAY3'], 'default: every monitor but the main one')
ok([t[1] for t in B.pick_targets(mons, '1,3', False)] == ['1 DISPLAY1', '3 DISPLAY3'], '--monitors 1,3')
ok(B.pick_targets(mons[:1], None, False) == [(None, 'window')], 'only the main monitor: a window')
ok(B.pick_targets(mons, None, True) == [(None, 'window')] and B.pick_targets(None, None, False) == [(None, 'window')], '--window; monitors unknown')
ok(B.pick_targets(mons, '9', False) == [(None, 'window')], 'a monitor that is not there: a window')

# the same numbers as the car app (a change there not made here fails)
import re
here = os.path.dirname(os.path.abspath(__file__))
app = os.path.join(here, '..', '..', 'apps', 'bass_ambient')
if os.path.isdir(app):
    sc = open(os.path.join(app, 'scenes.js')).read()
    m = re.search(r'const BASS_FLOOR = \{([^}]*)\}', sc)
    floor = {int(k): float(v) for k, v in re.findall(r'(\d+):\s*([\d.]+)', m.group(1))} if m else None
    ok(floor == B.BASS_FLOOR, 'BASS_FLOOR as scenes.js (%s)' % floor)
    m = re.search(r'const BASS_CURVE = \{([^}]*)\}', sc)
    curve = {int(k): float(v) for k, v in re.findall(r'(\d+):\s*([\d.]+)', m.group(1))} if m else None
    ok(curve == {k: float(v) for k, v in B.BASS_CURVE.items()}, 'BASS_CURVE as scenes.js (%s)' % curve)
    bj = open(os.path.join(app, 'bass.js')).read()
    js = {k: float(v) for k, v in re.findall(r'const ([A-Z_]+) = (-?[\d.]+);', bj)}
    for k in ('STALE_MS', 'SILENT_HOLD_MS', 'SILENT_DB', 'BEAT_HOLD_MS', 'ONSET_MS', 'ONSET_RISE', 'ONSET_MIN', 'ONSET_GAP_MS'):
        ok(js.get(k) == float(getattr(B, k)), '%s as bass.js (%s vs %s)' % (k, js.get(k), getattr(B, k)))
    tc = open(os.path.join(here, '..', '..', 'native', 'bass-tap', 'basstap.c')).read()
    ok('lp_init(&d->f1, 150)' in tc and 'd->since_beat > 15' in tc and 'd->avg * 1.5' in tc and 'peak * 0.9985' in tc, 'the detector as basstap.c')
else:
    print('(not in the repo: the app\'s numbers not compared)')

# the fade
f = B.Fade(0)
ok(f.step((255, 0, 0), 100, 0) == '#ff0000' and f.step((0, 0, 255), 100, 10) == '#0000ff', 'smooth 0: snaps')
f = B.Fade(300)
f.step((255, 255, 255), 0, 0)
mid = f.step((255, 255, 255), 100, 100)
end = f.step((255, 255, 255), 100, 400)
ok(mid not in ('#000000', '#ffffff') and int(end[1:3], 16) >= 0xf8, 'smooth 300: part way at 100 ms (%s), there by 400 (%s)' % (mid, end))
ok(B.Fade(0).step((255, 255, 255), 50, 0) == B.screen_color((255, 255, 255), 50), 'the fade gives the same values as screen_color')

print('%d checks, %d failed' % (n, fails))
sys.exit(1 if fails else 0)
