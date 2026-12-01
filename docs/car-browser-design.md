# Car Browser: web + YouTube / YouTube TV on iDrive 7 (design + status)

Status 2026-12-01: **feasibility phase.** The server half is proven on this host; the car half is
blocked on one on-car probe (audio especially). No app code yet, on purpose.

## Architecture: remote browser, thin client

The head unit (Atom, Node 8, no web engine) cannot run a browser, and YouTube TV is Widevine-protected,
so only a real, headed Google Chrome can play it. So:

```
hhatx-ai (server)                                         car (MGU, iDrive 7)
 Chrome (headed) in Xvfb, viewport = app area              tool (systemd, user nobody): player
 PipeWire null sink  -> audio                  tailnet      decodes H.264 -> I420 frames in
 ffmpeg: x11grab + sink -> H.264 (+ audio)  ----------->   /dev/shm/mgu-video-<name>
 CDP Input.dispatch* <- touch / controller  <-----------   app (Node 8): touch + iDrive controller,
 launcher / URL bar / keyboard = server pages               draws video via renderer op 19
```

- **Transport:** the car's apps can't dial out over the tailnet (userspace Tailscale, ENETUNREACH), so the
  server connects *into* `mgu:<port>` (lands on the car's 127.0.0.1), the same way the HBA puller does
  on 8772. One bidirectional TCP connection: video down, input up. Start ~2-3 Mbps, adapt.
  (Operator: the car's uplink reaches GitHub for Store installs, so internet is present.)
- **Parked only** by default (kit/runtime/parked.js, as Doom does).
- **UI lives on the server** (launcher, URL bar, on-screen keyboard are web pages), so the Node 8 app stays small.

## Measured so far (2026-12-01, this host)

- MEASUREMENT: Chrome 157 (headed) in Xvfb 1280x336 plays youtube.com video; 6 frames over 30 s all
  differ (mean luma 250 -> 201) and a viewed frame shows real picture, not black. Tab showed the audio icon.
- MEASUREMENT: audio from a dedicated PipeWire null sink (`pactl load-module module-null-sink`) captured
  with `parec` has a real signal (peak 5854 of 32767, 4 s).
- FACT: Widevine CDM present in /opt/google/chrome/WidevineCdm. NOT yet tested: tv.youtube.com playback
  (needs the operator's Google login once, in a profile kept OUT of git), black-frame check on protected video.
- FACT: GPU has headroom (RTX 3060 Ti 5% util, 2.9/8 GiB used); NVENC vs libx264 not yet compared.
  This host also runs IronNVR; check `nvidia-smi` and the tiering-watch minutes before benchmarking.
- FACT (renderer docs, `kit/renderd/PROTOCOL.md` "Video"): a player writes I420 frames to
  `/dev/shm/mgu-video-<name>` (owned by the app's uid, root or nobody); max 12 MiB per app; the app must
  message the renderer at least once a second or it is hidden after 3 s. The "720p frame rate" check in
  `README.mgu-render.md` is still unchecked, i.e. NOT proven on a car.

## Blockers / unknowns (UNVERIFIED HYPOTHESES until probed)

1. **Audio into the car's speakers.** Car audio is AVB routed by BMW's media stack; nothing read so far
   shows an app or tool reaching the speakers. Settled by section A of the probe. If there is no path, the
   fallback is audio to a phone over Bluetooth, which is a different product.
2. **Software H.264 decode budget** on Apollo Lake (no AVX; build any decoder for x86-64-v2/Goldmont,
   never `-march=native` from this host). Settled by a decode benchmark once the probe shows what exists.
3. **Aspect ratio:** the app area is ~1920x504 (3.8:1). YouTube is cramped at 336 px tall; plan is a
   server-side layout (video fullscreen in the middle, controls on the sides), not a stock page.

## Licensing

IterioDev's `car-apps` (incl. `mgu-drplay`, openh264/ffmpeg bundles) is **PolyForm Strict**: no
redistribution or modification. Do not vendor or copy it into this repo. `mgu-ytplay` / `oap-youtube` are
named in our renderer docs but are not in that repo's current tree or history. Write our own player and
build our own static decode-only ffmpeg.

## Next steps

1. Operator runs the probe on the unit (read-only):
   `ssh root@<unit> 'sh -s' < kit/tools/browser-mgu-probe.sh > browser-probe.txt 2>&1`
2. Read section A. If audio has a path, build: server pipeline, player tool, app. If not, stop and report.
3. First car deliverable after that: a test-pattern I420 writer + `ffmpeg -benchmark` 720p decode.
4. Test tv.youtube.com on the server with the operator's login once.
