# Bass Ambient

A fork of [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)' **Ambient config** (MIT) with one
more animation: **Bass**, where the cabin lights pulse with the bass of whatever is playing (radio, CarPlay,
Bluetooth, USB). Everything else is Ambient config as it was. Uninstall Ambient config first: both apps write the
same lights through the same one-at-a-time diagnostic gateway and would fight.

How it hears the music:

1. **The router's buffers** (Store tool `bass-tap` 0.2.0, `native/bass-tap`; first choice). The car's audio router
   is Intel's SmartXbar ([SmartXbar](https://github.com/intel/SmartXbar),
   [AVB-AudioModules](https://github.com/intel/AVB-AudioModules), open source). It keeps each port's audio in a
   shared-memory ring buffer, `/dev/shm/<port>_ringbuffer`: an `IasAudioRingBufferReal` header (period size,
   periods, channels, read and write offsets, sample format) and the samples, one channel after another.
   bass-tap maps them `PROT_READ` as user nobody in groups `mgu_alsa` and `mgu_avbs`, finds the header by its
   values, follows the write offset and copies the newest samples. It never touches a read offset, lock or flag,
   so the speakers and the router cannot notice. The app names the playing source's buffer
   (`CarPlayMedia` → `smartx_CarPlayMain_CF_48_*`, see `BUFFER_OF` in `bass.js`) with `PREFER`; otherwise
   the loudest moving playback buffer is used (microphones and captures are left out). No audio route is made.
2. **The route** (`bass.js`, fallback when bass-tap finds no readable buffer, or with bass-tap 0.1). The media
   source on the speakers is *also* connected to the audio manager's sink 256 `FingerPrintSink` (BMW's song
   recognition), which the tap reads as `smartx:FingerPrintSink_CF_48_STEREO`. On the car this works for the
   radio only: CarPlay is accepted but never connected, and the app says "CarPlay is not shared". If the car
   *moves* the music there instead of sharing it, the route is undone at once. Only the app's own connection is
   ever disconnected.

The tap sends `L <level> <kick> <bass dB> <full dB>` every 20 ms and `M shm <buffer> cpu=<%>` (or `M pcm`,
`M none`) every second on `/run/bass-tap/level.sock`, and takes `SCAN`, `USE <buffer>`, `PREFER <name part>`,
`AUTO`, `PCM`. From the server: `ba.py tap SCAN` lists every buffer it can read, its layout and loudness.

In sync: in Bass every light has one color at a moment (the glow color, brighter with the bass; the kick color
on a kick), so each update is one write per bus (NAD 0). Each write is worked out when it starts (not a frame
earlier), the buses take turns, and each kick goes once to each bus. When the beat is steady (bass.js `kick()`),
the write that will land within half a write of the next kick shows it ahead of time, so the light changes on the
beat instead of a write after it. `POST /ba/sync?predict=0|1&offset=ms` switches that and nudges it;
`POST /ba/bench` (bench.js) times the car's write path. Status shows `writeMs`, `kicks` and `bass.sync`.

Limits: one light write takes ~200 ms and the whole cabin is 2 writes, so the lights follow the bass about 2-5 times
a second, not every drum hit. Speed sets how dark it goes between hits (Slow 50 %, Normal 30 %, Fast 25 %: lower and the footwells vanish) and how steeply the bass level lifts them (level^2, ^4, ^8, so steady bass stays near the floor and a kick jumps to full). A sharp jump in the level counts as a kick even when bass-tap's beat detector misses it. With no music playing the lights hold a steady glow. On a kick
the upper lights flash the lower color.

**Status: not yet tried on a car.** The route to sink 256 and the capture are the unproven parts; `ba.py test` is how they get checked.

## From the owner's server (0.1.1)

The app answers on the car's `127.0.0.1:8779`, which Tailscale (userspace mode) reaches from the tailnet, as for Car
Browser. `deploy/bass-ambient/ba.py` drives it:

| command | what it does |
|---|---|
| `ba.py status` | the lights (found, faults, writes a second, the color each was sent), the scene, the Bass tap's state and level, the payload, the last log lines |
| `ba.py look <kind> [speed]` | put an animation on: solid, breathing, rainbow, fade, wave, bass; speed 1-3 |
| `ba.py off` | the car's own color back |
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

Tests: `node kit/tools/test_bass_ambient.js`. Tap on a PC: `BASS_TAP_SOCK=/tmp/b.sock BASS_TAP_SHM_DIR=<a folder of ring buffers> ./bass-tap` (or `BASS_TAP_PCM=default` with an empty folder).
