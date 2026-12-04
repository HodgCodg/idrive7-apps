//! cbplayer: plays a video track ON THE HEAD UNIT (decoded here with our own static FFmpeg; the unit's libavcodec has
//! only AAC) into the renderer's frame file (kit/renderd/PROTOCOL.md "Video": MGVF header + 3 I420 slots).
//!
//!   cbplayer play <fd:N | file> <frame file> [start-ms]
//!
//! Reads the stream (fragmented MP4 / WebM / Matroska) from a pipe (fd:3 from the app) or a file. `start-ms` is the
//! media time the sound starts at (a scrub): frames before it are decoded but not shown. Shows the first frame at or
//! after it, prints `ready W H`, then waits for commands on stdin, one per line:
//!   go <offset-ms>     start the clock: media time t is shown at go-time + (t - start) - offset
//!   pause / resume     hold the picture / go on from where it stopped
//!   stop               end
//! While playing it prints `pos <media-ms>` twice a second, and one JSON line of statistics at the end.
//!
//! Decoding is on the GPU (VA-API on the render node, through the unit's own libva: src/va.rs) when the app may open
//! the render node (the car-browser-gpu tool) and the GPU takes the codec; otherwise in software. Only the frames that
//! are shown are copied back from the GPU. CB_HW=0 forces software. The statistics say which (`hw`).

use ffmpeg_sys_next as ff;
use std::ffi::{c_int, c_void};
use std::io::{BufRead, Write};
use std::ptr;
use std::sync::mpsc::{channel, Receiver, TryRecvError};
use std::time::{Duration, Instant};

use cbnative::mgvf::{self, FrameFile};

/// a decoded frame's planes and strides
fn planes(f: *const ff::AVFrame) -> [(*const u8, usize); 3] {
    let f = unsafe { &*f };
    [0, 1, 2].map(|i| (f.data[i] as *const u8, f.linesize[i] as usize))
}

/// the GPU's decoder for this codec context, if it can be had: (device reference, why not)
unsafe fn gpu(cx: *mut ff::AVCodecContext) -> Result<String, String> {
    if std::env::var("CB_HW").map(|v| v == "0").unwrap_or(false) {
        return Err("CB_HW=0".into());
    }
    let node = std::env::var("CB_HW_NODE").unwrap_or_else(|_| "/dev/dri/renderD128".into());
    let c = std::ffi::CString::new(node.clone()).unwrap();
    let fd = libc::open(c.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
    if fd < 0 {
        return Err(format!("{}: {}", node, std::io::Error::last_os_error()));
    }
    libc::close(fd);
    let (libs, missing) = cbnative::va::load()?;
    let mut dev: *mut ff::AVBufferRef = ptr::null_mut();
    let r = ff::av_hwdevice_ctx_create(&mut dev, ff::AVHWDeviceType::AV_HWDEVICE_TYPE_VAAPI, c.as_ptr(), ptr::null_mut(), 0);
    if r < 0 || dev.is_null() {
        return Err(format!("VA-API device on {} ({}): error {}", node, libs, r));
    }
    (*cx).hw_device_ctx = dev;
    (*cx).get_format = Some(pick_format);
    Ok(format!("vaapi {}{}", libs, if missing.is_empty() { String::new() } else { format!(" (lacks {})", missing.join(",")) }))
}

/// the GPU's surfaces when the decoder offers them, else its first software format
unsafe extern "C" fn pick_format(_cx: *mut ff::AVCodecContext, fmts: *const ff::AVPixelFormat) -> ff::AVPixelFormat {
    let mut p = fmts;
    while *p != ff::AVPixelFormat::AV_PIX_FMT_NONE {
        if *p == ff::AVPixelFormat::AV_PIX_FMT_VAAPI {
            return *p;
        }
        p = p.add(1);
    }
    let mut p = fmts;
    while *p != ff::AVPixelFormat::AV_PIX_FMT_NONE {
        let d = ff::av_pix_fmt_desc_get(*p);
        if !d.is_null() && (*d).flags & ff::AV_PIX_FMT_FLAG_HWACCEL as u64 == 0 {
            return *p;
        }
        p = p.add(1);
    }
    *fmts
}

/// a frame into the frame file: I420 as it is, NV12 (the GPU's) with its chroma split
fn show(out: &mut FrameFile, f: *const ff::AVFrame) -> Result<(), String> {
    let fmt = unsafe { (*f).format };
    if fmt == ff::AVPixelFormat::AV_PIX_FMT_YUV420P as c_int || fmt == ff::AVPixelFormat::AV_PIX_FMT_YUVJ420P as c_int {
        out.put(planes(f));
        return Ok(());
    }
    if fmt != ff::AVPixelFormat::AV_PIX_FMT_NV12 as c_int {
        return Err(format!("pixel format {}", fmt));
    }
    let (w, h) = (out.w, out.h);
    let [(sy, ly), (suv, luv), _] = planes(f);
    let (y, u, v) = out.next();
    unsafe {
        for r in 0..h {
            ptr::copy_nonoverlapping(sy.add(r * ly), y.as_mut_ptr().add(r * w), w);
        }
        for r in 0..h / 2 {
            let src = std::slice::from_raw_parts(suv.add(r * luv), w);
            let (du, dv) = (&mut u[r * w / 2..(r + 1) * w / 2], &mut v[r * w / 2..(r + 1) * w / 2]);
            for (i, p) in src.chunks_exact(2).enumerate() {
                du[i] = p[0];
                dv[i] = p[1];
            }
        }
    }
    out.publish();
    Ok(())
}

/// input: a pipe (no seeking) read straight from its fd
unsafe extern "C" fn read_fd(op: *mut c_void, buf: *mut u8, n: c_int) -> c_int {
    let fd = *(op as *const c_int);
    loop {
        let r = libc::read(fd, buf as *mut c_void, n as usize);
        if r > 0 {
            return r as c_int;
        }
        if r == 0 {
            return ff::AVERROR_EOF;
        }
        let e = *libc::__errno_location();
        if e != libc::EINTR {
            return -e;
        }
    }
}

enum Cmd {
    Go(f64),
    Pause,
    Resume,
    Stop,
}

fn commands() -> Receiver<Cmd> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(l) = line else { break };
            let mut it = l.split_whitespace();
            let c = match it.next() {
                Some("go") => Cmd::Go(it.next().and_then(|v| v.parse().ok()).unwrap_or(0.0)),
                Some("pause") => Cmd::Pause,
                Some("resume") => Cmd::Resume,
                Some("stop") => Cmd::Stop,
                _ => continue,
            };
            if tx.send(c).is_err() {
                return;
            }
        }
        let _ = tx.send(Cmd::Stop); // the app went away
    });
    rx
}

