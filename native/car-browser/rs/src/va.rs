//! The GPU's video decoder (VA-API) without linking libva: FFmpeg's VA-API code calls `vaX`, and each `vaX` here is a
//! jump through a table that `load` fills from the unit's own libva (dlopen: libva.so.2, else the unit's libva.so.1,
//! the same with libva-drm). Before `load`, or for a function the library lacks, a call answers "unimplemented"
//! (or a null pointer), so FFmpeg fails cleanly and the player decodes in software.
//!
//! The list is what the static FFmpeg (Dockerfile.ffmpeg) leaves undefined: `nm -u out/ff/lib/*.a | grep ' va'`.
use std::ffi::{c_void, CString};

const VA_STATUS_ERROR_UNIMPLEMENTED: i32 = 0x14;
extern "C" fn unimplemented() -> i32 {
    VA_STATUS_ERROR_UNIMPLEMENTED
}
extern "C" fn null() -> usize {
    0
}

macro_rules! va_table {
    ($( $i:literal $name:ident $lib:ident $fb:ident ),* $(,)?) => {
        const N: usize = [$( stringify!($name) ),*].len();
        const NAMES: [(&str, Lib); N] = [$( (stringify!($name), Lib::$lib) ),*];
        #[no_mangle]
        static mut CB_VA_TABLE: [usize; N] = [0; N];
        static FALLBACK: [extern "C" fn() -> usize; N] = [$( fb!($fb) ),*];
        $(
            core::arch::global_asm!(
                concat!(".globl ", stringify!($name), "\n.type ", stringify!($name), ",@function\n", stringify!($name), ":\n",
                        "    jmp *({t}+8*", stringify!($i), ")(%rip)\n"),
                t = sym CB_VA_TABLE,
                options(att_syntax)
            );
        )*
    };
}
macro_rules! fb {
    (err) => { unsafe { std::mem::transmute::<extern "C" fn() -> i32, extern "C" fn() -> usize>(unimplemented) } };
    (null) => { null };
}

#[derive(Clone, Copy, PartialEq)]
enum Lib {
    Va,
    Drm,
}

include!("va_list.rs");

/// before anything decodes: every entry its fallback
fn reset() {
    unsafe {
        let t = &mut *std::ptr::addr_of_mut!(CB_VA_TABLE);
        for i in 0..N {
            t[i] = FALLBACK[i] as usize;
        }
    }
}

fn open(names: &[&str]) -> Option<(*mut c_void, String)> {
    for n in names {
        let c = CString::new(*n).unwrap();
        let h = unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
        if !h.is_null() {
            return Some((h, n.to_string()));
        }
    }
    None
}

/// loads the unit's libva; Ok(libraries loaded, functions it lacks) when the decoder can be tried
pub fn load() -> Result<(String, Vec<&'static str>), String> {
    reset();
    let (va, va_n) = open(&["libva.so.2", "libva.so.1"]).ok_or("no libva")?;
    let (drm, drm_n) = open(&["libva-drm.so.2", "libva-drm.so.1"]).ok_or("no libva-drm")?;
    let mut missing = Vec::new();
    unsafe {
        let t = &mut *std::ptr::addr_of_mut!(CB_VA_TABLE);
        for (i, (name, lib)) in NAMES.iter().enumerate() {
            let c = CString::new(*name).unwrap();
            let mut p = libc::dlsym(if *lib == Lib::Drm { drm } else { va }, c.as_ptr());
            if p.is_null() {
                p = libc::dlsym(if *lib == Lib::Drm { va } else { drm }, c.as_ptr());
            }
            if p.is_null() {
                missing.push(*name);
            } else {
                t[i] = p as usize;
            }
        }
    }
    if missing.iter().any(|m| matches!(*m, "vaGetDisplayDRM" | "vaInitialize" | "vaCreateConfig" | "vaCreateContext" | "vaCreateSurfaces" | "vaBeginPicture" | "vaEndPicture" | "vaRenderPicture")) {
        reset();
        return Err(format!("libva lacks {:?}", missing));
    }
    Ok((format!("{} + {}", va_n, drm_n), missing))
}
