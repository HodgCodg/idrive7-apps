# Bass Ambient

A fork of [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)' **Ambient config** (MIT) with one
more animation: **Bass**, where the cabin lights pulse with the bass of whatever is playing (radio, CarPlay,
Bluetooth, USB). Everything else is Ambient config as it was. Uninstall Ambient config first: both apps write the
same lights through the same one-at-a-time diagnostic gateway and would fight.

How it hears the music:

1. **The route** (`bass.js`). While Bass runs, the media source on the speakers is *also* connected to the audio
   manager's sink 256 `FingerPrintSink` (BMW's song recognition). If the car *moves* the music there instead of
   sharing it, the route is undone at once, the speakers get it back, and the app shows "The car will not share the
   music". Only the app's own connection is ever disconnected.
2. **The tap** (Store tool `bass-tap`, `native/bass-tap`). Reads `smartx:FingerPrintSink_CF_48_STEREO` as user
   nobody in group `mgu_alsa` (never as root), low-passes at 150 Hz, and sends a level and kicks every 20 ms on
   `/run/bass-tap/level.sock`. It holds the port only while the app is connected.

Limits: one light write takes ~200 ms and the whole cabin is 2 writes, so the lights follow the bass about 2-5 times
a second, not every drum hit. Speed sets how dark it goes between hits (Slow 35 %, Normal 15 %, Fast 4 %). On a kick
the upper lights flash the lower colour.

**Status: not yet tried on a car.** The route to sink 256 and the capture are the unproven parts; `ba.py test` is how they get checked.

## From the owner's server (0.1.1)

The app answers on the car's `127.0.0.1:8779`, which Tailscale (userspace mode) reaches from the tailnet, as for Car
Browser. `deploy/bass-ambient/ba.py` drives it:

| command | what it does |
|---|---|
| `ba.py status` | the lights (found, faults, writes a second, the colour each was sent), the scene, the Bass tap's state and level, the payload, the last log lines |
| `ba.py look <kind> [speed]` | put an animation on: solid, breathing, rainbow, fade, wave, bass; speed 1-3 |
| `ba.py off` | the car's own colour back |
| `ba.py test [ms]` | every animation at every speed in turn (default 8 s each), then the look from before; prints writes, frame rate, errors and the bass levels per step |
| `ba.py push` | code update without a Store reinstall (below) |
| `ba.py rollback` | the code before it, from the next start |

**Code updates over the air.** The Store package is a small shell (`main.js`, `ota.js`, `ota_key.js`) and the app
itself (`bass_app.js` and every other `.js`) is a payload. `ba.py push` signs the pushed branch's payload with the
owner's key (the same one Car Browser uses; never in git), sends only the changed files, and the car checks the
signature and every file's sha256. A new payload runs **from the app's next start** (the light app is not swapped
while it runs). Safety, because MainApp wipes an app that exits unexpectedly: a payload that throws while loading
or fails at start, or dies in its first 60 s, is marked bad and the next start runs the one before (or the Store's);
an uncaught exception from a payload never ends the process. A newer Store version drops pushed payloads. Changes
to the shell or the kit still need a Store update.

Tests: `node kit/tools/test_bass_ambient.js`. Tap on a PC: `BASS_TAP_SOCK=/tmp/b.sock BASS_TAP_PCM=default ./bass-tap`.
