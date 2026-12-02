#!/bin/sh
# Test media for the payload's assets/ (not in git: regenerate). Needs ffmpeg on the build host.
set -eu
cd "$(dirname "$0")"; mkdir -p assets
ffmpeg -loglevel error -y -f lavfi -i testsrc2=size=1280x720:rate=30 -t 10 -c:v libx264 -profile:v main -pix_fmt yuv420p -b:v 1500k -g 60 -bsf:v h264_mp4toannexb -f h264 assets/clip.h264
ls -l assets
