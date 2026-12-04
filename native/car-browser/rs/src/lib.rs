//! Shared parts of the Car Browser's native programs (cbplayer, cbweb).
pub mod mgvf;
pub mod netproxy;
pub mod va;

/// no transparent huge pages for this process and the ones it starts (kept across exec): a 2 MB page for every
/// touched heap would make a small program big on a kernel set to "always"
pub fn no_huge_pages() {
    unsafe { libc::prctl(41 /* PR_SET_THP_DISABLE */, 1, 0, 0, 0); }
}

/// A core size limit of exactly 1 byte for this process and everything it starts (Chrome, FFmpeg): the head unit's
/// crash handler takes core dumps through a pipe and restarts the whole unit; with RLIMIT_CORE = 1 the kernel skips
/// the dump (mgu-deploy gives its tools' services LimitCORE=1 for the same reason). Called first in every main.
pub fn no_core_dump() {
    let r = libc::rlimit { rlim_cur: 1, rlim_max: 1 };
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &r) };
}
