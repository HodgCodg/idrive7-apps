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

**Status: not yet tried on a car.** The route to sink 256 and the capture are the unproven parts.

On this branch (hba-assist) the app runs on this repository's older kit, which the other apps share and which is
left as it is: `condition.js` is a copy of the newer kit's, `compat.js` has the newer kit's `G.segment`, and the strobe
sequencer's arrow glow is left out where the canvas has no `fill`. This kit starts no background work, so the
colours by driving mode, the door red and Bass begin once the app has been opened (Ambient config does them from
the head unit's start).

Tests: `node kit/tools/test_bass_ambient.js`. Tap on a PC: `BASS_TAP_SOCK=/tmp/b.sock BASS_TAP_PCM=default ./bass-tap`.
