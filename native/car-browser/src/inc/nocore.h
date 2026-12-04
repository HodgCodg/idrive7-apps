// Every helper (and what it starts: Chrome, FFmpeg) gets a core size limit of exactly 1 byte. The head unit's crash
// handler takes core dumps through a pipe and restarts the whole unit for a crash it sees; with RLIMIT_CORE = 1 the
// kernel skips the dump of a pipe handler (mgu-deploy gives its tools' services LimitCORE=1 for the same reason).
// A crash of ours then ends only our process. Included into every src/*.c by build.sh (-include).
#include <sys/resource.h>
__attribute__((constructor)) static void cb_no_core_dump(void) {
    struct rlimit r = {1, 1};
    setrlimit(RLIMIT_CORE, &r);
}
