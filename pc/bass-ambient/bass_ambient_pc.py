#!/usr/bin/env python3
"""
Bass Ambient for the PC: every monitor but the main one glows as the car's ambient lights do in Bass Ambient's
Bass look, from whatever the PC is playing. For trying the look out on a desk instead of in the car.

    py bass_ambient_pc.py                 every monitor but the main one, the car's timing
    py bass_ambient_pc.py --list          the monitors, numbered
    py bass_ambient_pc.py --monitors 2,3  only these
    py bass_ambient_pc.py --instant       no car timing: the screens follow the music every frame
    py bass_ambient_pc.py --window        a window on the main screen instead (one monitor)
    py bass_ambient_pc.py --demo          a made-up 120 BPM beat instead of the PC's sound

Esc (any of its windows) or closing the control window ends it.

The same as the car, from the app's own code:
  - the bass detector of the Bass tap tool (native/bass-tap/basstap.c): the bass under 150 Hz, its envelope over a
    slowly falling peak (0..1 at any volume), a beat where it jumps clearly above its 0.5 s average; and the app's
    (apps/bass_ambient/bass.js): a level jump also counts as a kick, a kick lasts 250 ms, quiet for 1.5 s is no music.
  - the Bass look (apps/bass_ambient/scenes.js): every light the glow color, brighter with the bass, down to the
    speed's floor between hits (Slow 50 %, Normal 30 %, Fast 25 %), the level counting as level^2, ^4 or ^8 so steady
    bass stays near the floor; on a kick every light flashes the kick color at
    the look's brightness; no music: a steady glow.
  - the car's timing (apps/bass_ambient/lights.js, measured on a G20 2026-12-18): one light write at a time, about
    about 250 ms apart (4 a second), worked out when it starts and seen when it ends; a kick goes out once, with the next write.
    --instant leaves that out.
The PC's sound: Windows' loopback capture of the default output device (what the speakers or headphones play),
taken again when the default device changes.
"""
import argparse
import math
import sys
import threading
import time

RATE = 48000
BLOCK = 480                  # 10 ms, as the tool
DEC = 16                     # the bass filter runs at 3 kHz: a 16-sample average first (its nulls fall on 3 kHz's
FS = RATE // DEC             # multiples, so little folds back under 150 Hz)
PEAK_FLOOR = 0.01            # -40 dBFS: bass quieter than this is never stretched to a full level

STALE_MS = 400               # bass.js: no level for this long -> 0
SILENT_HOLD_MS = 1500        # quiet this long -> no music
SILENT_DB = -70
BEAT_HOLD_MS = 250
ONSET_MS, ONSET_RISE, ONSET_MIN, ONSET_GAP_MS = 100, 0.3, 0.55, 180
KICK_FRESH_MS = 350          # lights.js: a kick goes out with a write that starts within this long of it
BASS_FLOOR = {1: 0.5, 2: 0.3, 3: 0.25}
BASS_CURVE = {1: 2, 2: 4, 3: 8}  # scenes.js 0.1.9: the level lifts the lights as level ** curve
SPEEDS = {1: 'Slow', 2: 'Normal', 3: 'Fast'}
CAR_PURPLE = (120, 60, 255)  # the car's default ambient color


def now_ms():
    return time.monotonic() * 1000.0


# ---------------------------------------------------------------- the bass detector (basstap.c)

class Biquad:
    """2nd-order Butterworth low pass (RBJ), direct form I."""
    def __init__(self, fc, fs):
        w = 2 * math.pi * fc / fs
        c, al = math.cos(w), math.sin(w) / (2 * math.sqrt(0.5))
        a0 = 1 + al
        self.b0 = (1 - c) / 2 / a0
        self.b1 = (1 - c) / a0
        self.b2 = self.b0
        self.a1 = -2 * c / a0
        self.a2 = (1 - al) / a0
        self.x1 = self.x2 = self.y1 = self.y2 = 0.0

    def run(self, xs):
        b0, b1, b2, a1, a2 = self.b0, self.b1, self.b2, self.a1, self.a2
        x1, x2, y1, y2 = self.x1, self.x2, self.y1, self.y2
        out = []
        for x in xs:
            y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2, x1, y2, y1 = x1, x, y1, y
            out.append(y)
        self.x1, self.x2, self.y1, self.y2 = x1, x2, y1, y2
        return out


