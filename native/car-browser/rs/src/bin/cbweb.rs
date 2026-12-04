//! cbweb: a live web page ON THE HEAD UNIT. Runs Chrome (chrome-headless-shell) with --remote-debugging-pipe, takes
//! its screencast (a JPEG each time the page changes), decodes it here into the renderer's frame file (the same path as
//! the video), and passes touches and typing to the page.
//!
//!   cbweb <frame file> <W> <H> <zoom> <url> -- <chrome> <chrome args...>
//!
//! The page is W x H pixels on screen, laid out at W/zoom x H/zoom CSS pixels (zoom 1.25: text a quarter larger).
//! Commands on stdin, one per line (x, y, dy in screen pixels of the page area):
//!   go <url or words>   tap <x> <y>   scroll <dy>   text <utf-8>   key <Enter|Backspace|Tab|Escape|ArrowUp|...>
//!   back   forward   reload   stopload   ua <browser ID>   script <JavaScript for every page>   eval <JavaScript>   stop
//! Prints: ready, url <u>, title <t>, loading 0|1, edit 0|1 (a text field has the focus after a tap), mem <KB>,
//! err <m>, and one JSON line of statistics when it ends.

use base64::Engine as _;
use cbnative::mgvf::{self, FrameFile};
use cbnative::netproxy;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, Read, Write};
use std::os::unix::io::FromRawFd;
use std::os::unix::process::CommandExt;
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

enum Ev {
    Cdp(Value),
    Cmd(String),
    Gone,
}

enum Pending {
    Create,
    Attach,
    Edit,
    Eval,
    Ignore,
}

const MIN_FRAME: Duration = Duration::from_millis(66); // at most ~15 pictures a second: the CPU is small

fn say(s: &str) {
    let o = std::io::stdout();
    let mut l = o.lock();
    let _ = writeln!(l, "{}", s.replace('\n', " "));
    let _ = l.flush();
}

/// two pipes as the child's fd 3 (it reads commands) and fd 4 (it writes replies)
fn pipes() -> ([i32; 2], [i32; 2]) {
    let mut a = [0i32; 2];
    let mut b = [0i32; 2];
    unsafe {
        libc::pipe2(a.as_mut_ptr(), libc::O_CLOEXEC);
        libc::pipe2(b.as_mut_ptr(), libc::O_CLOEXEC);
    }
    (a, b)
}

struct Cdp {
    out: std::fs::File,
    id: u64,
    pending: HashMap<u64, Pending>,
    session: Option<String>,
}

impl Cdp {
    fn send(&mut self, page: bool, method: &str, params: Value, p: Pending) {
        self.id += 1;
        let mut m = json!({ "id": self.id, "method": method, "params": params });
        if page {
            match &self.session {
                Some(s) => m["sessionId"] = json!(s),
                None => return,
            }
        }
        self.pending.insert(self.id, p);
        let mut b = serde_json::to_vec(&m).unwrap();
        b.push(0);
        let _ = self.out.write_all(&b);
    }
}

fn url_of(s: &str) -> String {
    let s = s.trim();
    if s.contains("://") || s.starts_with("about:") {
        return s.to_string();
    }
    if !s.contains(' ') && s.contains('.') {
        return format!("https://{}", s);
    }
    let q: String = s
        .bytes()
        .map(|c| match c {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (c as char).to_string(),
            b' ' => "+".into(),
            _ => format!("%{:02X}", c),
        })
        .collect();
    format!("https://www.google.com/search?q={}", q)
}

fn key_code(k: &str) -> (i64, &'static str, &'static str) {
    match k {
        "Enter" => (13, "Enter", "\r"),
        "Backspace" => (8, "Backspace", ""),
        "Tab" => (9, "Tab", ""),
        "Escape" => (27, "Escape", ""),
        "ArrowUp" => (38, "ArrowUp", ""),
        "ArrowDown" => (40, "ArrowDown", ""),
        "ArrowLeft" => (37, "ArrowLeft", ""),
        "ArrowRight" => (39, "ArrowRight", ""),
        "PageDown" => (34, "PageDown", ""),
        "PageUp" => (33, "PageUp", ""),
        _ => (0, "", ""),
    }
}

