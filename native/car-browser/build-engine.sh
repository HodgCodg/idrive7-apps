#!/bin/sh
# Web engine for the head unit: Chrome for Testing's chrome-headless-shell + every library it needs from Ubuntu 18.04
# (except glibc itself, the car's 2.27), its NSS modules (loaded at run time, ldd misses them) and DejaVu fonts.
# The binary gets the car's loader path (/lib/ld-linux-x86-64.so.2) and an RPATH to its lib/ (DT_RPATH: it covers
# indirect dependencies too; only the binary is patched, patchelf would grow every library by ~2 MB).
#   ./build-engine.sh [version]      -> out/engine/  (~236 MB; out/ is not in git)
set -e
cd "$(dirname "$0")"
V=${1:-158.0.8127.107}
command -v patchelf >/dev/null || { echo "needs patchelf"; exit 1; }
mkdir -p out/dl
Z=out/dl/chrome-headless-shell-$V.zip
[ -s "$Z" ] || curl -fsSL -o "$Z" "https://storage.googleapis.com/chrome-for-testing-public/$V/linux64/chrome-headless-shell-linux64.zip"
rm -rf out/dl/x out/engine.new && mkdir -p out/dl/x out/engine.new/lib out/engine.new/fonts
unzip -q "$Z" -d out/dl/x
docker build -q -t cbengine:18.04 -f Dockerfile.engine . >/dev/null
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/out/dl/x/chrome-headless-shell-linux64:/c:ro" -v "$PWD/out/engine.new:/o" cbengine:18.04 sh -c '
  set -e; cp -a /c/. /o/; rm -f /o/deb.deps /o/rpm.deps; rm -rf /o/hyphen-data; find /o/locales -type f ! -name en-US.pak -delete
  N=/usr/lib/x86_64-linux-gnu/nss; cp -L $N/*.so /o/lib/
  for f in /c/chrome-headless-shell /c/libEGL.so /c/libGLESv2.so /c/libvk_swiftshader.so $N/*.so; do ldd $f; done | awk "/=> \\//{print \$3}" | sort -u | while read l; do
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
echo "$V" > out/engine.new/VERSION
rm -rf out/engine && mv out/engine.new out/engine
du -sh out/engine
