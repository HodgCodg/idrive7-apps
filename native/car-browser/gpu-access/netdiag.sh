#!/bin/sh
# car-browser-gpu: read-only network check for the Car Browser report (why a phone hotspot passes no data).
# Fixed commands only; nothing is changed. Lines that look like secrets are dropped.
{
echo "== time"; date -u
echo "== ip addr"; ip addr 2>&1
echo "== ip route (all tables)"; ip route show table all 2>&1 | head -120
echo "== ip rule"; ip rule 2>&1
echo "== iptables"; iptables -S 2>&1 | head -150; echo "-- nat"; iptables -t nat -S 2>&1 | head -80; echo "-- mangle"; iptables -t mangle -S 2>&1 | head -60
echo "== uplink table"; for t in 110 111 112; do echo "-- table $t"; ip route show table $t 2>&1 | head -10; done; cat /proc/net/route | head -20
gw=$(ip route 2>/dev/null | sed -n "s/^default via \([0-9.]*\) .*/\1/p" | head -1)
B=$(command -v busybox)
have() { [ -n "$B" ] && "$B" --list 2>/dev/null | grep -qx "$1"; }
probe() {   # $1 = label, rest = command prefix (empty, or runas for a uid)
  w="$1"; shift
  echo "-- as $w"
  [ -n "$B" ] || { echo "no busybox: no tests"; return; }
  for h in "$gw" 1.1.1.1 8.8.8.8; do [ -n "$h" ] && have ping && [ "$w" = root ] && { "$@" "$B" ping -c 2 -W 2 "$h" >/dev/null 2>&1 && echo "ping $h: ok" || echo "ping $h: FAIL"; }; done
  for h in 1.1.1.1 140.82.112.3; do have nc || { echo "nc missing"; break; }; "$@" "$B" timeout -t 6 "$B" nc -w 5 "$h" 443 </dev/null >/dev/null 2>&1 && echo "tcp $h:443: ok" || echo "tcp $h:443: FAIL"; done
  if have nc; then r=$("$@" "$B" timeout -t 8 "$B" sh -c 'printf "GET / HTTP/1.0\r\nHost: 1.1.1.1\r\n\r\n" | '"$B"' nc -w 6 1.1.1.1 80' 2>/dev/null | head -1); case "$r" in HTTP/*) echo "http 1.1.1.1 reply: $r";; *) echo "http 1.1.1.1: FAIL (no reply)";; esac; fi
  have ping || echo "ping missing"; [ "$w" = root ] || echo "(no ping as $w: busybox ping needs root)"
}
echo "== reachability (root: the unit's own routes; uid 3910: the uplink's routes, as Tailscale)"
echo "gateway $gw"
probe root
R=/var/opt/iteriodev-tailscale/current/runas; if [ -x "$R" ] && [ -n "$B" ] && [ "$("$R" 3910:3910 "$B" id -u 2>/dev/null)" = 3910 ]; then probe "uid 3910" "$R" 3910:3910; else echo "-- as uid 3910: not run (runas missing or did not switch)"; fi
echo "== resolv"; cat /etc/resolv.conf 2>&1; ls -la /etc/resolv.conf
echo "== wifi"; for i in /var/run/wpa_supplicant/* /run/wpa_supplicant/* /run/mgu-uplink/* ; do [ -S "$i" ] && { echo "-- $i"; wpa_cli -p "$(dirname $i)" -i "$(basename $i)" status 2>&1; }; done
iw dev 2>&1 | head -40
echo "== mgu-uplink config"; cat /var/opt/mgu-uplink/current/mgu-uplink.conf /var/opt/mgu-uplink/mgu-uplink.settings.conf 2>&1; ls -la /var/opt/mgu-uplink/apps.d /var/opt/mgu-uplink/uids.d /var/opt/mgu-uplink/wifi 2>&1; cat /var/opt/mgu-uplink/apps.d/* /var/opt/mgu-uplink/uids.d/* 2>&1 | head -60
echo "== mgu-uplink journal"; journalctl -u mgu-uplink --no-pager -n 300 2>&1
echo "== tailscale journal"; journalctl -u iteriodev-tailscale --no-pager -n 60 2>&1
echo "== network services"; systemctl list-units --no-pager --type=service 2>&1 | grep -i -E "net|wlan|wifi|wpa|dhcp|uplink|tether|dns|connman|tailscale|carplay|iap" | head -40
echo "== system journal (network)"; journalctl --no-pager -n 4000 2>&1 | grep -i -E "uplink|wlan0|wpa|dhcp|172\.20\.10|hotspot|tether|ipheth|carplay" | tail -150
} 2>&1 | grep -v -i -E "psk|passphrase|password|secret|token|private.?key|authkey"
