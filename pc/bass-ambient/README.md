# Bass Ambient for the PC

Your extra monitors glow the way the car's ambient lights do in Bass Ambient, following the bass of whatever the PC
plays (Spotify, YouTube, games: anything you hear). It's for trying the Bass look out at a desk.

The main monitor is left alone. It shows a small control window.

## Install it (Windows)

Run `BassAmbientSetup-<version>.exe`. It installs for your Windows account only, so no administrator is needed. You
get a Start menu entry, a desktop shortcut, and an uninstaller under Settings > Apps. Python comes bundled.

Windows may warn about an unrecognized app the first time, because the installer isn't code-signed. Click "More
info", then "Run anyway".

To build the installer on Linux, run `sh pc/bass-ambient/build-installer.sh 1.0.0`. It needs Docker and `nsis`. It
builds the program with Windows Python under Wine (PyInstaller), then the installer with NSIS, into
`pc/bass-ambient/out/`.

## Run it from source (Windows)

1. Install Python 3 from [python.org](https://www.python.org/downloads/) if you don't have it. Leave "py launcher"
   ticked.
2. Double-click `run.bat`. The first time it installs `numpy` and `soundcard`, which takes about a minute.
3. Play some music.

Press Esc, or close the control window, to stop.

Options (add them after `run.bat` in a terminal, e.g. `run.bat --monitors 2`):

| Option | What it does |
|---|---|
| `--list` | Lists the monitors, numbered |
| `--monitors 2,3` | Glows only these monitors (default: every one but the main one) |
| `--window` | Uses a window instead of whole monitors |
| `--glow 783cff` / `--kick ff0000` | Sets the glow and kick colors as hex (default: the car's purple for both) |
| `--speed 1`/`2`/`3` | Sets Slow (default), Normal or Fast, i.e. how far it dims between hits |
| `--smooth 200` | Fades between changes over this many ms (0 snaps; also a slider in the control window) |
| `--bright 80` | Sets the brightness, 1–100 |
| `--instant` | Turns off the car's timing (below) |
| `--demo` | Plays a made-up 120 BPM beat instead of the PC's sound |

The speed, colors and car timing can also be changed in the control window while it runs.

## How close it is to the car

- **The bass detection** is the car's own, ported from the Bass tap tool and the app. It hears the bass under
  150 Hz and adjusts to the volume. A sharp jump counts as a kick. After 1.5 s of quiet it treats the music as
  stopped and holds a steady glow.
- **The look** is the app's Bass look. Between hits the lights sit at 50 %, 30 % or 25 % (Slow, Normal, Fast) and only
  get brighter when the bass really peaks. On a kick they flash the kick color at the look's brightness.
- **Car timing** (on by default) copies the car's light writes. The car sends one write at a time, about 4 a second
  (measured on the G20). So the screens change about 4 times a second, a little behind the music,
  just as the car does. Each kick shows once. Turn it off to see what the music looks like with instant lights.
- **Brightness** is matched to light output: a light at 40 % gives 40 % of the light, not a 40 % gray.

This doesn't include the app's beat prediction, which times kick writes to land on the beat.

The sound comes from Windows' loopback capture of the default output device. If you switch to headphones, it follows
within a few seconds.

## Checks

`py test_bass_ambient_pc.py` runs the checks without a sound card or a screen.
