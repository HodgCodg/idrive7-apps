#!/bin/sh
# Compiles src/*.c for the head unit (Apollo Lake: SSE4.2, NO AVX; glibc 2.27) into out/bin/ (what ota-push.py sends). Needs Docker.
# Never -march=native / AVX: the build host is a different CPU. The unit has no /lib64: its loader is /lib/ld-linux-x86-64.so.2.
# A source's extra libraries: a line "// LIBS: -lfoo" in it (only libraries the unit has: see cbprobe).
set -eu
cd "$(dirname "$0")"
docker image inspect cbbuild:18.04-av >/dev/null 2>&1 || docker build -q -t cbbuild:18.04-av .
docker image inspect cbbuild:ff >/dev/null 2>&1 || docker build -q -t cbbuild:ff -f Dockerfile.ffmpeg .
mkdir -p out/bin
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/w -w /w cbbuild:ff sh -c '
  for f in src/*.c; do
    n=$(basename "$f" .c)
    libs=$(sed -n "s#^// LIBS: \([^(]*\).*#\1#p" "$f")
    gcc -include src/inc/nocore.h -O2 -Wall -Wextra -march=x86-64 -msse4.2 -mtune=silvermont -fstack-protector-strong -D_FORTIFY_SOURCE=2 -s "$f" -o "out/bin/$n" \
        -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 $libs -ldl -lpthread
  done'
# the Rust programs (cbplayer, cbweb): cargo-zigbuild against glibc 2.27, FFmpeg linked statically from out/ff (Dockerfile.ffmpeg)
if command -v cargo-zigbuild >/dev/null && [ -d out/ff ]; then
    (cd rs && cargo zigbuild --release --target x86_64-unknown-linux-gnu.2.27)
    for b in cbplayer cbweb; do cp rs/target/x86_64-unknown-linux-gnu/release/$b out/bin/; done
else
    echo "cargo-zigbuild or out/ff missing: cbplayer not built" >&2
fi
ls -l out/bin