class Dsp:
    def __init__(self):
        self.f1, self.f2 = Biquad(150, FS), Biquad(150, FS)
        self.env = self.avg = 0.0
        self.peak = PEAK_FLOOR
        self.lvl = 0.0
        self.since_beat = 0

    def block(self, mono):
        """mono: BLOCK samples (-1..1, a list or a numpy array) -> (bass rms, full rms, beat 0|1)"""
        n = len(mono)
        if n <= 0:
            return 0.0, 0.0, 0
        if hasattr(mono, 'reshape'):           # numpy
            sf = float((mono * mono).sum())
            m = n - n % DEC
            dec = mono[:m].reshape(-1, DEC).mean(axis=1).tolist() if m else []
        else:                                  # a list
            sf = sum(x * x for x in mono)
            dec = [sum(mono[i:i + DEC]) / DEC for i in range(0, n - n % DEC, DEC)]
        b = self.f2.run(self.f1.run(dec))
        bass = math.sqrt(sum(y * y for y in b) / len(b)) if b else 0.0
        full = math.sqrt(sf / n)
        e = bass
        self.env = self.env + 0.6 * (e - self.env) if e > self.env else self.env + 0.12 * (e - self.env)
        self.avg += 0.02 * (self.env - self.avg)
        self.peak = self.env if self.env > self.peak else self.peak * 0.9985
        if self.peak < PEAK_FLOOR:
            self.peak = PEAK_FLOOR
        self.lvl = max(0.0, min(1.0, self.env / self.peak))
        self.since_beat += 1
        beat = 0
        if self.env > self.avg * 1.5 and self.env > self.peak * 0.35 and self.env > PEAK_FLOOR and self.since_beat > 15:
            beat, self.since_beat = 1, 0
        return bass, full, beat


def db(rms):
    return 20 * math.log10(rms) if rms > 1e-9 else -120.0


# ---------------------------------------------------------------- the app's side (bass.js)

class Bass:
    """Fed a line every 20 ms (level, beat, full dB), as bass.js is by the tool."""
    def __init__(self):
        self.lock = threading.Lock()
        self.lvl = 0.0
        self.at = -1e12
        self.beat_at = -1e12
        self.loud_at = -1e12
        self.kick_seq = 0
        self.hist = []
        self.source = ''
        self.error = ''

    def line(self, v, beat, full_db, t=None):
        t = now_ms() if t is None else t
        with self.lock:
            self.hist = [h for h in self.hist if t - h[0] <= ONSET_MS]
            low = min([h[1] for h in self.hist] + [v])
            self.hist.append((t, v))
            onset = v >= ONSET_MIN and v - low >= ONSET_RISE and t - self.beat_at >= ONSET_GAP_MS
            self.lvl = v
            if beat or onset:
                self.kick_seq += 1
                self.beat_at = t
            if full_db >= SILENT_DB:
                self.loud_at = t
            self.at = t

    def snapshot(self, t=None):
        t = now_ms() if t is None else t
        with self.lock:
            fresh = t - self.at <= STALE_MS
            return {
                'level': self.lvl if fresh else 0.0,
                'beat': fresh and t - self.beat_at < BEAT_HOLD_MS,
                'live': t - self.loud_at < SILENT_HOLD_MS,
                'kick_seq': self.kick_seq, 'kick_at': self.beat_at,
            }


