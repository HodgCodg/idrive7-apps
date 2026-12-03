//! Chrome's way out to the web, inside cbweb: an HTTP proxy (CONNECT for https, absolute URLs for http) on
//! 127.0.0.1 that looks names up itself, over UDP at 1.1.1.1 / 8.8.8.8 / 1.0.0.1 (the head unit's own resolver fails
//! for apps). A thread per connection, small stacks; bytes are copied, never kept.
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SERVERS: [&str; 3] = ["1.1.1.1:53", "8.8.8.8:53", "1.0.0.1:53"];
const STACK: usize = 128 * 1024;

#[derive(Default)]
pub struct Stats {
    pub conns: AtomicU64,
    pub lookups: AtomicU64,
    pub failed: AtomicU64,
    pub bytes: AtomicU64,
}

type Cache = Arc<Mutex<HashMap<String, (Ipv4Addr, Instant)>>>;

fn query(name: &str) -> Vec<u8> {
    let mut q = vec![0x43, 0x42, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
    for l in name.trim_end_matches('.').split('.') {
        q.push(l.len() as u8);
        q.extend_from_slice(l.as_bytes());
    }
    q.extend_from_slice(&[0, 0, 1, 0, 1]); // type A, class IN
    q
}

fn skip_name(b: &[u8], mut i: usize) -> Option<usize> {
    loop {
        let l = *b.get(i)? as usize;
        if l == 0 {
            return Some(i + 1);
        }
        if l & 0xc0 == 0xc0 {
            return Some(i + 2);
        }
        i += 1 + l;
    }
}

/// the first A record (and its TTL) in a reply
fn answer(b: &[u8]) -> Option<(Ipv4Addr, u32)> {
    if b.len() < 12 || b[3] & 0x0f != 0 {
        return None;
    }
    let (qd, an) = (u16::from_be_bytes([b[4], b[5]]), u16::from_be_bytes([b[6], b[7]]));
    let mut i = 12;
    for _ in 0..qd {
        i = skip_name(b, i)? + 4;
    }
    for _ in 0..an {
        i = skip_name(b, i)?;
        let t = u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?]);
        let ttl = u32::from_be_bytes([*b.get(i + 4)?, *b.get(i + 5)?, *b.get(i + 6)?, *b.get(i + 7)?]);
        let len = u16::from_be_bytes([*b.get(i + 8)?, *b.get(i + 9)?]) as usize;
        i += 10;
        if t == 1 && len == 4 {
            return Some((Ipv4Addr::new(b[i], b[i + 1], b[i + 2], b[i + 3]), ttl));
        }
        i += len;
    }
    None
}

fn resolve(host: &str, cache: &Cache, st: &Stats) -> Option<Ipv4Addr> {
    if let Ok(ip) = host.parse::<Ipv4Addr>() {
        return Some(ip);
    }
    if host == "localhost" {
        return Some(Ipv4Addr::LOCALHOST);
    }
    if let Some((ip, until)) = cache.lock().ok()?.get(host) {
        if Instant::now() < *until {
            return Some(*ip);
        }
    }
    st.lookups.fetch_add(1, Ordering::Relaxed);
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    let q = query(host);
    for round in 0..2 {
        for s in SERVERS {
            let _ = sock.send_to(&q, s);
            let _ = sock.set_read_timeout(Some(Duration::from_millis(if round == 0 { 1200 } else { 2500 })));
            let mut buf = [0u8; 1500];
            while let Ok((n, _)) = sock.recv_from(&mut buf) {
                if n >= 2 && buf[0] == 0x43 && buf[1] == 0x42 {
                    if let Some((ip, ttl)) = answer(&buf[..n]) {
                        let keep = Duration::from_secs((ttl as u64).clamp(30, 300));
                        if let Ok(mut c) = cache.lock() {
                            c.insert(host.to_string(), (ip, Instant::now() + keep));
                        }
                        return Some(ip);
                    }
                    break; // an answer without an A record: the next server
                }
            }
        }
    }
    st.failed.fetch_add(1, Ordering::Relaxed);
    None
}

