#!/bin/sh
# car-browser-gpu: apps may open the GPU's render node (/dev/dri/renderD*: decoding and drawing, no display control),
# as on a desktop Linux. card0 (the display) and the video group's access stay as they were.
# It also writes, read-only for apps, what the audio router (SmartXbar) offers: its ports in /run/smartx and its
# configuration, so the app's report can show which port reaches the speakers. Nothing about audio is changed.
for f in /dev/dri/renderD*; do
    [ -c "$f" ] || continue
    chmod o+rw "$f" && echo "car-browser-gpu: $f open to apps ($(ls -l "$f"))"
done
O=/run/car-browser-gpu; mkdir -p "$O"; chmod 0755 "$O"
{
    echo "== /run/smartx"; ls -la /run/smartx 2>&1
    echo "== smartx config files"; find /etc /usr/share /var/opt -maxdepth 4 \( -iname "*smartx*" -o -iname "*audiomanager*" -o -iname "*routing*" \) 2>/dev/null | head -60
    echo "== audio services"; ps -eo user,group,args 2>/dev/null | grep -i -E "smartx|audio|alsa|avb|dsp|waveplayer|mediaplayer|media" | grep -v grep | head -40
    for p in $(pgrep -f -i "smartx|audiomanager|alsaroutingadapter" 2>/dev/null | head -6); do echo "-- pid $p $(tr '\0' ' ' < /proc/$p/cmdline | head -c 300)"; ls -la /proc/$p/fd 2>/dev/null | grep -i -E "smartx|snd|shm" | head -20; done
} > "$O/audio.txt" 2>&1
chmod 0644 "$O/audio.txt"
exit 0