def feed_blocks(dsp, bass, blocks_iter, stop):
    """Blocks of mono samples -> a line to bass every 2 blocks (20 ms), as the tool sends them."""
    acc_b = acc_f = 0.0
    beat_acc = 0
    k = 0
    for mono in blocks_iter:
        if stop.is_set():
            return
        b, f, bt = dsp.block(mono)
        acc_b += b * b
        acc_f += f * f
        beat_acc |= bt
        k += 1
        if k >= 2:
            bass.line(dsp.lvl, beat_acc, db(math.sqrt(acc_f / k)))
            acc_b = acc_f = 0.0
            beat_acc = 0
            k = 0


# ---------------------------------------------------------------- sound sources

def loopback_blocks(bass, stop):
    """The default output device's sound, BLOCK frames at a time, mono. Re-opened when the default device changes."""
    import warnings
    import soundcard as sc      # imported here: it sets up COM for the thread that imports it, this one
    try:
        warnings.simplefilter('ignore', sc.SoundcardRuntimeWarning)
    except AttributeError:
        pass
    while not stop.is_set():
        try:
            spk = sc.default_speaker()
            mic = sc.get_microphone(id=str(spk.name), include_loopback=True)
            bass.source, bass.error = spk.name, ''
            checked = time.monotonic()
            with mic.recorder(samplerate=RATE, blocksize=BLOCK) as rec:
                while not stop.is_set():
                    data = rec.record(numframes=BLOCK)
                    yield data.mean(axis=1) if data.ndim == 2 else data
                    if time.monotonic() - checked > 3:
                        checked = time.monotonic()
                        if sc.default_speaker().name != spk.name:
                            break                      # headphones plugged in, another device chosen
        except Exception as e:                         # the device went away: try again
            bass.error = str(e)[:120]
            time.sleep(1)


def demo_blocks(stop, bpm=120):
    """A made-up beat: a 55 Hz kick every beat, a quieter one off the beat, a hiss; in real time."""
    import random
    per = 60.0 / bpm
    t0 = time.monotonic()
    n = 0
    while not stop.is_set():
        out = []
        for i in range(BLOCK):
            t = (n + i) / RATE
            ph = t % per
            kick = math.exp(-ph * 18) * math.sin(2 * math.pi * 55 * ph) * 0.8
            ph2 = (t + per / 2) % per
            kick += math.exp(-ph2 * 30) * math.sin(2 * math.pi * 70 * ph2) * 0.15
            out.append(kick + (random.random() - 0.5) * 0.05)
        n += BLOCK
        yield out
        wait = t0 + n / RATE - time.monotonic()
        if wait > 0:
            time.sleep(wait)


# ---------------------------------------------------------------- the look (scenes.js) and the car's writes (lights.js)

class Look:
    def __init__(self, glow, kick, bright, speed):
        self.glow, self.kick, self.bright, self.speed = glow, kick, bright, speed

    def light(self, s, kick):
        """-> (rgb, bright 0..100)"""
        if not s['live']:
            return self.glow, self.bright
        if kick:                         # (scenes.js: the look's own brightness, not more)
            return self.kick, self.bright
        floor = BASS_FLOOR.get(self.speed, BASS_FLOOR[2])
        lv = max(0.0, min(1.0, s['level'])) ** BASS_CURVE.get(self.speed, BASS_CURVE[2])
        return self.glow, round(self.bright * (floor + (1 - floor) * lv))