fn rss_kb(pid: u32) -> u64 {
    let s = std::fs::read_to_string(format!("/proc/{}/status", pid)).unwrap_or_default();
    s.lines()
        .filter(|l| l.starts_with("VmRSS:") || l.starts_with("VmSwap:"))
        .filter_map(|l| l.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()))
        .sum()
}

/// a screencast JPEG (full-range BT.601 YCbCr) into the frame file's next slot, scaled 1:1, padded or cropped
fn show(out: &mut FrameFile, jpeg: &[u8], scratch: &mut Vec<u8>) -> Result<(usize, usize), String> {
    let opts = zune_jpeg::zune_core::options::DecoderOptions::default()
        .jpeg_set_out_colorspace(zune_jpeg::zune_core::colorspace::ColorSpace::YCbCr);
    let mut d = zune_jpeg::JpegDecoder::new_with_options(jpeg, opts);
    d.decode_headers().map_err(|e| format!("{:?}", e))?;
    let (fw, fh) = d.dimensions().ok_or("no size")?;
    scratch.resize(d.output_buffer_size().ok_or("no size")?, 0);
    d.decode_into(scratch).map_err(|e| format!("{:?}", e))?;
    let (w, h) = (out.w, out.h);
    let (cw, ch) = (fw.min(w), fh.min(h));
    let src = &scratch[..];
    let (y, u, v) = out.next();
    y.fill(0);
    u.fill(128);
    v.fill(128);
    for r in 0..ch {
        let s = &src[r * fw * 3..];
        let yr = &mut y[r * w..];
        for c in 0..cw {
            yr[c] = s[c * 3];
        }
    }
    for r in 0..ch / 2 {
        let s0 = &src[(2 * r) * fw * 3..];
        let s1 = &src[(2 * r + 1) * fw * 3..];
        for c in 0..cw / 2 {
            let i = c * 6;
            let cb = s0[i + 1] as u32 + s0[i + 4] as u32 + s1[i + 1] as u32 + s1[i + 4] as u32;
            let cr = s0[i + 2] as u32 + s0[i + 5] as u32 + s1[i + 2] as u32 + s1[i + 5] as u32;
            u[r * w / 2 + c] = ((cb + 2) / 4) as u8;
            v[r * w / 2 + c] = ((cr + 2) / 4) as u8;
        }
    }
    out.publish();
    Ok((fw, fh))
}

