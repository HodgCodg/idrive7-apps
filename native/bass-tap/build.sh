#!/bin/sh
# Builds bass-tap for the head unit (Ubuntu 18.04 = glibc 2.27, SSE4.2, no AVX). Needs Docker.
set -e
cd "$(dirname "$0")"
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/w -w /w cbbuild:18.04 sh -c '
gcc -O2 -Wall -Wextra -march=x86-64 -msse4.2 -mtune=silvermont -fstack-protector-strong -D_FORTIFY_SOURCE=2 -s basstap.c -o bass-tap \
    -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -ldl -lm'
echo "built $(pwd)/bass-tap"
