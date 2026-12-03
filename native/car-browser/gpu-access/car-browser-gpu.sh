#!/bin/sh
# car-browser-gpu: apps may open the GPU's render node (/dev/dri/renderD*: decoding and drawing, no display control),
# as on a desktop Linux. card0 (the display) and the video group's access stay as they were.
for f in /dev/dri/renderD*; do
    [ -c "$f" ] || continue
    chmod o+rw "$f" && echo "car-browser-gpu: $f open to apps ($(ls -l "$f"))"
done
exit 0
