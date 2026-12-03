//! The renderer's frame file (kit/renderd/PROTOCOL.md "Video"): a 64-byte header and NSLOT slots of I420. The writer
//! fills slot (slot + 1) % nslot, then sets slot, then seq + 1.
use std::ptr;
use std::sync::atomic::{fence, Ordering};

pub const NSLOT: usize = 3;

pub struct FrameFile {
    base: *mut u8,
    pub w: usize,
    pub h: usize,
}

/// matrix: 0 BT.601, 1 BT.709; range: 0 limited (16-235), 1 full (JPEG)
pub fn map(path: &str, w: usize, h: usize, matrix: u32, range: u32) -> Result<FrameFile, String> {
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
        *hdr = 0x4656_474d; // "MGVF"
        *hdr.add(1) = 1;
        *hdr.add(2) = w as u32;
        *hdr.add(3) = h as u32;
        *hdr.add(6) = NSLOT as u32;
        *hdr.add(7) = matrix;
        *hdr.add(8) = range;
        Ok(FrameFile { base, w, h })
    }
}

impl FrameFile {
    /// the next slot to fill: (Y, U, V) planes, rows without padding
    pub fn next(&mut self) -> (&mut [u8], &mut [u8], &mut [u8]) {
        unsafe {
            let hdr = self.base as *mut u32;
            let slot = ((ptr::read_volatile(hdr.add(5)) as usize) + 1) % NSLOT;
            let (w, h) = (self.w, self.h);
            let d = self.base.add(64 + slot * w * h * 3 / 2);
            (
                std::slice::from_raw_parts_mut(d, w * h),
                std::slice::from_raw_parts_mut(d.add(w * h), w * h / 4),
                std::slice::from_raw_parts_mut(d.add(w * h * 5 / 4), w * h / 4),
            )
        }
    }
    /// show the slot `next` gave
    pub fn publish(&mut self) {
        unsafe {
            let hdr = self.base as *mut u32;
            let slot = ((ptr::read_volatile(hdr.add(5)) as usize) + 1) % NSLOT;
            fence(Ordering::SeqCst);
            ptr::write_volatile(hdr.add(5), slot as u32);
            fence(Ordering::SeqCst);
            let seq = ptr::read_volatile(hdr.add(4));
            ptr::write_volatile(hdr.add(4), seq.wrapping_add(1));
        }
    }
    /// copy planes with strides into the next slot and show it
    pub fn put(&mut self, planes: [(*const u8, usize); 3]) {
        let (w, h) = (self.w, self.h);
        let (y, u, v) = self.next();
        unsafe {
            for r in 0..h {
                ptr::copy_nonoverlapping(planes[0].0.add(r * planes[0].1), y.as_mut_ptr().add(r * w), w);
            }
            for (p, dst) in [(planes[1], u), (planes[2], v)] {
                for r in 0..h / 2 {
                    ptr::copy_nonoverlapping(p.0.add(r * p.1), dst.as_mut_ptr().add(r * w / 2), w / 2);
                }
            }
        }
        self.publish();
    }
}
