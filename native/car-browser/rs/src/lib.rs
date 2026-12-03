//! Shared parts of the Car Browser's native programs (cbplayer, cbweb).
pub mod mgvf;
pub mod netproxy;
pub mod va;

/// no transparent huge pages for this process and the ones it starts (kept across exec): a 2 MB page for every
/// touched heap would make a small program big on a kernel set to "always"
pub fn no_huge_pages() {
    unsafe { libc::prctl(41 /* PR_SET_THP_DISABLE */, 1, 0, 0, 0); }
}
