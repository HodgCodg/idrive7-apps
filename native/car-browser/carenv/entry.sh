#!/bin/sh
# as root: shape the link (NETEM, e.g. "delay 40ms 10ms rate 25mbit"), then run the app as the given user
[ -n "$NETEM" ] && tc qdisc add dev eth0 root netem $NETEM 2>/dev/null
exec chroot --userspec="${RUN_AS:-1000:1000}" / env HOME=/tmp "$@"
