#!/bin/sh
# car-browser-gpu: read-only network check for the Car Browser report (why a phone hotspot passes no data).
# Fixed commands only; nothing is changed. Lines that look like secrets are dropped.
{
echo "== time"; date -u
echo "== ip addr"; ip addr 2>&1
echo "== ip route (all tables)"; ip route show table all 2>&1 | head -120
echo "== ip rule"; ip rule 2>&1
echo "== iptables"; iptables -S 2>&1 | head -150; echo "-- nat"; iptables -t nat -S 2>&1 | head -80; echo "-- mangle"; iptables -t mangle -S 2>&1 | head -60
echo "== resolv"; cat /etc/resolv.conf 2>&1; ls -la /etc/resolv.conf
echo "== wifi"; for i in /var/run/wpa_supplicant/* /run/wpa_supplicant/* /run/mgu-uplink/* ; do [ -S "$i" ] && { echo "-- $i"; wpa_cli -p "$(dirname $i)" -i "$(basename $i)" status 2>&1; }; done
iw dev 2>&1 | head -40
echo "== mgu-uplink config"; cat /var/opt/mgu-uplink/current/mgu-uplink.conf /var/opt/mgu-uplink/mgu-uplink.settings.conf 2>&1; ls -la /var/opt/mgu-uplink/apps.d /var/opt/mgu-uplink/uids.d /var/opt/mgu-uplink/wifi 2>&1; cat /var/opt/mgu-uplink/apps.d/* /var/opt/mgu-uplink/uids.d/* 2>&1 | head -60
echo "== mgu-uplink journal"; journalctl -u mgu-uplink --no-pager -n 300 2>&1
echo "== tailscale journal"; journalctl -u iteriodev-tailscale --no-pager -n 60 2>&1
echo "== network services"; systemctl list-units --no-pager --type=service 2>&1 | grep -i -E "net|wlan|wifi|wpa|dhcp|uplink|tether|dns|connman|tailscale|carplay|iap" | head -40
echo "== system journal (network)"; journalctl --no-pager -n 4000 2>&1 | grep -i -E "uplink|wlan0|wpa|dhcp|172\.20\.10|hotspot|tether|ipheth|carplay" | tail -150
} 2>&1 | grep -v -i -E "psk|passphrase|password|secret|token|private.?key|authkey"
