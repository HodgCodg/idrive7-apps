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

use ffmpeg_sys_next as ff;
use std::ffi::{c_int, c_void};
use std::io::{BufRead, Write};
use std::ptr;
use std::sync::mpsc::{channel, Receiver, TryRecvError};
use std::time::{Duration, Instant};

const NSLOT: usize = 3;

/// the renderer's frame file: 64-byte header + NSLOT slots of I420
struct FrameFile {
    base: *mut u8,
    w: usize,
    h: usize,
}

impl FrameFile {
    fn map(path: &str, w: usize, h: usize) -> Result<Self, String> {
        let size = 64 + NSLOT * w * h * 3 / 2;
        let c = std::ffi::CString::new(path).map_err(|e| e.to_string())?;
        unsafe {
            let fd = libc::open(c.as_ptr(), libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW, 0o644);
            if fd < 0 {
                return Err(format!("open {}: {}", path, std::io::Error::last_os_error()));
            }
            if libc::ftruncate(fd, size as libc::off_t) < 0 {
                let e = std::io::Error::last_os_error();
                libc::close(fd);
                return Err(format!("size {}: {}", path, e));
            }
            let m = libc::mmap(ptr::null_mut(), size, libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED, fd, 0);
            libc::close(fd);
            if m == libc::MAP_FAILED {
                return Err(format!("map {}: {}", path, std::io::Error::last_os_error()));
            }
            let base = m as *mut u8;
            ptr::write_bytes(base, 0, 64);
            let hdr = base as *mut u32;
            // magic "MGVF", version 1, w, h, seq, slot, nslot, matrix (1 = BT.709)
            *hdr = 0x4656_474d;
            *hdr.add(1) = 1;
            *hdr.add(2) = w as u32;
            *hdr.add(3) = h as u32;
            *hdr.add(6) = NSLOT as u32;
            *hdr.add(7) = 1;
            Ok(FrameFile { base, w, h })
        }
    }

    fn put(&mut self, f: *const ff::AVFrame) {
        unsafe {
            let hdr = self.base as *mut u32;
            let slot = ((ptr::read_volatile(hdr.add(5)) as usize) + 1) % NSLOT;
            let (w, h) = (self.w, self.h);
            let mut d = self.base.add(64 + slot * w * h * 3 / 2);
            let f = &*f;
            for y in 0..h {
                ptr::copy_nonoverlapping(f.data[0].add(y * f.linesize[0] as usize), d.add(y * w), w);
            }
            d = d.add(w * h);
            for p in 1..3 {
                for y in 0..h / 2 {
                    ptr::copy_nonoverlapping(f.data[p].add(y * f.linesize[p] as usize), d.add(y * w / 2), w / 2);
                }
                d = d.add(w * h / 4);
            }
            std::sync::atomic::fence(std::sync::atomic::Ordering::SeqCst);
            ptr::write_volatile(hdr.add(5), slot as u32);
            std::sync::atomic::fence(std::sync::atomic::Ordering::SeqCst);
            let seq = ptr::read_volatile(hdr.add(4));
            ptr::write_volatile(hdr.add(4), seq.wrapping_add(1));
        }
    }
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
        (*cx).thread_count = 3;
        (*cx).thread_type = (ff::FF_THREAD_FRAME | ff::FF_THREAD_SLICE) as c_int;
        if ff::avcodec_open2(cx, codec, ptr::null_mut()) < 0 {
            return Err("video decoder open".into());
        }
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
                let fmt = (*fr).format;
                if fmt != ff::AVPixelFormat::AV_PIX_FMT_YUV420P as c_int && fmt != ff::AVPixelFormat::AV_PIX_FMT_YUVJ420P as c_int {
                    err = format!("pixel format {}", fmt);
                    break 'outer;
                }
                let ts = if (*fr).best_effort_timestamp == ff::AV_NOPTS_VALUE { 0 } else { (*fr).best_effort_timestamp };
                let pts = ts as f64 * tb.num as f64 / tb.den as f64;
                if pts + 0.001 < start {
                    skipped += 1; // before the scrub point (the stream starts at the keyframe before it)
                    continue;
                }
                if out.is_none() {
                    let (w, h) = (((*fr).width & !1) as usize, ((*fr).height & !1) as usize);
                    match FrameFile::map(frame_file, w, h) {
                        Ok(f) => out = Some(f),
                        Err(e) => {
                            err = e;
                            break 'outer;
                        }
                    }
                    out.as_mut().unwrap().put(fr); // the first picture, still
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
                    out.as_mut().unwrap().put(fr);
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
            "{{\"ok\":{},\"err\":{:?},\"codec\":{:?},\"w\":{},\"h\":{},\"decoded\":{},\"shown\":{},\"dropped\":{},\"skippedBeforeStart\":{},\"maxLateMs\":{:.0},\"openMs\":{},\"playedS\":{:.1},\"cpuCores\":{:.2},\"maxRssKB\":{},\"eof\":{},\"startMs\":{:.0}}}",
            err.is_empty(), err, name, w, h, decoded, shown, dropped, skipped, max_late * 1000.0, open_ms, wall, if wall > 0.0 { cpu / wall } else { 0.0 }, ru.ru_maxrss, eof, start_ms
        );
        if err.is_empty() { Ok(stats) } else { Err(stats) }
    }
}

fn main() {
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