struct Clock {
    go: Option<Instant>,     // when media time `start` is (or was) shown
    paused_at: Option<Instant>,
    stop: bool,
}

impl Clock {
    fn poll(&mut self, rx: &Receiver<Cmd>, block: Duration) {
        let first = if block.is_zero() { rx.try_recv().map_err(|e| e == TryRecvError::Disconnected) } else { rx.recv_timeout(block).map_err(|e| e == std::sync::mpsc::RecvTimeoutError::Disconnected) };
        let mut next = first;
        loop {
            match next {
                Ok(c) => self.apply(c),
                Err(true) => self.stop = true,
                Err(false) => return,
            }
            next = rx.try_recv().map_err(|e| e == TryRecvError::Disconnected);
        }
    }
    fn apply(&mut self, c: Cmd) {
        match c {
            Cmd::Go(off) => self.go = Some(Instant::now() - Duration::from_secs_f64((off / 1000.0).max(0.0))),
            Cmd::Pause => {
                if self.paused_at.is_none() {
                    self.paused_at = Some(Instant::now())
                }
            }
            Cmd::Resume => {
                if let (Some(p), Some(g)) = (self.paused_at.take(), self.go) {
                    self.go = Some(g + p.elapsed()); // the clock skips the pause
                }
            }
            Cmd::Stop => self.stop = true,
        }
    }
    /// media seconds since `start` right now (frozen while paused)
    fn media(&self) -> Option<f64> {
        let g = self.go?;
        let now = self.paused_at.unwrap_or_else(Instant::now);
        Some(now.saturating_duration_since(g).as_secs_f64())
    }
}