fn main() {
    cbnative::no_core_dump();
    let a: Vec<String> = std::env::args().collect();
    let sep = a.iter().position(|x| x == "--");
    if a.len() < 8 || sep != Some(6) {
        eprintln!("usage: cbweb <frame file> <W> <H> <zoom> <url> -- <chrome> <args...>");
        std::process::exit(2);
    }
    let (w, h): (usize, usize) = (a[2].parse::<usize>().unwrap_or(1600) & !1, a[3].parse::<usize>().unwrap_or(420) & !1);
    let zoom: f64 = a[4].parse().unwrap_or(1.0);
    let start_url = url_of(&a[5]);
    cbnative::no_huge_pages();
    // Chrome's way out: our own proxy thread, with its own name lookups (the head unit's fail for apps)
    let net = Arc::new(netproxy::Stats::default());
    let proxy_port = match netproxy::start(net.clone()) {
        Ok(p) => p,
        Err(e) => {
            say(&format!("{{\"ok\":false,\"err\":{:?}}}", format!("proxy: {}", e)));
            std::process::exit(1);
        }
    };
    let t0 = Instant::now();

    // Chrome, with the control pipe on its fds 3 and 4
    let (to_chrome, from_chrome) = pipes();
    let (cr, cw) = (to_chrome[0], from_chrome[1]);
    // CB_EXEC_WRAP (the car emulator only): run Chrome through it, e.g. an emulated CPU
    let wrap: Vec<String> = std::env::var("CB_EXEC_WRAP").unwrap_or_default().split_whitespace().map(String::from).collect();
    let mut cmd = if wrap.is_empty() { std::process::Command::new(&a[7]) } else { let mut c = std::process::Command::new(&wrap[0]); c.args(&wrap[1..]).arg(&a[7]); c };
    // the zoom as Chrome's own device scale: the screencast then comes at full W x H, sharp (an emulated scale does not)
    cmd.args(a[8..].iter().filter(|x| !x.starts_with("--proxy-server") && !x.starts_with("--proxy-bypass-list")))
        .arg(format!("--proxy-server=http://127.0.0.1:{}", proxy_port))
        .arg("--proxy-bypass-list=<-loopback>")
        .arg("--remote-debugging-pipe")
        .arg(format!("--force-device-scale-factor={}", zoom))
        .arg(format!("--window-size={},{}", (w as f64 / zoom).round() as i64, (h as f64 / zoom).round() as i64))
        .stdin(std::process::Stdio::null());
    unsafe {
        cmd.pre_exec(move || {
            let r = libc::fcntl(cr, libc::F_DUPFD, 10);
            let w = libc::fcntl(cw, libc::F_DUPFD, 10);
            if r < 0 || w < 0 || libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            say(&format!("err chrome: {}", e));
            say(&format!("{{\"ok\":false,\"err\":{:?}}}", format!("chrome: {}", e)));
            std::process::exit(1);
        }
    };
    unsafe {
        libc::close(cr);
        libc::close(cw);
    }
    let pid = child.id();
    // Chrome is the first thing the kernel should end when the app pool runs out of memory, not BMW's apps
    let _ = std::fs::write(format!("/proc/{}/oom_score_adj", pid), "1000");

    let (tx, rx) = channel::<Ev>();
    // replies and events from Chrome: JSON messages ended by a NUL byte
    {
        let tx: Sender<Ev> = tx.clone();
        let mut f = unsafe { std::fs::File::from_raw_fd(from_chrome[0]) };
        std::thread::spawn(move || {
            let mut buf: Vec<u8> = Vec::with_capacity(1 << 20);
            let mut chunk = vec![0u8; 1 << 16];
            loop {
                match f.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&chunk[..n]);
                        while let Some(i) = buf.iter().position(|&b| b == 0) {
                            if let Ok(v) = serde_json::from_slice::<Value>(&buf[..i]) {
                                if tx.send(Ev::Cdp(v)).is_err() {
                                    return;
                                }
                            }
                            buf.drain(..=i);
                        }
                    }
                }
            }
            let _ = tx.send(Ev::Gone);
        });
    }
    {
        let tx = tx.clone();
        std::thread::spawn(move || {
            for l in std::io::stdin().lock().lines() {
                let Ok(l) = l else { break };
                if tx.send(Ev::Cmd(l)).is_err() {
                    return;
                }
            }
            let _ = tx.send(Ev::Cmd("stop".into()));
        });
    }
    let replay = tx.clone(); // commands that came before the page was ready, run once it is
    drop(tx);
    let mut early: Vec<String> = Vec::new();

    let mut cdp = Cdp { out: unsafe { std::fs::File::from_raw_fd(to_chrome[1]) }, id: 0, pending: HashMap::new(), session: None };
    let mut out = match mgvf::map(&a[1], w, h, 0, 1) {
        Ok(f) => f,
        Err(e) => {
            say(&format!("err {}", e));
            let _ = child.kill();
            std::process::exit(1);
        }
    };
    cdp.send(false, "Target.setDiscoverTargets", json!({ "discover": true }), Pending::Ignore);
    cdp.send(false, "Target.createTarget", json!({ "url": "about:blank" }), Pending::Create);

    let mut target = String::new();
    let (mut url, mut title, mut loading) = (String::new(), String::new(), false);
    let mut scratch = Vec::new();
    let mut held_ack: Option<i64> = None; // the next picture is asked for when MIN_FRAME has passed
    let mut last_frame = Instant::now() - MIN_FRAME;
    let mut edit_at: Option<Instant> = None;
    let mut mem_at = Instant::now() + Duration::from_secs(1);
    let mut mem_n = 0u64;
    let (mut frames, mut bad, mut decode_us, mut peak_kb) = (0u64, 0u64, 0u128, 0u64);
    let mut first_frame_ms: Option<u128> = None;
    let mut stopping: Option<Instant> = None;
    let mut err = String::new();
    let (cx, cy) = (w as f64 / zoom / 2.0, h as f64 / zoom / 2.0);

    loop {
        // the next timed job: release a held picture, check for a text field, report memory, give up stopping
        let now = Instant::now();
        let mut next = mem_at;
        if held_ack.is_some() {
            next = next.min(last_frame + MIN_FRAME);
        }
        if let Some(t) = edit_at {
            next = next.min(t);
        }
        if let Some(t) = stopping {
            next = next.min(t);
        }
        let ev = match rx.recv_timeout(next.saturating_duration_since(now)) {
            Ok(e) => Some(e),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let now = Instant::now();
        if let Some(t) = stopping {
            if now >= t {
                break;
            }
        }
        if let Some(sid) = held_ack {
            if now >= last_frame + MIN_FRAME {
                held_ack = None;
                cdp.send(true, "Page.screencastFrameAck", json!({ "sessionId": sid }), Pending::Ignore);
            }
        }
        if let Some(t) = edit_at {
            if now >= t {
                edit_at = None;
                cdp.send(true, "Runtime.evaluate", json!({ "returnByValue": true, "expression":
                    "(function(){var e=document.activeElement;while(e&&e.shadowRoot&&e.shadowRoot.activeElement)e=e.shadowRoot.activeElement;return !!e&&(e.isContentEditable||e.tagName==='TEXTAREA'||(e.tagName==='INPUT'&&!/^(button|submit|checkbox|radio|range|color|file|image|reset)$/i.test(e.type)))})()" }), Pending::Edit);
            }
        }
        if now >= mem_at {
            // sampled every second for the peak, told every 5 s
            mem_at = now + Duration::from_secs(1);
            let kb = rss_kb(pid);
            peak_kb = peak_kb.max(kb);
            mem_n += 1;
            if mem_n % 5 == 0 {
                say(&format!("mem {}", kb));
            }
        }
        let Some(ev) = ev else { continue };
        match ev {
            Ev::Gone => {
                if stopping.is_none() {
                    err = "chrome ended".into();
                }
                break;
            }
            Ev::Cmd(l) => {
                if cdp.session.is_none() && l != "stop" {
                    early.push(l);
                    continue;
                }
                let (c, rest) = l.split_once(' ').unwrap_or((l.as_str(), ""));
                let nums: Vec<f64> = rest.split_whitespace().filter_map(|v| v.parse().ok()).collect();
                match c {
                    "go" => cdp.send(true, "Page.navigate", json!({ "url": url_of(rest) }), Pending::Ignore),
                    "tap" if nums.len() >= 2 => {
                        let (x, y) = (nums[0] / zoom, nums[1] / zoom);
                        for t in ["mouseMoved", "mousePressed", "mouseReleased"] {
                            cdp.send(true, "Input.dispatchMouseEvent", json!({ "type": t, "x": x, "y": y, "button": if t == "mouseMoved" { "none" } else { "left" }, "clickCount": 1 }), Pending::Ignore);
                        }
                        edit_at = Some(Instant::now() + Duration::from_millis(350));
                    }
                    "scroll" if !nums.is_empty() => cdp.send(true, "Input.dispatchMouseEvent", json!({ "type": "mouseWheel", "x": cx, "y": cy, "deltaX": 0, "deltaY": nums[0] / zoom }), Pending::Ignore),
                    "text" => cdp.send(true, "Input.insertText", json!({ "text": rest }), Pending::Ignore),
                    "key" => {
                        let (vk, name, text) = key_code(rest.trim());
                        if vk != 0 {
                            let mut down = json!({ "type": "keyDown", "key": name, "code": name, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk });
                            if !text.is_empty() {
                                down["text"] = json!(text);
                            }
                            cdp.send(true, "Input.dispatchKeyEvent", down, Pending::Ignore);
                            cdp.send(true, "Input.dispatchKeyEvent", json!({ "type": "keyUp", "key": name, "code": name, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk }), Pending::Ignore);
                        }
                    }
                    "back" => cdp.send(true, "Runtime.evaluate", json!({ "expression": "history.back()" }), Pending::Ignore),
                    "forward" => cdp.send(true, "Runtime.evaluate", json!({ "expression": "history.forward()" }), Pending::Ignore),
                    "reload" => cdp.send(true, "Page.reload", json!({}), Pending::Ignore),
                    // another browser ID for this page from now on (YouTube's TV interface wants a TV's); empty = Chrome's own
                    "ua" => cdp.send(true, "Emulation.setUserAgentOverride", json!({ "userAgent": rest }), Pending::Ignore),
                    // a diagnostic: the value of a JavaScript expression in the page, printed as `eval <json>`
                    "eval" => cdp.send(true, "Runtime.evaluate", json!({ "expression": rest, "returnByValue": true, "awaitPromise": true }), Pending::Eval),
                    // JavaScript run in every page before its own (e.g. which codecs a site may pick)
                    "script" => cdp.send(true, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": rest }), Pending::Ignore),
                    "stopload" => cdp.send(true, "Page.stopLoading", json!({}), Pending::Ignore),
                    "stop" => {
                        if stopping.is_none() {
                            cdp.send(false, "Browser.close", json!({}), Pending::Ignore);
                            stopping = Some(Instant::now() + Duration::from_secs(3));
                        }
                    }
                    _ => {}
                }
            }
            Ev::Cdp(m) => {
                if let Some(id) = m.get("id").and_then(|v| v.as_u64()) {
                    let p = cdp.pending.remove(&id).unwrap_or(Pending::Ignore);
                    if let Some(e) = m.get("error") {
                        if !matches!(p, Pending::Ignore | Pending::Edit | Pending::Eval) {
                            err = format!("chrome: {}", e);
                            say(&format!("err {}", err));
                        }
                        continue;
                    }
                    let r = &m["result"];
                    match p {
                        Pending::Create => {
                            target = r["targetId"].as_str().unwrap_or("").to_string();
                            cdp.send(false, "Target.attachToTarget", json!({ "targetId": target, "flatten": true }), Pending::Attach);
                        }
                        Pending::Attach => {
                            cdp.session = r["sessionId"].as_str().map(|s| s.to_string());
                            cdp.send(true, "Page.enable", json!({}), Pending::Ignore);
                            cdp.send(true, "Page.startScreencast", json!({ "format": "jpeg", "quality": 70, "maxWidth": w, "maxHeight": h, "everyNthFrame": 1 }), Pending::Ignore);
                            // a browser ID asked for already applies to the first page; the rest runs after it
                            for l in early.iter().filter(|l| l.starts_with("ua ")) {
                                cdp.send(true, "Emulation.setUserAgentOverride", json!({ "userAgent": &l[3..] }), Pending::Ignore);
                            }
                            for l in early.iter().filter(|l| l.starts_with("script ")) {
                                cdp.send(true, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": &l[7..] }), Pending::Ignore);
                            }
                            cdp.send(true, "Page.navigate", json!({ "url": start_url }), Pending::Ignore);
                            for l in early.drain(..).filter(|l| !l.starts_with("ua ") && !l.starts_with("script ")) {
                                let _ = replay.send(Ev::Cmd(l));
                            }
                            say("ready");
                        }
                        Pending::Eval => say(&format!("eval {}", serde_json::to_string(&r["result"]["value"]).unwrap_or_default())),
                        Pending::Edit => say(if r["result"]["value"].as_bool() == Some(true) { "edit 1" } else { "edit 0" }),
                        Pending::Ignore => {}
                    }
                    continue;
                }
                let method = m["method"].as_str().unwrap_or("");
                let p = &m["params"];
                match method {
                    "Page.screencastFrame" => {
                        let sid = p["sessionId"].as_i64().unwrap_or(0);
                        if let Ok(jpeg) = base64::engine::general_purpose::STANDARD.decode(p["data"].as_str().unwrap_or("")) {
                            let t = Instant::now();
                            match show(&mut out, &jpeg, &mut scratch) {
                                Ok(_) => {
                                    frames += 1;
                                    decode_us += t.elapsed().as_micros();
                                    first_frame_ms.get_or_insert(t0.elapsed().as_millis());
                                }
                                Err(e) => {
                                    bad += 1;
                                    if bad < 4 {
                                        say(&format!("err picture: {}", e));
                                    }
                                }
                            }
                        }
                        last_frame = Instant::now();
                        held_ack = Some(sid);
                    }
                    "Target.targetInfoChanged" | "Target.targetCreated" => {
                        let ti = &p["targetInfo"];
                        let id = ti["targetId"].as_str().unwrap_or("");
                        if id == target {
                            let (u, t) = (ti["url"].as_str().unwrap_or(""), ti["title"].as_str().unwrap_or(""));
                            if u != url {
                                url = u.to_string();
                                say(&format!("url {}", url));
                            }
                            if t != title {
                                title = t.to_string();
                                say(&format!("title {}", title));
                            }
                        } else if !target.is_empty() && ti["openerId"].as_str() == Some(target.as_str()) {
                            // a link that opens a new window: open it here instead (one page on this screen)
                            let u = ti["url"].as_str().unwrap_or("");
                            if u.starts_with("http") {
                                cdp.send(true, "Page.navigate", json!({ "url": u }), Pending::Ignore);
                                cdp.send(false, "Target.closeTarget", json!({ "targetId": id }), Pending::Ignore);
                            }
                        }
                    }
                    "Page.frameStartedLoading" | "Page.frameStoppedLoading" => {
                        if p["frameId"].as_str() == Some(target.as_str()) {
                            let l = method == "Page.frameStartedLoading";
                            if l != loading {
                                loading = l;
                                say(if l { "loading 1" } else { "loading 0" });
                            }
                        }
                    }
                    "Page.javascriptDialogOpening" => cdp.send(true, "Page.handleJavaScriptDialog", json!({ "accept": true }), Pending::Ignore),
                    _ => {}
                }
            }
        }
    }
    let _ = child.kill();
    let code = child.wait().map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) };
    let wall = t0.elapsed().as_secs_f64();
    let cpu = ru.ru_utime.tv_sec as f64 + ru.ru_utime.tv_usec as f64 / 1e6 + ru.ru_stime.tv_sec as f64 + ru.ru_stime.tv_usec as f64 / 1e6;
    say(&format!(
        "{{\"ok\":{},\"err\":{:?},\"frames\":{},\"badFrames\":{},\"firstFrameMs\":{},\"decodeMsAvg\":{:.1},\"cbwebCpuCores\":{:.2},\"cbwebRssKB\":{},\"chromePeakKB\":{},\"wallS\":{:.0},\"chromeExit\":{},\"net\":{{\"conns\":{},\"lookups\":{},\"failedLookups\":{},\"MB\":{:.1}}}}}",
        err.is_empty(), err, frames, bad, first_frame_ms.map(|v| v as i64).unwrap_or(-1), if frames > 0 { decode_us as f64 / frames as f64 / 1000.0 } else { 0.0 },
        cpu / wall.max(0.001), ru.ru_maxrss, peak_kb, wall, code,
        net.conns.load(Ordering::Relaxed), net.lookups.load(Ordering::Relaxed), net.failed.load(Ordering::Relaxed), net.bytes.load(Ordering::Relaxed) as f64 / 1048576.0
    ));
}
