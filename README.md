# iDrive 7 (MGU) apps: Car Browser and Bass Ambient

Two apps for the BMW iDrive 7 head unit (MGU), installed through the MGU Store, on the current
[idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) kit.

| App | Folder | What it is |
|---|---|---|
| **Car Browser** 0.4.0 | [`apps/car_browser`](apps/car_browser) | Chrome running on the head unit, shown live, with YouTube's TV interface, plus its own video player. Reports to the owner over Tailscale. |
| **Bass Ambient** 0.1.0 | [`apps/bass_ambient`](apps/bass_ambient/README.md) | Ambient config with one more animation, **Bass**: the cabin's ambient light pulses with the bass of whatever is playing. Not yet tried on a car. |

High Beam Assistant used to live here. It has been removed (2026-12-17) and the Store no longer offers it.

## Install on the car

The head unit needs the MGU Store set up already.

1. In the MGU Store, add this repo as a source: `https://github.com/HodgCodg/idrive7-apps`
   (default branch `hba-assist`).
2. Refresh, then install the app. The head unit builds it itself, and the Store installs the tools it needs with it:

| Tool | Folder | For |
|---|---|---|
| `idrive7-renderd` 2.1.19 | `kit/renderd/prebuilt` | the apps' GPU renderer (60 fps) |
| `mgu-inputgate` 1.2.2 | `kit/renderd/inputgate/tool` | the iDrive controller in the apps |
| `car-browser-gpu` 1.1.4 | [`native/car-browser/gpu-access`](native/car-browser/gpu-access) | Car Browser: hardware video decoding, its web engine outside the app's disk quota, a network check |
| `bass-tap` 0.2.2 | [`native/bass-tap`](native/bass-tap/basstap.c) | Bass Ambient: hears the bass of the music |

**Bass Ambient:** uninstall **Ambient config** first. Both drive the same lights through the same diagnostic link
and would fight. Bass Ambient has everything Ambient config has.

## Car Browser

The Store installs a small shell. The real code is a payload (`apps/car_browser/pl_*.js` and helper programs in
`native/car-browser/src`) that is pushed to the car over Tailscale, signed, without a Store reinstall. Details:
[native/car-browser/README.md](native/car-browser/README.md).

## Bass Ambient

The `bass-tap` tool (0.2.0) reads the audio router's own buffers in shared memory, read-only, as an unprivileged
user: whatever is playing, CarPlay, Android Auto, Bluetooth, USB or the radio, with no audio route at all. It
filters out the bass and sends a level 50 times a second. The lights follow it 2 to 5 times a second: each light
write takes about 200 ms. Where no buffer can be read it falls back to BMW's song-recognition input (radio only).
Details:
[apps/bass_ambient/README.md](apps/bass_ambient/README.md).

First test, parked with music playing: open Bass Ambient, Animations, **Bass**. The line next to the button says
what it hears ("Bass NN%"), or why it hears nothing.

To try the look on a Windows PC, run [pc/bass-ambient](pc/bass-ambient/README.md). It makes every monitor but the
main one glow with the bass of whatever the PC plays, using the car's detection and timing.

## Tests

    node kit/tools/test_car_browser.js
    node kit/tools/test_car_browser_ota.js      # needs native/car-browser/build.sh run first
    node kit/tools/test_car_browser_shell.js
    node kit/tools/test_bass_ambient.js
    node kit/tools/test_ambient_config.js       # and the other test_ambient_*.js

## This repo

A fork of [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT, see
[LICENSE](LICENSE)). The kit in `kit/` is upstream's, with two changes of ours: `build.py` passes an app's
`"internet": true` to the Store (`mguInternet`), and the emulator (`emu.js`) builds without the BMW SDK. Bass Ambient
is upstream's Ambient config 2.8.18 plus the Bass animation. Upstream's own README is
[README.idrive7-apps.md](README.idrive7-apps.md).
