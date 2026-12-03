#!/bin/bash
# YouTube's TV interface in cbweb + Chrome in the car container: does a video play, how many pictures a second reach
# the frame file, and at what CPU. CARENV_CPU=goldmont runs both on the emulated car CPU.
#   yt-tv.sh <out dir for pictures>
cd "$(dirname "$0")/.."; OUT=$1; mkdir -p "$OUT"
W=""; [ "$CARENV_CPU" = goldmont ] && W="/q -cpu Denverton-v2"
UA='Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.93/6.5 TV Safari/537.36'
cat > /tmp/yt-run.sh <<EOS
#!/bin/sh
mkdir -p /tmp/h; cd /e
seq() { dd if=/dev/shm/web bs=4 skip=4 count=1 2>/dev/null | od -An -tu4 | tr -d ' '; }
snap() { s=\$(dd if=/dev/shm/web bs=4 skip=5 count=1 2>/dev/null | od -An -tu4 | tr -d ' '); dd if=/dev/shm/web bs=1 skip=\$((64 + s*1600*420*3/2)) count=\$((1600*420*3/2)) of=/o/\$1.yuv 2>/dev/null; }
cpu() { for p in \$(ls /proc | grep -E '^[0-9]+$'); do c=\$(tr '\0' ' ' < /proc/\$p/cmdline 2>/dev/null | grep -o 'chrome-headless-shell\|cbweb' | head -1); [ -n "\$c" ] && echo "\$c \$(cut -d' ' -f14,15 /proc/\$p/stat | tr ' ' '+' | bc 2>/dev/null || awk '{print \$14+\$15}' /proc/\$p/stat)"; done; }
{ sleep 3; echo "ua $UA"; echo "go https://www.youtube.com/tv#/watch?v=aqz-KE-bpKQ"; sleep 30; snap 1-open; sleep 20; snap 3-playing;
  s1=\$(seq); c1=\$(cpu); t1=\$(date +%s); sleep 30; s2=\$(seq); c2=\$(cpu); t2=\$(date +%s); snap 4-later
  echo "FPS \$(( (s2 - s1) / (t2 - t1) )) frames=\$((s2 - s1)) in \$((t2 - t1)) s" >&2; echo "CPU1 \$c1" >&2; echo "CPU2 \$c2" >&2; echo stop; sleep 4; } | \
 FONTCONFIG_FILE=/e/fonts.conf HOME=/tmp/h CB_EXEC_WRAP="$W" $W /b/cbweb /dev/shm/web 1600 420 1.25 about:blank -- /e/chrome-headless-shell --no-sandbox --disable-gpu --no-zygote --single-process --disable-dev-shm-usage --hide-scrollbars --disable-extensions --disable-background-networking --user-data-dir=/tmp/h/profile --autoplay-policy=no-user-gesture-required
EOS
chmod +x /tmp/yt-run.sh
docker run --rm --cpuset-cpus=0-3 --memory=600m --memory-swap=800m --tmpfs /tmp:rw,mode=1777,size=512m --dns 127.0.0.9 \
  -v /tmp/yt-run.sh:/run.sh:ro -v "$PWD/out/bin:/b:ro" -v "$PWD/out/engine:/e:ro" -v "$OUT:/o" -v /usr/bin/qemu-x86_64:/q:ro --entrypoint /bin/sh carenv /run.sh 2>&1 | grep -E "^(FPS|CPU|\{|err|url|title)"
for f in "$OUT"/*.yuv; do ffmpeg -v error -y -f rawvideo -pix_fmt yuvj420p -s 1600x420 -i "$f" "${f%.yuv}.png" && rm "$f"; done
