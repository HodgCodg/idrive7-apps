#!/bin/bash
# Chrome's memory under switch sets, as cbweb runs it in the car container (no app): each set loads the same pages
# (time on each, a scroll) and reports Chrome's peak resident + swapped MB and cbweb's statistics.
#   chrome-flags.sh [seconds per page]      (out/bin/cbweb, out/engine)
cd "$(dirname "$0")/.."; T=${1:-20}
BASE="--no-sandbox --disable-gpu --no-zygote --single-process --disable-dev-shm-usage --hide-scrollbars --disable-extensions --disable-background-networking --user-data-dir=/tmp/h/profile --disk-cache-size=30000000"
declare -A SETS=(
  [0-now]=""
  [1-lowend]="--enable-low-end-device-mode"
  [2-v8cap]="--js-flags=--max-old-space-size=128"
  [3-trim]="--disable-features=Translate,OptimizationHints,MediaRouter,BackForwardCache,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,PrivacySandboxSettings4 --disable-component-update --disable-sync --no-pings --disable-breakpad"
  [4-all]="--enable-low-end-device-mode --js-flags=--max-old-space-size=128 --disable-features=Translate,OptimizationHints,MediaRouter,BackForwardCache,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,PrivacySandboxSettings4 --disable-component-update --disable-sync --no-pings --disable-breakpad"
)
for k in $(printf '%s\n' "${!SETS[@]}" | sort); do
  cat > /tmp/cbw-run.sh <<EOF
#!/bin/sh
mkdir -p /tmp/h; cd /e
{ sleep $T; echo "go https://www.youtube.com"; sleep $T; echo "scroll 600"; sleep 3; echo "go https://www.google.com/search?q=bmw+i3"; sleep $T; echo stop; sleep 4; } | \
 FONTCONFIG_FILE=/e/fonts.conf HOME=/tmp/h /b/cbweb /dev/shm/web 1600 420 1.25 https://en.wikipedia.org/wiki/BMW_i3 -- /e/chrome-headless-shell $BASE ${SETS[$k]}
EOF
  chmod +x /tmp/cbw-run.sh
  r=$(docker run --rm --cpuset-cpus=0-3 --memory=600m --memory-swap=800m --tmpfs /tmp:rw,mode=1777,size=512m --dns 127.0.0.9 \
      -v /tmp/cbw-run.sh:/run.sh:ro -v "$PWD/out/bin:/b:ro" -v "$PWD/out/engine:/e:ro" --entrypoint /bin/sh carenv /run.sh 2>/dev/null | grep '^{' | tail -1)
  echo "$k $r"
done