fn pipe(mut a: TcpStream, mut b: TcpStream, st: Arc<Stats>) {
    let st2 = st.clone();
    let (a2, b2) = (a.try_clone(), b.try_clone());
    if let (Ok(mut a2), Ok(mut b2)) = (a2, b2) {
        let _ = std::thread::Builder::new().stack_size(STACK).spawn(move || {
            let mut buf = vec![0u8; 16 * 1024];
            while let Ok(n) = a2.read(&mut buf) {
                if n == 0 || b2.write_all(&buf[..n]).is_err() {
                    break;
                }
                st2.bytes.fetch_add(n as u64, Ordering::Relaxed);
            }
            let _ = b2.shutdown(Shutdown::Write);
        });
    }
    let mut buf = vec![0u8; 16 * 1024];
    while let Ok(n) = b.read(&mut buf) {
        if n == 0 || a.write_all(&buf[..n]).is_err() {
            break;
        }
        st.bytes.fetch_add(n as u64, Ordering::Relaxed);
    }
    let _ = a.shutdown(Shutdown::Write);
}

fn serve(mut c: TcpStream, cache: Cache, st: Arc<Stats>) {
    st.conns.fetch_add(1, Ordering::Relaxed);
    let _ = c.set_read_timeout(Some(Duration::from_secs(30)));
    let mut head = Vec::with_capacity(2048);
    let mut buf = [0u8; 4096];
    let end = loop {
        match c.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => head.extend_from_slice(&buf[..n]),
        }
        if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if head.len() > 64 * 1024 {
            return;
        }
    };
    let _ = c.set_read_timeout(None);
    let text = String::from_utf8_lossy(&head[..end]).into_owned();
    let mut lines = text.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split(' ');
    let (method, target, ver) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or("HTTP/1.1"));
    let bad = |c: &mut TcpStream, code: &str| {
        let _ = c.write_all(format!("HTTP/1.1 {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", code).as_bytes());
    };
    // where to: CONNECT host:port, or http://host[:port]/path
    let (host, port, path) = if method == "CONNECT" {
        let (h, p) = target.rsplit_once(':').unwrap_or((target, "443"));
        (h.to_string(), p.parse().unwrap_or(443u16), String::new())
    } else if let Some(rest) = target.strip_prefix("http://") {
        let (hp, path) = rest.split_once('/').map(|(a, b)| (a, format!("/{}", b))).unwrap_or((rest, "/".into()));
        let (h, p) = hp.rsplit_once(':').map(|(h, p)| (h, p.parse().unwrap_or(80u16))).unwrap_or((hp, 80));
        (h.to_string(), p, path)
    } else {
        return bad(&mut c, "400 Bad Request");
    };
    let host = host.trim_start_matches('[').trim_end_matches(']').to_string();
    let Some(ip) = resolve(&host, &cache, &st) else { return bad(&mut c, "502 Bad Gateway") };
    let Ok(up) = TcpStream::connect_timeout(&SocketAddr::from((ip, port)), Duration::from_secs(15)) else { return bad(&mut c, "504 Gateway Timeout") };
    let _ = up.set_nodelay(true);
    let _ = c.set_nodelay(true);
    let mut up_w = match up.try_clone() {
        Ok(u) => u,
        Err(_) => return,
    };
    if method == "CONNECT" {
        if c.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").is_err() {
            return;
        }
        if end < head.len() {
            let _ = up_w.write_all(&head[end..]);
        }
    } else {
        // origin form, one request per connection (a keep-alive connection could next ask another host)
        let mut out = format!("{} {} {}\r\n", method, path, ver);
        for l in lines {
            let lower = l.to_ascii_lowercase();
            if l.is_empty() || lower.starts_with("proxy-connection:") || lower.starts_with("connection:") || lower.starts_with("keep-alive:") {
                continue;
            }
            out.push_str(l);
            out.push_str("\r\n");
        }
        out.push_str("Connection: close\r\n\r\n");
        if up_w.write_all(out.as_bytes()).is_err() {
            return;
        }
        if end < head.len() {
            let _ = up_w.write_all(&head[end..]);
        }
    }
    pipe(c, up, st);
}

/// starts the proxy on 127.0.0.1 (a free port); returns the port
pub fn start(st: Arc<Stats>) -> std::io::Result<u16> {
    let l = TcpListener::bind("127.0.0.1:0")?;
    let port = l.local_addr()?.port();
    let cache: Cache = Arc::new(Mutex::new(HashMap::new()));
    std::thread::Builder::new().stack_size(STACK).spawn(move || {
        for c in l.incoming().flatten() {
            let (cache, st) = (cache.clone(), st.clone());
            let _ = std::thread::Builder::new().stack_size(STACK).spawn(move || serve(c, cache, st));
        }
    })?;
    Ok(port)
}