class CarWrites:
    """One write at a time, write_ms each: worked out when it starts, shown when it ends. write_ms 0: every frame."""
    def __init__(self, bass, look, write_ms):
        self.bass, self.look, self.write_ms = bass, look, write_ms
        self.shown = (look.glow, look.bright)
        self.pending = None
        self.next_at = 0.0
        self.kick_seen = 0
        self.writes = []                 # times, for writes a second
        self.kicks_shown = 0

    def _work_out(self, t):
        s = self.bass.snapshot(t)
        kick = False
        if s['kick_seq'] > self.kick_seen and t - s['kick_at'] < KICK_FRESH_MS:
            kick, self.kick_seen = True, s['kick_seq']
        elif self.write_ms <= 0:
            kick = s['beat']
        return self.look.light(s, kick), kick

    def tick(self, t=None):
        t = now_ms() if t is None else t
        if self.write_ms <= 0:
            self.shown, _ = self._work_out(t)
            return self.shown
        if t >= self.next_at:
            if self.pending is not None:
                (want, kick) = self.pending
                self.shown = want
                self.kicks_shown += kick
                self.writes.append(t)
            self.pending = self._work_out(t)
            self.next_at = t + self.write_ms
        self.writes = [w for w in self.writes if t - w < 2000]
        return self.shown

    def rate(self):
        return len(self.writes) / 2.0


class Fade:
    """The screens glide to each new color over about ms (0: they snap, as a write lands), in light, not in values."""
    def __init__(self, ms):
        self.ms = ms
        self.light = None
        self.t = None

    def step(self, rgb, bright, t):
        want = [max(0, min(255, c)) / 255.0 * max(0.0, min(1.0, bright / 100.0)) for c in rgb]
        if self.light is None or self.ms <= 0:
            self.light = want
        else:
            a = 1 - math.exp(-max(0.0, t - self.t) / (self.ms / 3.0))   # ~95 % of the way in ms
            self.light = [l + (w - l) * a for l, w in zip(self.light, want)]
        self.t = t
        return '#%02x%02x%02x' % tuple(int(round(255 * max(0.0, min(1.0, l)) ** (1 / 2.2))) for l in self.light)


def screen_color(rgb, bright):
    """An LED's brightness is its light output; a monitor's value is not linear (sRGB, ~2.2): the value that gives
    that much light."""
    k = max(0.0, min(1.0, bright / 100.0)) ** (1 / 2.2)
    return '#%02x%02x%02x' % tuple(int(round(max(0, min(255, c)) * k)) for c in rgb)


# ---------------------------------------------------------------- monitors

def monitors():
    """[(x, y, w, h, primary, name)] in physical pixels (Windows); elsewhere the one screen Tk sees."""
    if sys.platform != 'win32':
        return None
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32

    class MONITORINFOEXW(ctypes.Structure):
        _fields_ = [('cbSize', wintypes.DWORD), ('rcMonitor', wintypes.RECT), ('rcWork', wintypes.RECT),
                    ('dwFlags', wintypes.DWORD), ('szDevice', ctypes.c_wchar * 32)]
    out = []
    Proc = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(wintypes.RECT), ctypes.c_ssize_t)

    def cb(hmon, hdc, rect, data):
        mi = MONITORINFOEXW()
        mi.cbSize = ctypes.sizeof(MONITORINFOEXW)
        user32.GetMonitorInfoW(ctypes.c_void_p(hmon), ctypes.byref(mi))
        r = mi.rcMonitor
        out.append((r.left, r.top, r.right - r.left, r.bottom - r.top, bool(mi.dwFlags & 1), mi.szDevice))
        return 1
    user32.EnumDisplayMonitors(None, None, Proc(cb), 0)
    return out


def dpi_aware():
    if sys.platform != 'win32':
        return
    import ctypes
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)     # per monitor: Tk's coordinates are the real pixels
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def parse_color(s):
    s = s.strip().lstrip('#')
    if len(s) != 6:
        raise argparse.ArgumentTypeError('a color is 6 hex digits, e.g. 783cff')
    return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))


def pick_targets(mons, which, window):
    """-> [(monitor or None, name)]: the monitors that glow (which: '2,3', or None: every one but the main one), or
    one window (window, monitors unknown, or none picked)"""
    if window or not mons:
        return [(None, 'window')]
    pick = [int(x) for x in which.split(',') if x.strip()] if which else None
    out = [(m, '%d %s' % (i, m[5])) for i, m in enumerate(mons, 1) if (i in pick if pick else not m[4])]
    return out or [(None, 'window')]


