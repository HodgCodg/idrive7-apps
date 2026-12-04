'use strict';
/**
 * pl_index.js - the app's real code (the "payload"). The shell (main.js) loads it through ota.js: either this
 * built-in copy or a newer signed one pushed over the air. It must only use node built-ins, its own pl_*.js files
 * and what the shell hands over in `api` (kit pieces, the PhoneHome queue, native helper runner).
 *
 * create(api) returns { render(), click(name), tab(i), start(), stop() }.
 */
const W = 1600, H = 520;
const ST = require('./pl_selftest');
const AR = require('./pl_audioroute');
const { Video } = require('./pl_video');
const { Tube } = require('./pl_tube');
const { Bridge } = require('./pl_bridge');
const { App } = require('./pl_app');
const { Engine } = require('./pl_engine');
const { Web } = require('./pl_web');
const fs = require('fs');
const path = require('path');

/** how much can the app's data folder hold? (app.json maxDiskUsage asks for 320 MB; does the platform give it?) Once, in 16 MB steps up to 192 MB. */
function quotaProbe(dataDir) {
    const mark = path.join(dataDir, 'quota.json'), tmp = path.join(dataDir, 'quota.tmp');
    try { return JSON.parse(fs.readFileSync(mark, 'utf8')); } catch (e) { /* not measured yet */ }
    const r = { mb: 0, stop: null }, chunk = Buffer.alloc(16 * 1024 * 1024, 1);
    let fd = null;
    try {
        fd = fs.openSync(tmp, 'w');
        for (let i = 0; i < 12; i++) { fs.writeSync(fd, chunk, 0, chunk.length); r.mb += 16; }
        r.stop = 'reached 192 MB';
    } catch (e) { r.stop = e.code || String(e); }
    try { if (fd !== null) fs.closeSync(fd); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    try { fs.writeFileSync(mark, JSON.stringify(r)); } catch (e) { /* ignore */ }
    return r;
}

function create(api) {
    // every logger in the payload also writes to a ring the server can read (GET :8774/dev/state)
    const RING = [], base = api.log;
    const ringLog = {};
    ['info', 'warn', 'error', 'debug'].forEach((k) => {
        ringLog[k] = (m) => { RING.push(new Date().toISOString().slice(11, 23) + ' ' + k[0].toUpperCase() + ' ' + String(m).slice(0, 2000)); if (RING.length > 300) RING.shift(); try { (base[k] || base.info).call(base, m); } catch (e) { /* ignore */ } };
    });
    api = Object.assign({}, api, { log: ringLog });
    const { ctx, log, home, version, kit } = api;
    let drawErr = null, draws = 0;
    const state = { running: false, step: '', report: null, version, note: '' };
    let stopped = false;
    const video = new Video(api);
    const bridge = new Bridge(log);
    let app = null, web = null;
    const tube = new Tube(Object.assign({}, api, { showVideo: () => { if (web) web.close('video started'); if (app) app.page = 'Player'; api.kick(); } }), video, bridge);
    // the payload's own port (the shell's 8773 routes are fixed): the server's requests channel and the video upload
    // the speed-rule switch survives restarts (0 hours = off until switched back on)
    const RULE_FILE = path.join(ctx.dataDir || require('os').tmpdir(), 'speed-rule.json');
    try { const sr = JSON.parse(fs.readFileSync(RULE_FILE, 'utf8')); video.offForever = !!sr.forever; video.offUntil = Number(sr.until) || 0; } catch (e) { /* none saved: on */ }
    const engine = new Engine(api, () => !!tube.proc || !!(web && web.proc));
    web = new Web(Object.assign({}, api, { stopVideo: () => { if (tube.active()) tube.stop('web page opened'); }, videoActive: () => tube.active() }), engine, video);
    let side = null;
    try {
        side = require('http').createServer((q, r) => {
            const u = require('url').parse(q.url, true);
            try {
                if (u.pathname.indexOf('/tube/') === 0) return tube.handle(q, r, u);
                if (u.pathname === '/req' || u.pathname === '/resp') return bridge.handle(q, r, u);
                if (u.pathname.indexOf('/web/') === 0) return engine.handle(q, r, u);
                if (u.pathname === '/dev/web') {   // open the Web tab on a page (the console's "Open on car")
                    app.webOpen(String(u.query.url || ''), true); app.tab(1);
                    r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify({ ok: true }));
                }
                if (u.pathname === '/dev/state') {   // read only: what the screen holds, and the log
                    const st = { page: app.page, edit: app.edit, draws, drawErr, parked: api.parked(), bridge: { connected: bridge.connected(), queued: bridge.q.length, waiting: bridge.waiting.size },
                        yt: { busy: app.yt.busy, error: app.yt.error, starting: app.yt.starting, q: app.yt.q, results: app.yt.results.length, top: app.yt.top },
                        web: { title: app.web.doc && app.web.doc.title, items: app.web.doc && app.web.doc.items.length, error: app.web.error },
                        live: web.state(), tube: tube.state(), engine: engine.state(), log: RING.slice(-(Number(u.query.n) || 200)) };
                    r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end(JSON.stringify(st));
                }
                if (u.pathname === '/dev/speed-rule') {   // ?off_hours=N (1-12) off for N hours; ?off_hours=0 off until ?on=1; no arguments: read only
                    if (u.query.on) { video.offUntil = 0; video.offForever = false; }
                    else if (u.query.off_hours !== undefined) {
                        const h = Math.min(12, Math.max(0, Number(u.query.off_hours) || 0));
                        video.offForever = h === 0; video.offUntil = h ? Date.now() + h * 3600000 : 0;
                    }
                    if (u.query.on || u.query.off_hours !== undefined) {
                        try { fs.writeFileSync(RULE_FILE, JSON.stringify({ until: video.offUntil || 0, forever: !!video.offForever })); } catch (e) { log.warn('speed rule save: ' + e); }
                        log.warn('speed rule ' + (video.offForever ? 'OFF until switched on' : video.ruleOff() ? 'OFF until ' + new Date(video.offUntil).toISOString() : 'ON'));
                        api.kick();
                    }
                    r.writeHead(200, { 'Content-Type': 'application/json' });
                    return r.end(JSON.stringify({ off: video.ruleOff(), forever: !!video.offForever, until: !video.offForever && video.ruleOff() ? new Date(video.offUntil).toISOString() : null }));
                }
            } catch (e) { log.error('side: ' + ((e && e.stack) || e)); r.writeHead(500); return r.end(String(e)); }
            r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ ok: true, payload: api.payloadInfo() }));
        });
        side.on('error', (e) => log.warn('side port: ' + e.message));
        side.listen(8774, '127.0.0.1');
    } catch (e) { log.warn('side port: ' + e); }
    const repaint = () => api.kick();

    async function run(why) {
        if (state.running || stopped) return;
        state.running = true; state.step = why;
        log.info('self-test start (' + why + ')');
        repaint();
        try {
            const report = await ST.run(ctx, log, { version, why });
            state.step = 'sound routes';
            try { report.audioRoute = await AR.probe(ctx, log, 6000); } catch (e) { report.audioRoute = { error: String((e && e.stack) || e) }; }
            try { report.audioManager = await AR.manager(ctx, log); } catch (e) { report.audioManager = { error: String(e) }; }
            try { report.native = await api.native('cbprobe', [], { timeout: 10000 }); } catch (e) { report.native = { error: String(e) }; }
            // the GPU's hardware video decoder: reachable (car-browser-gpu tool), and which profiles it decodes
            try { report.vaapi = await api.native('cbva', [], { timeout: 10000 }); } catch (e) { report.vaapi = { error: String(e) }; }
            try { report.quota = quotaProbe(ctx.dataDir); } catch (e) { report.quota = { error: String(e) }; }
            report.payload = api.payloadInfo();
            state.report = report;
            home.save('selftest-' + report.started.replace(/[:.]/g, '-') + '.json', report);
        } catch (e) { log.error('self-test: ' + ((e && e.stack) || e)); }
        state.running = false; state.step = '';
        repaint();
    }

    async function sound() {
        if (state.running || state.toning) return;
        state.toning = true; state.note = 'Sound test: listen for a short tone...'; repaint();
        try {
            const tone = await AR.tone(ctx, log, (m) => { state.note = m; repaint(); });
            if (state.report) state.report.tone = tone;
            home.save('tone-' + tone.when.replace(/[:.]/g, '-') + '.json', { kind: 'car-browser-tone', version, payload: api.payloadInfo(), tone, audioRoute: state.report && state.report.audioRoute });
            state.note = 'Sound test done: did you hear a tone? (the result was sent)';
        } catch (e) { log.error('tone: ' + ((e && e.stack) || e)); state.note = 'Sound test failed: ' + e; }
        state.toning = false; repaint();
    }

    function videoTest() {
        if (video.state.playing || tube.proc) return;
        video.start(20, (res) => { home.save('video-' + res.when.replace(/[:.]/g, '-') + '.json', { kind: 'car-browser-video', version, payload: api.payloadInfo(), video: res }); repaint(); });
        repaint();
    }

    app = new App({ api, bridge, video, tube, live: web, G: kit.G, ST, runTests: () => run('button'), soundTest: sound, videoTest,
        status: () => ({ code: (api.payloadInfo().content || 'built in'), note: state.note, running: state.running, step: state.step, report: state.report }) });
    // the drawn page has these jobs now: leave the HMI bar's test buttons out where the kit runs the screen
    try { ctx.hideButton('BTN_RUN'); ctx.hideButton('BTN_SOUND'); } catch (e) { /* older kit */ }
    // the live page takes taps and drags that hit none of the app's own buttons
    try { ctx.onTap((x, y) => app.onTap(x, y)); ctx.onScroll((dy) => app.onScroll(dy)); } catch (e) { log.warn('no touch hooks: ' + e); }

    // one probe per start (phones home): memory limits, disk room, and any web engine already on the head unit
    setTimeout(() => {
        const sh = [
            'echo "== cgroup"; cat /proc/self/cgroup',
            'for c in $(grep -o "memory:.*" /proc/self/cgroup | cut -d: -f2); do d=/sys/fs/cgroup/memory$c; echo "$d"; for f in memory.limit_in_bytes memory.usage_in_bytes memory.max_usage_in_bytes memory.memsw.limit_in_bytes memory.soft_limit_in_bytes; do echo "$f $(cat $d/$f 2>&1)"; done; p=$(dirname $d); echo "parent $p"; for f in memory.limit_in_bytes memory.usage_in_bytes; do echo "$f $(cat $p/$f 2>&1)"; done; done',
            'echo "== v2"; cat /sys/fs/cgroup/memory.max 2>&1 | head -2',
            'echo "== meminfo"; head -5 /proc/meminfo; grep -i swap /proc/meminfo',
            'echo "== df"; df -k ' + JSON.stringify(ctx.dataDir) + ' /tmp /dev/shm /var /opt 2>&1',
            'echo "== chrmsock"; ls -la /tmp/chrmsock 2>&1; ls -la /tmp | head -60',
            'echo "== engines"; find /usr /opt /lib /app* /oap* -xdev -maxdepth 7 \\( -iname "*.pak" -o -iname "libcef*" -o -iname "*chrom*" -o -iname "*QtWebEngine*" -o -iname "libWPE*" -o -iname "libwebkit*" -o -iname "libnss3*" -o -iname "libQt5Web*" -o -iname "*webview*" -o -iname "*browser*" \\) 2>/dev/null | head -150',
            'echo "== procs"; ps -eo pid,user,rss,comm 2>/dev/null | sort -k3 -n -r | head -40 || ls /proc | head',
            'echo "== qt"; ls /usr/lib/libQt5* 2>/dev/null | head -60',
            'echo "== glibc"; ls -la /lib/libc.so.6 /lib/libc-2* 2>&1',
            'M=/sys/fs/cgroup/memory$(grep -o "memory:.*" /proc/self/cgroup | cut -d: -f2); echo "== pool $M"; for f in memory.memsw.usage_in_bytes memory.memsw.max_usage_in_bytes memory.failcnt memory.memsw.failcnt; do echo "$f $(cat $M/$f 2>&1)"; done; echo "-- oom_control"; cat $M/memory.oom_control; echo "-- stat"; grep -E "^(total_)?(cache|rss|shmem|swap|mapped_file|inactive_file|active_file) " $M/memory.stat',
            'M=/sys/fs/cgroup/memory$(grep -o "memory:.*" /proc/self/cgroup | cut -d: -f2); echo "== pool members"; for p in $(cat $M/cgroup.procs); do echo "$p $(cat /proc/$p/comm 2>/dev/null) $(grep -E "VmRSS|VmSwap" /proc/$p/status 2>/dev/null | tr -s " \\t" " " | tr "\\n" " ") $(tr "\\0" " " < /proc/$p/cmdline 2>/dev/null | cut -c1-120)"; done',
            'M=/sys/fs/cgroup/memory$(grep -o "memory:.*" /proc/self/cgroup | cut -d: -f2); echo "== tmpfs charge"; b=$(cat $M/memory.memsw.usage_in_bytes); dd if=/dev/zero of=/tmp/cb-charge bs=1048576 count=50 2>&1 | tail -1; a=$(cat $M/memory.memsw.usage_in_bytes); rm -f /tmp/cb-charge; echo "memsw before $b after $a delta_MB $(( (a-b)/1048576 ))"',
            'echo "== thp"; cat /sys/kernel/mm/transparent_hugepage/enabled /sys/kernel/mm/transparent_hugepage/defrag 2>&1; grep -E "AnonHugePages|Rss|Swap" /proc/self/smaps_rollup /proc/$PPID/smaps_rollup 2>&1 | head -12',
            'echo "== audio (can the app reach the sound device itself?)"; id; ls -la /dev/snd 2>&1; cat /proc/asound/cards /proc/asound/pcm 2>&1 | head -40; for f in /dev/snd/pcmC*p; do [ -w "$f" ] && echo "writable $f" || echo "not writable $f"; done; ls -la /etc/asound.conf /etc/alsa /usr/share/alsa 2>&1 | head -20; head -150 /etc/asound.conf 2>&1; ls /usr/lib/alsa-lib 2>&1 | head -30; which aplay amixer pactl pulseaudio 2>&1; ls -la /run/pulse /var/run/pulse /tmp/pulse* /run/user 2>&1 | head; env | grep -i -E "pulse|alsa|audio"',
            'echo "== gpu (can the app open the hardware video decoder?)"; ls -la /dev/dri /dev/dri/by-path 2>&1; for f in /dev/dri/*; do [ -r "$f" ] && [ -w "$f" ] && echo "usable $f" || echo "not usable $f"; done; cat /sys/kernel/debug/dri/0/name 2>&1 | head -2; ls /sys/class/drm 2>&1; cat /sys/class/drm/card0/device/uevent 2>&1 | head -5; grep -E "^(i915|drm|video|render|mfx)" /proc/modules 2>&1 | head; grep -E "video|render" /etc/group 2>&1; ls -la /usr/lib/dri /usr/lib/x86_64-linux-gnu/dri /usr/lib64/dri 2>&1 | head -20; ls /usr/lib 2>&1 | grep -i -E "^libva|^libdrm|^libmfx|^libigfx|^libigd|^libgst|^libEGL|^libGLES|^libwayland|^libmedia|iHD|i965|^libav" | head -60; ls /usr/lib/gstreamer-1.0 2>&1 | grep -i -E "va|vaapi|msdk|mfx|v4l|h264|avdec|libav|omx|wayland" | head -30; which vainfo gst-launch-1.0 gst-inspect-1.0 2>&1; vainfo 2>&1 | head -40; ls -la /dev/video* /dev/v4l* 2>&1 | head; ps -eo user,args 2>/dev/null | grep -i -E "carplay|cplay|weston|wayland|lsm|video|media" | grep -v grep | head -20; ls -la /run/wayland* /tmp/wayland* /run/user/*/wayland* 2>&1 | head',
            'echo "== audio route (how BMW media sound reaches the speakers)"; cat /proc/asound/devices 2>&1; for f in /proc/asound/card0/pcm*/info; do echo "-- $f"; cat $f 2>&1 | head -8; done; ls /proc/asound/card0 2>&1; ls -la /usr/share/alsa/alsa.conf.d /usr/share/alsa/pcm /usr/share/alsa/cards 2>&1 | head -40; for f in /usr/share/alsa/alsa.conf.d/*; do echo "-- $f"; head -60 "$f"; done 2>&1 | head -200; grep -E "^(audio|mgu_audio|pulse|ent_audiomanager)" /etc/group; ls -la /usr/lib/alsa-lib 2>&1; strings /usr/lib/alsa-lib/libasound_module_pcm_smartx.so 2>/dev/null | grep -i -E "/run|/dev|/tmp|shm|sock|smartx|conf|someip|fifo|channel|sink|source|stream|route" | sort -u | head -80; ls -la /run 2>&1 | grep -i -E "audio|smartx|alsa|sound|pulse|am_|routing"; ls -la /dev/shm 2>&1 | head -40; for f in $(grep -l -i -E "audio|smartx|alsarouting|waveplayer" /lib/systemd/system/*.service /etc/systemd/system/*.service 2>/dev/null | head -12); do echo "-- $f"; grep -E "^(User|Group|SupplementaryGroups|ExecStart|Environment)" "$f"; done',
            'echo "== disk use in the data folder (room for a bigger browser engine)"; du -sk ' + JSON.stringify(ctx.dataDir) + '/* 2>/dev/null | sort -n | tail -8',
            'echo "== audio router (written by the car-browser-gpu tool)"; cat /run/car-browser-gpu/audio.txt 2>&1 | head -200',
            'echo "== smartx routing (/etc/smartx_config.txt)"; ls -la /etc/smartx_config.txt /usr/share/audiomanager 2>&1; head -400 /etc/smartx_config.txt 2>&1; cat /etc/tmpfiles.d/15-run-smartx.conf 2>&1; grep -E "^(User|Group|SupplementaryGroups|ExecStart|Environment)" /etc/systemd/system/multi-user.target.wants/audiomanager.service /etc/systemd/system/multi-user.target.wants/alsaroutingadapters.service 2>&1',
            'echo "== car-browser-gpu tool"; ls -la /var/opt/car-browser-gpu /var/opt/car-browser-gpu/current/ 2>&1 | head -20; grep version /var/opt/car-browser-gpu/current/component.json 2>&1; ls -la /run/car-browser-engine /run/car-browser-gpu /var/opt/public/car-browser-engine 2>&1; ls -la /etc/systemd/system/*car-browser* /etc/systemd/system/*/*car-browser* 2>&1; ps -eo user,args 2>/dev/null | grep -i engine-service | grep -v grep',
            'echo "== store (why tool downloads fail)"; df -k /var/opt /var /var/opt/public /tmp 2>&1; ls -la /var/opt 2>&1 | head -40; for d in /var/opt/mgu-store /var/opt/mgu-deploy /var/opt/mgu-updater /var/opt/public/mgu-store; do [ -d $d ] && { echo "-- $d"; ls -la $d 2>&1 | head -15; }; done; for f in $(find /var/opt /var/log /tmp -maxdepth 4 \\( -iname "*deploy*.log" -o -iname "*updater*.log" -o -iname "*store*.log" -o -iname "*mgu-deploy*" \\) 2>/dev/null | head -10); do echo "-- $f"; [ -f $f ] && tail -40 $f 2>&1; done; du -sk /var/opt/* 2>/dev/null | sort -n | tail -10',
            'echo "== engine installer service"; for f in /etc/systemd/system/car-browser-engine.service /etc/systemd/system/car-browser-engine.service.d/*; do echo "-- $f"; cat $f 2>&1; done; ls -la /var/opt/car-browser-gpu/current/ /run/car-browser-engine /var/opt/public/car-browser-engine 2>&1; tail -40 /run/car-browser-engine/log 2>&1; systemctl status car-browser-engine --no-pager 2>&1 | head -15',
            'echo "== uplink (what the Store tool mgu-uplink and Tailscale do to the car network)"; for f in /etc/systemd/system/mgu-uplink.service /etc/systemd/system/mgu-uplink.service.d/* /etc/systemd/system/iteriodev-tailscale.service /etc/systemd/system/iteriodev-tailscale.service.d/*; do echo "-- $f"; grep -v -i -e key -e token -e secret -e pass $f 2>&1; done; ls -la /var/opt/mgu-uplink /var/opt/mgu-uplink/current/ 2>&1 | head -40; echo "-- routes"; cat /proc/net/route; echo "-- resolv"; cat /etc/resolv.conf; ls -la /etc/resolv.conf; ps -eo user,pid,args 2>/dev/null | grep -i -e uplink -e tailscale -e dnsmasq -e connman -e resolv | grep -v grep | cut -c1-200',
            'echo "== store updater state (download errors)"; ls -laR /var/opt/mgu-updater/state 2>&1 | head -60; for f in $(find /var/opt/mgu-updater/state /var/opt/mgu-uplink -maxdepth 3 -type f \\( -name "*.json" -o -name "*.log" -o -name "*.txt" \\) -size -200k 2>/dev/null | head -20); do echo "-- $f"; tail -c 3000 $f 2>&1 | grep -v -i -e token -e secret -e password -e authorization; echo; done; cat /proc/net/route; ip -4 addr 2>/dev/null | grep -E "inet |^[0-9]" | cut -c1-120',
            'echo "== usb network (can a USB Ethernet adapter work?)"; uname -r; for m in r8152 ax88179_178a asix cdc_ether cdc_ncm usbnet rndis_host ipheth; do printf "%s: " $m; (ls /sys/module/$m >/dev/null 2>&1 && echo loaded) || (find /lib/modules/$(uname -r) -name "$m.ko*" 2>/dev/null | head -1 | grep . || echo absent); done; for d in /sys/bus/usb/devices/*; do [ -f $d/idVendor ] && echo "usb $(cat $d/idVendor):$(cat $d/idProduct) $(cat $d/manufacturer 2>/dev/null) $(cat $d/product 2>/dev/null) drivers: $(ls -d $d/*/driver 2>/dev/null | while read l; do basename $(readlink $l); done | tr \"\\n\" \" \")"; done; ls /sys/class/net; grep -i -E "usb|eth|lte|adapter" /var/opt/mgu-uplink/current/mgu-uplink.conf 2>&1 | grep -v -i -e key -e pass -e psk | head -30; cat /var/opt/mgu-uplink/mgu-uplink.settings.conf 2>&1',
            'echo "== tools"; for t in tar gunzip gzip unzip xz zstd busybox patchelf; do echo "$t: $(command -v $t)"; done; busybox 2>&1 | head -2; tar --help 2>&1 | head -3',
            'echo "== cpu bench"; cat /proc/loadavg; s=$(date +%s%N); i=0; while [ $i -lt 200000 ]; do i=$((i+1)); done; e=$(date +%s%N); echo "sh loop 200k: $(( (e-s)/1000000 )) ms"; s=$(date +%s%N); dd if=/dev/zero bs=1048576 count=200 2>/dev/null | gzip -1 > /dev/null; e=$(date +%s%N); echo "gzip -1 200MB zeros: $(( (e-s)/1000000 )) ms"',
        ].join('; ');
        require('child_process').execFile('/bin/sh', ['-c', sh], { timeout: 60000, maxBuffer: 4 << 20 }, async (err, out, errout) => {
            // the same Node 8 work on the car and on the server compares CPUs (busybox sh vs dash would not)
            const bench = {};
            try {
                const c = require('crypto'), buf = Buffer.alloc(32 << 20, 7);
                let t = Date.now(); c.createHash('sha256').update(buf).digest(); bench.sha256_32MB_ms = Date.now() - t;
                t = Date.now(); let x = 0; for (let i = 0; i < 2e7; i++) x = (x + i * 7) % 1000003; bench.jsloop_20M_ms = Date.now() - t; bench.x = x;
                t = Date.now(); const o = []; for (let i = 0; i < 3e5; i++) o.push({ i, s: 'k' + i }); JSON.parse(JSON.stringify(o)); bench.json_300k_ms = Date.now() - t;
            } catch (e) { bench.error = String(e); }
            // the media player's own method names (pause / seek for a Store release that declares them); listed, not called
            const listMp = async () => {
                try {
                    const p = await ctx.signals.proxy('de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer', 'OapGenericMedia');
                    const names = new Set();
                    for (let o = p; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) Object.getOwnPropertyNames(o).forEach((n) => names.add(n));
                    const inner = ['_methods', 'methods', 'interface', '_interface', 'spec', '_spec'].map((k) => p[k]).filter(Boolean).map((v) => { try { return JSON.stringify(v).slice(0, 4000); } catch (e) { return String(v); } });
                    return { names: Array.from(names).slice(0, 300), inner };
                } catch (e) { return { error: String(e) }; }
            };
            bench.mediaPlayer = await listMp();
            const rep = { kind: 'car-browser-probe', version, bench, when: new Date().toISOString(), payload: api.payloadInfo(), err: err ? String(err) : null, out: String(out), stderr: String(errout).slice(0, 4000) };
            try { home.save('probe-' + rep.when.replace(/[:.]/g, '-') + '.json', rep); log.info('probe saved (' + rep.out.length + ' bytes)'); } catch (e) { log.warn('probe save: ' + e); }
        });
    }, 8000);

    const render = async () => {
        if (stopped) return;
        const cv = ctx.canvas(W, H) || new kit.Canvas(W, H);
        try { app.draw(cv, ctx.theme()); draws++; } catch (e) {
            const m = String((e && e.stack) || e);
            if (m !== drawErr) log.error('draw (' + app.page + '): ' + m);
            drawErr = m;
            try { cv.fillRect(0, 44, W, 60, '#401010'); cv.text('Draw error: ' + String(e && e.message).slice(0, 120), 24, 84, 22, '#ffffff', {}); } catch (e2) { /* ignore */ }
        }
        await ctx.ui.image('MAIN_GFX', cv);
    };

    return {
        render,
        click(name) {
            if (name === 'BTN_RUN') return run('button');
            if (name === 'BTN_SOUND') return sound();
            if (name === 'BTN_PAGE') { app.nextPage(); return render(); }
        },
        tab(i) { app.tab(i); return render(); },
        run,   // the server's /cb/run
        start() { return run('app start'); },
        stop() { stopped = true; try { web.close('app code replaced'); } catch (e) { /* ignore */ } try { engine.close(); } catch (e) { /* ignore */ } try { tube.stop('app code replaced'); } catch (e) { /* ignore */ } try { side && side.close(); } catch (e) { /* ignore */ } },
    };
}

module.exports = { create };
