#!/bin/sh
# browser-mgu-probe.sh - READ-ONLY look at the head unit for the Car Browser (web + YouTube) feasibility
# check. Changes nothing. Run it ON the unit, from your PC:
#
#   ssh root@<unit-ip> 'sh -s' < kit/tools/browser-mgu-probe.sh > browser-probe.txt 2>&1
#
# and send browser-probe.txt back. It answers the three things the design depends on:
#   A. AUDIO  - can anything on the unit play sound into the car's speakers? (sound cards, who owns them)
#   B. VIDEO  - CPU model/flags (software H.264 decode budget), /dev/shm room, the renderer's video support
#   C. NETWORK - how a program on the unit reaches the internet / the tailnet (uplink, SOCKS5 file, routes)
section() { printf '\n===== %s =====\n' "$1"; }
run() { printf '$ %s\n' "$*"; sh -c "$*" 2>&1 | head -${LINES_MAX:-60}; }

section "identity"
run 'date; uname -a; id; uptime'

section "A1. sound cards the kernel knows"
run 'cat /proc/asound/cards'
run 'ls -l /dev/snd'
run 'cat /proc/asound/pcm'
run 'for c in /proc/asound/card*; do echo "-- $c"; cat $c/id; ls $c; done'

section "A2. who has the sound devices open right now"
run 'for p in /proc/[0-9]*; do ls -l $p/fd 2>/dev/null | grep -q "/dev/snd" && echo "$(basename $p) $(tr "\0" " " < $p/cmdline | cut -c1-120)"; done'
run 'which aplay arecord speaker-test pactl pw-cli gst-launch-1.0 ffmpeg ffplay 2>&1'

section "A3. audio-looking services and processes"
run 'systemctl list-units --type=service --all 2>/dev/null | grep -i -E "audio|sound|alsa|pulse|media|avb|stream|a2b|bluez|btaudio"'
run 'ps -eo pid,user,args 2>/dev/null | grep -i -E "audio|alsa|pulse|mediaengine|avb|stream" | grep -v grep | cut -c1-160'

section "A4. alsa config"
run 'ls /etc/alsa /usr/share/alsa 2>/dev/null; cat /etc/asound.conf ~/.asoundrc 2>/dev/null'
run 'ls /usr/lib/alsa-lib /usr/lib/x86_64-linux-gnu/alsa-lib 2>/dev/null | head -30'

section "B1. cpu"
run 'grep -m1 "model name" /proc/cpuinfo; nproc; grep -m1 flags /proc/cpuinfo | tr " " "\n" | grep -E "^(sse4_1|sse4_2|ssse3|avx|avx2|aes|pclmulqdq)$" | tr "\n" " "'
run 'cat /proc/loadavg; free -m'
run 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>&1'

section "B2. /dev/shm (video frames go here) and disk"
run 'df -h /dev/shm /var/opt /tmp 2>&1'
run 'ls -l /dev/shm | head -20'

section "B3. the renderer and its video support"
run 'systemctl status mgu-renderd idrive7-renderd 2>&1 | head -30'
run 'ls -l /run/mgu-renderd /var/opt/mgu-renderd 2>&1 | head -30'
run 'ls /var/opt/public/oap 2>&1 | head -30'

section "B4. what H.264 decoders exist (software / VA-API)"
run 'ls /usr/lib/x86_64-linux-gnu 2>/dev/null | grep -i -E "libva|avcodec|openh264|x264|gst" | head -20'
run 'ls /dev/dri 2>&1; which vainfo 2>&1'

section "C1. network: addresses and routes"
run 'ip -br addr 2>&1 || ifconfig 2>&1'
run 'ip route 2>&1; ip rule 2>&1'
run 'cat /etc/resolv.conf 2>&1'

section "C2. uplink / tailscale / socks"
run 'systemctl list-units --type=service --all 2>/dev/null | grep -i -E "uplink|tailscale|screencast|renderd|drplay"'
run 'ls -l /var/opt/iteriodev-tailscale 2>&1 | head -20'
run 'cat /var/opt/iteriodev-tailscale/socks5-port 2>&1'
run 'ss -ltnp 2>&1 | head -40'

section "C3. can a program reach out? (3 s timeouts; nothing is sent beyond a TCP connect)"
run 'which nc wget curl busybox 2>&1'
run 'timeout 3 nc -vz 100.73.22.59 22 2>&1; echo "rc=$?"'
run 'timeout 3 nc -vz 140.82.112.3 443 2>&1; echo "rc=$?"'

section "done"
date