# ---------------------------------------------------------------- the windows

def run(args):
    dpi_aware()
    import tkinter as tk
    from tkinter import colorchooser

    mons = monitors()
    if args.list:
        if mons is None:
            print('monitors are listed on Windows only')
            return 0
        for i, m in enumerate(mons, 1):
            print('%d: %s %dx%d at %d,%d%s' % (i, m[5], m[2], m[3], m[0], m[1], '  (main)' if m[4] else ''))
        return 0

    bass = Bass()
    look = Look(args.glow, args.kick, args.bright, args.speed)
    car = CarWrites(bass, look, 0 if args.instant else args.write_ms)
    stop = threading.Event()
    blocks = (lambda: demo_blocks(stop)) if args.demo else (lambda: loopback_blocks(bass, stop))
    if args.demo:
        bass.source = 'made-up 120 BPM beat'

    def listen():
        try:
            feed_blocks(Dsp(), bass, blocks(), stop)
        except ImportError as e:
            bass.error = 'missing: %s (run: py -m pip install -r requirements.txt)' % e.name
        except Exception as e:
            bass.error = str(e)[:160]
    threading.Thread(target=listen, daemon=True).start()

    root = tk.Tk()
    root.title('Bass Ambient for the PC')
    root.configure(bg='#111')
    quit_ = lambda *_: (stop.set(), root.destroy())
    root.protocol('WM_DELETE_WINDOW', quit_)
    root.bind('<Escape>', quit_)

    # the glowing screens
    targets = pick_targets(mons, args.monitors, args.window)
    if targets == [(None, 'window')] and mons and not args.window:
        print('no monitor to glow: a window instead (--list shows them; --monitors 1 for the main one)')
    glows = []
    for m, name in targets:
        w = tk.Toplevel(root)
        w.configure(bg='#000', cursor='none' if m else '')
        if m:
            x, y, ww, hh = m[0], m[1], m[2], m[3]
            w.overrideredirect(True)
            w.geometry('%dx%d+%d+%d' % (ww, hh, x, y))      # '+-1920': a monitor left of the main one
            w.attributes('-topmost', True)
        else:
            w.title('Bass Ambient: the lights')
            w.geometry('640x360')
        w.bind('<Escape>', quit_)
        glows.append(w)

    # the control window
    big = ('Segoe UI', 11)
    st = tk.Label(root, font=('Segoe UI', 12, 'bold'), fg='#eee', bg='#111', anchor='w')
    st.pack(fill='x', padx=12, pady=(10, 2))
    sub = tk.Label(root, font=big, fg='#aaa', bg='#111', anchor='w', justify='left')
    sub.pack(fill='x', padx=12)
    meter = tk.Canvas(root, width=360, height=18, bg='#222', highlightthickness=0)
    meter.pack(padx=12, pady=8, anchor='w')
    bar = meter.create_rectangle(0, 0, 0, 18, fill='#7a5cff', width=0)

    row = tk.Frame(root, bg='#111')
    row.pack(fill='x', padx=12, pady=4)
    sp_btn = {}

    def set_speed(v):
        look.speed = v
        for k, b in sp_btn.items():
            b.configure(relief='sunken' if k == v else 'raised')
    for v in (1, 2, 3):
        sp_btn[v] = tk.Button(row, text=SPEEDS[v], width=8, command=lambda v=v: set_speed(v))
        sp_btn[v].pack(side='left', padx=(0, 6))
    set_speed(look.speed)

    row2 = tk.Frame(root, bg='#111')
    row2.pack(fill='x', padx=12, pady=4)

    def pick(which):
        cur = getattr(look, which)
        c = colorchooser.askcolor(color='#%02x%02x%02x' % cur, title='Glow color' if which == 'glow' else 'Kick color')
        if c and c[0]:
            setattr(look, which, tuple(int(x) for x in c[0]))
    tk.Button(row2, text='Glow color', width=12, command=lambda: pick('glow')).pack(side='left', padx=(0, 6))
    tk.Button(row2, text='Kick color', width=12, command=lambda: pick('kick')).pack(side='left', padx=(0, 6))
    timing = tk.BooleanVar(value=not args.instant)

    def set_timing():
        car.write_ms = args.write_ms if timing.get() else 0
        car.pending, car.next_at = None, 0.0
    tk.Checkbutton(root, text='Car timing (one write about every %d ms, as the car)' % args.write_ms, variable=timing,
                   command=set_timing, fg='#ddd', bg='#111', selectcolor='#333', activebackground='#111',
                   activeforeground='#fff', font=big).pack(anchor='w', padx=12, pady=(4, 10))

    fade = Fade(args.smooth)
    smooth = tk.IntVar(value=args.smooth)
    tk.Label(root, text='Smoothness (fade between changes, ms)', font=big, fg='#ddd', bg='#111', anchor='w').pack(fill='x', padx=12)
    tk.Scale(root, from_=0, to=600, resolution=25, orient='horizontal', variable=smooth, length=360, fg='#ddd', bg='#111',
             highlightthickness=0, troughcolor='#333').pack(anchor='w', padx=12, pady=(0, 10))

    def frame():
        if stop.is_set():
            return
        t = now_ms()
        rgb, bright = car.tick(t)
        fade.ms = smooth.get()
        col = fade.step(rgb, bright, t)
        for w in glows:
            w.configure(bg=col)
        s = bass.snapshot(t)
        meter.coords(bar, 0, 0, 360 * s['level'], 18)
        meter.itemconfigure(bar, fill='#ff4d6d' if s['beat'] else '#7a5cff')
        if bass.error:
            st.configure(text='Not hearing the PC', fg='#ff8a80')
        else:
            st.configure(text='Following the music' if s['live'] else 'No music: steady glow', fg='#eee')
        sub.configure(text='Sound: %s\nLights: %s  ·  %s\nKicks: %d heard%s%s' % (
            bass.source or '…', ', '.join(n for _, n in targets), SPEEDS[look.speed], s['kick_seq'],
            '  ·  %.1f writes a second' % car.rate() if car.write_ms > 0 else '  ·  instant',
            ('\n' + bass.error) if bass.error else ''))
        root.after(15, frame)
    root.after(50, frame)
    root.mainloop()
    stop.set()
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description='Bass Ambient for the PC: other monitors glow with the bass, as the car\'s lights do.')
    p.add_argument('--list', action='store_true', help='list the monitors and quit')
    p.add_argument('--monitors', help='which monitors glow, by number from --list (default: all but the main one)')
    p.add_argument('--window', action='store_true', help='a window instead of whole monitors')
    p.add_argument('--glow', type=parse_color, default=CAR_PURPLE, help='glow color, hex (default 783cff, the car\'s purple)')
    p.add_argument('--kick', type=parse_color, default=CAR_PURPLE, help='kick color, hex (default the same)')
    p.add_argument('--bright', type=int, default=100, help='brightness 1-100 (default 100)')
    p.add_argument('--speed', type=int, choices=(1, 2, 3), default=1, help='1 Slow (default), 2 Normal, 3 Fast (how far it dims between hits)')
    p.add_argument('--write-ms', type=int, default=250, help='the car\'s time from one light write to the next (default 250: about 4 a second, measured)')
    p.add_argument('--smooth', type=int, default=200, help='fade between changes, ms (default 200; 0: snap)')
    p.add_argument('--instant', action='store_true', help='no car timing')
    p.add_argument('--demo', action='store_true', help='a made-up beat instead of the PC\'s sound')
    args = p.parse_args(argv)
    args.bright = max(1, min(100, args.bright))
    return run(args)


if __name__ == '__main__':
    sys.exit(main())
