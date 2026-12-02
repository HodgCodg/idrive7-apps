# Car Browser: native helpers and over-the-air updates

The Store installs a small **shell** (`apps/car_browser/main.js`, `ota.js`, `phonehome.js`). The app's real code is
a **payload**: `apps/car_browser/pl_*.js` plus compiled helper programs in `native/car-browser/src/*.c`.
A payload can be pushed to the car over Tailscale in seconds, only the changed files, with no Store reinstall.

    native/car-browser/build.sh                    # compile helpers for the car (Docker, Ubuntu 18.04 = glibc 2.27, SSE4.2, no AVX)
    deploy/car-browser-receiver/ota-push.py        # sign + send changed files + apply  (--dry-run, --rollback)

Safety: the car only applies a manifest signed with the owner's key (private key `~/.car-browser-ota/`, never in git; public
key in `ota_key.js`); every file is checked against its sha256; a payload that throws on load, faults 3x in 30 s, or dies before
20 s of health is marked bad and the previous (or built-in) payload is used; a payload made for another shell version, or older than a
newer Store build, is ignored. Bump `SHELL` in `main.js` only when the shell changes incompatibly (that one needs a Store update).
Tests: `node8 kit/tools/test_car_browser_ota.js` (must run under Node 8) and `node kit/tools/test_car_browser.js`.
Size: app.json asks for a 320 MB data-folder quota (install-time only); a payload is capped at 96 MB because two are kept. The self-test measures what the platform really grants (report.quota).
Tests (Node 8): kit/tools/test_car_browser_shell.js runs the real shell through good / bad-load / late-throw / rollback pushes.
