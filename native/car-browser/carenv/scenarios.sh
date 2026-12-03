#!/bin/bash
# one baseline in the car container (app-exec.js running under emu.js): idle, a live web page, a YouTube video; 60 s each
# usage: CARENV_LOG=file scenarios.sh [seconds]
cd "$(dirname "$0")"; S=${1:-60}; R=../../../deploy/car-browser-receiver
python3 measure.py idle $S
curl -s -m 5 "127.0.0.1:8774/dev/web?url=en.wikipedia.org/wiki/BMW_i3" >/dev/null; sleep 15
python3 measure.py web-wikipedia $S
curl -s -m 5 "127.0.0.1:8774/dev/web?url=https://www.youtube.com" >/dev/null; sleep 15
python3 measure.py web-youtube $S
curl -s -m 5 -X POST 127.0.0.1:8774/tube/stop >/dev/null   # (none) and leave the web: a video ends Chrome anyway
(cd $R && PYTHONDONTWRITEBYTECODE=1 timeout $((S+60)) python3 -c "
import importlib.util,sys,threading
s=importlib.util.spec_from_file_location('proxy','proxy.py');p=importlib.util.module_from_spec(s);sys.argv=['proxy'];s.loader.exec_module(p)
p.yt_play('127.0.0.1','aqz-KE-bpKQ',0)" >/dev/null 2>&1 &)
sleep 20
python3 measure.py video-720p $S
curl -s -m 5 -X POST 127.0.0.1:8774/tube/stop >/dev/null