fn play(input: &str, frame_file: &str, start_ms: f64) -> Result<String, String> {
    cbnative::no_huge_pages();
    let t0 = Instant::now();
    let rx = commands();
    let mut clock = Clock { go: None, paused_at: None, stop: false };
    unsafe {
        ff::av_log_set_level(ff::AV_LOG_ERROR);
        let mut fc = ff::avformat_alloc_context();
        let fd_box: Box<c_int>;
        if let Some(n) = input.strip_prefix("fd:") {
            fd_box = Box::new(n.parse::<c_int>().map_err(|_| "bad fd".to_string())?);
            let iob = ff::av_malloc(1 << 16) as *mut u8;
            let io = ff::avio_alloc_context(iob, 1 << 16, 0, &*fd_box as *const c_int as *mut c_void, Some(read_fd), None, None);
            (*io).seekable = 0;
            (*fc).pb = io;
            if ff::avformat_open_input(&mut fc, ptr::null(), ptr::null(), ptr::null_mut()) < 0 {
                return Err("cannot open the stream".into());
            }
        } else {
            let c = std::ffi::CString::new(input).unwrap();
            if ff::avformat_open_input(&mut fc, c.as_ptr(), ptr::null(), ptr::null_mut()) < 0 {
                return Err(format!("cannot open {}", input));
            }
        }
        if ff::avformat_find_stream_info(fc, ptr::null_mut()) < 0 {
            return Err("no stream info".into());
        }
        let si = ff::av_find_best_stream(fc, ff::AVMediaType::AVMEDIA_TYPE_VIDEO, -1, -1, ptr::null_mut(), 0);
        if si < 0 {
            return Err("no video stream".into());
        }
        let st = *(*fc).streams.add(si as usize);
        let tb = (*st).time_base;
        let codec = ff::avcodec_find_decoder((*(*st).codecpar).codec_id);
        if codec.is_null() {
            return Err(format!("no decoder for codec {:?}", (*(*st).codecpar).codec_id));
        }
        let cx = ff::avcodec_alloc_context3(codec);
        ff::avcodec_parameters_to_context(cx, (*st).codecpar);
        let hw = gpu(cx);
        if hw.is_err() {
            (*cx).thread_count = 3;
            (*cx).thread_type = (ff::FF_THREAD_FRAME | ff::FF_THREAD_SLICE) as c_int;
        }
        if ff::avcodec_open2(cx, codec, ptr::null_mut()) < 0 {
            return Err("video decoder open".into());
        }
        let sw = ff::av_frame_alloc(); // a GPU frame copied back, to show
        let mut on_gpu = 0u64;
        let open_ms = t0.elapsed().as_millis();
        let pkt = ff::av_packet_alloc();
        let fr = ff::av_frame_alloc();
        let start = start_ms / 1000.0;
        let mut out: Option<FrameFile> = None;
        let (mut decoded, mut shown, mut dropped, mut skipped) = (0u64, 0u64, 0u64, 0u64);
        let mut max_late = 0f64;
        let mut last_pos = Instant::now() - Duration::from_secs(1);
        let mut eof = false;
        let mut err = String::new();
        let stdout = std::io::stdout();
        'outer: while !clock.stop && !eof {
            let r = ff::av_read_frame(fc, pkt);
            if r < 0 {
                ff::avcodec_send_packet(cx, ptr::null());
                eof = true;
            } else if (*pkt).stream_index != si {
                ff::av_packet_unref(pkt);
                continue;
            } else {
                ff::avcodec_send_packet(cx, pkt);
                ff::av_packet_unref(pkt);
            }
            while !clock.stop && ff::avcodec_receive_frame(cx, fr) == 0 {
                decoded += 1;
                let on_hw = (*fr).format == ff::AVPixelFormat::AV_PIX_FMT_VAAPI as c_int;
                if on_hw {
                    on_gpu += 1;
                }
                // the picture to show: the GPU's copied back (only when it is shown)
                let fetch = |fr: *mut ff::AVFrame| -> Result<*const ff::AVFrame, String> {
                    if !on_hw {
                        return Ok(fr);
                    }
                    ff::av_frame_unref(sw);
                    let r = ff::av_hwframe_transfer_data(sw, fr, 0);
                    if r < 0 { Err(format!("GPU frame copy: error {}", r)) } else { Ok(sw) }
                };
                let ts = if (*fr).best_effort_timestamp == ff::AV_NOPTS_VALUE { 0 } else { (*fr).best_effort_timestamp };
                let pts = ts as f64 * tb.num as f64 / tb.den as f64;
                if pts + 0.001 < start {
                    skipped += 1; // before the scrub point (the stream starts at the keyframe before it)
                    continue;
                }
                if out.is_none() {
                    let (w, h) = (((*fr).width & !1) as usize, ((*fr).height & !1) as usize);
                    let pic = match fetch(fr) {
                        Ok(p) => p,
                        Err(e) => {
                            err = e;
                            break 'outer;
                        }
                    };
                    match mgvf::map(frame_file, w, h, 1, 0) {
                        Ok(f) => out = Some(f),
                        Err(e) => {
                            err = e;
                            break 'outer;
                        }
                    }
                    if let Err(e) = show(out.as_mut().unwrap(), pic) {
                        err = e; // the first picture, still
                        break 'outer;
                    }
                    let _ = writeln!(stdout.lock(), "ready {} {}", w, h);
                    let _ = stdout.lock().flush();
                    while clock.go.is_none() && !clock.stop {
                        clock.poll(&rx, Duration::from_millis(200));
                    }
                    continue;
                }
                // wait until it is due (and through a pause)
                loop {
                    clock.poll(&rx, Duration::ZERO);
                    if clock.stop {
                        break 'outer;
                    }
                    let Some(m) = clock.media() else { break };
                    if clock.paused_at.is_some() {
                        clock.poll(&rx, Duration::from_millis(100));
                        continue;
                    }
                    let due = pts - start - m; // seconds until this frame is due
                    if due > 0.0 {
                        clock.poll(&rx, Duration::from_secs_f64(due.min(0.05)));
                        continue;
                    }
                    if -due > 0.08 {
                        dropped += 1; // behind: keep decoding, skip showing
                        if -due > max_late {
                            max_late = -due;
                        }
                        break;
                    }
                    if let Err(e) = fetch(fr).and_then(|p| show(out.as_mut().unwrap(), p)) {
                        err = e;
                        break 'outer;
                    }
                    shown += 1;
                    break;
                }
                if last_pos.elapsed() >= Duration::from_millis(500) {
                    last_pos = Instant::now();
                    if let Some(m) = clock.media() {
                        let _ = writeln!(stdout.lock(), "pos {:.0}", (start + m) * 1000.0);
                        let _ = stdout.lock().flush();
                    }
                }
            }
        }
        let mut ru: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut ru);
        let cpu = ru.ru_utime.tv_sec as f64 + ru.ru_utime.tv_usec as f64 / 1e6 + ru.ru_stime.tv_sec as f64 + ru.ru_stime.tv_usec as f64 / 1e6;
        let wall = clock.go.map(|g| g.elapsed().as_secs_f64()).unwrap_or_else(|| t0.elapsed().as_secs_f64());
        let name = std::ffi::CStr::from_ptr((*codec).name).to_string_lossy().into_owned();
        let (w, h) = out.as_ref().map(|o| (o.w, o.h)).unwrap_or((0, 0));
        let stats = format!(
            "{{\"ok\":{},\"err\":{:?},\"codec\":{:?},\"w\":{},\"h\":{},\"decoded\":{},\"shown\":{},\"dropped\":{},\"skippedBeforeStart\":{},\"maxLateMs\":{:.0},\"openMs\":{},\"playedS\":{:.1},\"cpuCores\":{:.2},\"maxRssKB\":{},\"eof\":{},\"startMs\":{:.0},\"hw\":{:?},\"gpuFrames\":{}}}",
            err.is_empty(), err, name, w, h, decoded, shown, dropped, skipped, max_late * 1000.0, open_ms, wall, if wall > 0.0 { cpu / wall } else { 0.0 }, ru.ru_maxrss, eof, start_ms,
            match &hw { Ok(h) => h.clone(), Err(e) => format!("software ({})", e) }, on_gpu
        );
        if err.is_empty() { Ok(stats) } else { Err(stats) }
    }
}

fn main() {
    cbnative::no_core_dump();
    let a: Vec<String> = std::env::args().collect();
    if a.len() >= 4 && a[1] == "play" {
        let start = a.get(4).and_then(|v| v.parse().ok()).unwrap_or(0.0);
        let r = play(&a[2], &a[3], start);
        let (line, code) = match r {
            Ok(s) => (s, 0),
            Err(s) if s.starts_with('{') => (s, 1),
            Err(e) => (format!("{{\"ok\":false,\"err\":{:?}}}", e), 1),
        };
        println!("{}", line);
        std::process::exit(code);
    }
    eprintln!("usage: cbplayer play <fd:N|file> <frame file> [start-ms]");
    std::process::exit(2);
}
