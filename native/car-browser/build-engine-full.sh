#!/bin/sh
# Web engine for the head unit with DRM: full Google Chrome (the same version as build-engine.sh's headless shell)
# run headless, with Google's Widevine module, so DRM sites (YouTube TV, tv.youtube.com) play. Its libraries come
# from Ubuntu 18.04 (glibc 2.27 = the head unit's), like build-engine.sh; the binary keeps the app's file name
# (chrome-headless-shell) and gets the car's loader and an RPATH to lib/. VERSION ends in "-full".
#   ./build-engine-full.sh [version]      -> out/engine/  (out/ is not in git; Chrome stays Google's, never committed)
set -e
cd "$(dirname "$0")"
V=${1:-158.0.8127.107}
command -v patchelf >/dev/null || { echo "needs patchelf"; exit 1; }
mkdir -p out/dl
D=out/dl/google-chrome-stable_$V-1_amd64.deb
[ -s "$D" ] || curl -fsSL -o "$D" "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_$V-1_amd64.deb"
rm -rf out/dl/xf out/engine.new && mkdir -p out/dl/xf out/engine.new/lib out/engine.new/fonts
dpkg-deb -x "$D" out/dl/xf
C=out/dl/xf/opt/google/chrome
[ "$("$C/chrome" --version 2>/dev/null | awk '{print $3}')" = "$V" ] || { echo "the .deb is not Chrome $V"; exit 1; }
cp -a "$C/." out/engine.new/
cd out/engine.new
rm -rf chrome-sandbox cron default-apps google-chrome xdg-mime xdg-settings product_logo_* MEIPreload libqt5_shim.so libqt6_shim.so \
       PrivacySandboxAttestationsPreloaded apparmor.d default-app-block chrome-management-service chrome_200_percent.pak \
       libLiteRtWebGpuAccelerator.so liboptimization_guide_internal.so WidevineCdm/_platform_specific/*/*.sig 2>/dev/null || true
find locales -type f ! -name en-US.pak -delete
mv chrome chrome-headless-shell
cd ../..
docker build -q -t cbengine-full:18.04 -f Dockerfile.engine-full . >/dev/null
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/out/engine.new:/o" cbengine-full:18.04 sh -c '
  set -e; N=/usr/lib/x86_64-linux-gnu/nss; cp -L $N/*.so /o/lib/
  for f in /o/chrome-headless-shell /o/libvk_swiftshader.so /o/WidevineCdm/_platform_specific/linux_x64/libwidevinecdm.so $N/*.so; do ldd $f; done | awk "/=> \\//{print \$3}" | sort -u | while read l; do
    case "$l" in /o/*) continue;; esac
    case "$(basename $l)" in libc.so*|libm.so*|libdl.so*|libpthread.so*|librt.so*|libresolv.so*|ld-linux*) ;; *) cp -L "$l" /o/lib/ ;; esac; done
  cp /usr/share/fonts/truetype/dejavu/*.ttf /o/fonts/'
cat > out/engine.new/fonts.conf <<'X'
<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig><dir>fonts</dir><cachedir>cache</cachedir>
<alias><family>sans-serif</family><prefer><family>DejaVu Sans</family></prefer></alias>
<alias><family>serif</family><prefer><family>DejaVu Serif</family></prefer></alias>
<alias><family>monospace</family><prefer><family>DejaVu Sans Mono</family></prefer></alias></fontconfig>
X
patchelf --set-interpreter /lib/ld-linux-x86-64.so.2 --force-rpath --set-rpath '$ORIGIN/lib' out/engine.new/chrome-headless-shell
# every other program Chrome starts (chrome_crashpad_handler: Chrome aborts at start without it) needs the car's
# loader too: the car has /lib/ld-linux-x86-64.so.2 only, no /lib64
for f in out/engine.new/*; do
  [ -f "$f" ] && [ -x "$f" ] && i=$(patchelf --print-interpreter "$f" 2>/dev/null) && [ "$i" != /lib/ld-linux-x86-64.so.2 ] && \
    patchelf --set-interpreter /lib/ld-linux-x86-64.so.2 --force-rpath --set-rpath '$ORIGIN/lib' "$f" && echo "loader fixed: $f"
done
for f in out/engine.new/*; do i=$(patchelf --print-interpreter "$f" 2>/dev/null) && [ "$i" != /lib/ld-linux-x86-64.so.2 ] && { echo "still $i: $f"; exit 1; }; done
echo "$V-full" > out/engine.new/VERSION
rm -rf out/engine.headless && { [ -d out/engine ] && mv out/engine out/engine.headless || true; }
mv out/engine.new out/engine
du -sh out/engine
