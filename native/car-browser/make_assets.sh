#!/bin/sh
# Test media for the payload's assets/ (not in git: regenerate). Needs ffmpeg on the build host.
# 20 s, 720p30 H.264 test pattern whose screen flashes white for 0.1 s at every whole second, with a 1 kHz beep at the
# same moments (clip.wav, 48 kHz stereo 16-bit): picture/sound sync can be judged by eye and ear.
set -eu
cd "$(dirname "$0")"; mkdir -p assets
ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=1280x720:rate=30" -t 20 \
  -vf "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t\,1)\,0.1)'" \
  -c:v libx264 -profile:v main -pix_fmt yuv420p -b:v 1500k -g 60 -bsf:v h264_mp4toannexb -f h264 assets/clip.h264
ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=1000:sample_rate=48000:duration=20" \
  -af "volume=enable='gte(mod(t\,1)\,0.1)':volume=0,volume=2" -ac 2 -c:a pcm_s16le assets/clip.wav
ls -l assets
