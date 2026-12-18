/*
 * bass-tap - how loud the bass of the car's music is, for the Bass Ambient app (apps/bass_ambient/bass.js).
 *
 * Started as root by bass-tap.service. It makes /run/bass-tap/level.sock (anyone may connect: it only ever sends
 * levels), then gives up root for good: uid nobody (65534), group mgu_alsa (the SmartXbar's shared memory group).
 * It never opens audio as root: a SmartXbar lock made by root leaves CarPlay silent.
 *
 * Two ways to hear the music, while at least one client is connected:
 *  shm (0.2.0, first choice): the SmartXbar's own ring buffers in /dev/shm (<port>_ringbuffer, Intel's open source
 *      SmartXbar / AVB-AudioModules: IasAudioRingBufferReal + the samples, one channel after another). They are
 *      mapped READ-ONLY and only looked at: the write position is followed and the newest samples are copied; no
 *      read position, lock or flag is ever touched, so the speakers, CarPlay and the router cannot notice. Every
 *      readable 48 kHz playback buffer is watched; the loudest media one is used (hysteresis), so CarPlay, Bluetooth,
 *      USB and the radio all work, without any route.
 *  pcm (0.1.0, fallback when no buffer is readable): captures smartx:FingerPrintSink_CF_48_STEREO (the song
 *      recognition sink; the app routes the playing source there; radio only on the car).
 * Every 20 ms each client gets
 *     L <level 0..1> <beat 0|1> <bass dBFS> <full dBFS>\n
 * and every second  M shm <buffer name> | M pcm <port> | M none.
 * A client may send commands (one a line): SCAN (S lines: who it runs as, every buffer and its layout and level;
 * F lines: every *_ringbuffer file and why it is or is not used), DUMP <buffer> <offset> <length> (D lines: its bytes in
 * hex, read only), LAYOUT <buffer> <header off> <data off> <period> <periods> <channels> <format> (for a header the
 * search misses: the app sends it, so a new firmware needs no new tool), USE <name>
 * (that buffer only), PREFER <part of a name> (that one while it moves, else the loudest: the app names the playing
 * source), AUTO, PCM (the old capture only). The M line ends with cpu=<percent of one core> over the last second.
 * level: the bass envelope (two 2nd-order low passes at 150 Hz, fast attack, slower release) over a slowly falling
 * peak, so it fills 0..1 at any volume. beat: the envelope jumped clearly above its recent average.
 * A capture that cannot open or breaks sends "E <reason>" and is tried again every 2 s. With no client the port is
 * closed again. libasound is loaded at run time (the car has 1.1.5; nothing is linked against a newer one).
 *
 * Build: native/bass-tap/build.sh (Ubuntu 18.04 = the car's glibc 2.27, SSE4.2, no AVX).
 * Test on a PC: BASS_TAP_SOCK=/tmp/b.sock BASS_TAP_PCM=default ./bass-tap   (as a normal user: no privileges dropped)
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dirent.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/time.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define RATE 48000
#define CH 2
#define BLOCK 480                 /* 10 ms */
#define SEND_EVERY 2              /* blocks: a line every 20 ms */
#define MAXC 8
#define NOBODY 65534

/* the few libasound calls, by name (ABI stable since 1.0) */
typedef struct snd_pcm snd_pcm_t;
static int (*p_open)(snd_pcm_t **, const char *, int, int);
static int (*p_set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
static long (*p_readi)(snd_pcm_t *, void *, unsigned long);
static int (*p_recover)(snd_pcm_t *, int, int);
static int (*p_close)(snd_pcm_t *);
static const char *(*p_strerror)(int);
#define SND_PCM_STREAM_CAPTURE 1
#define SND_PCM_FORMAT_S16_LE 2
#define SND_PCM_ACCESS_RW_INTERLEAVED 3
#define SND_PCM_NONBLOCK 1

static int load_alsa(char *why, size_t n) {
    void *h = dlopen("libasound.so.2", RTLD_NOW);
    if (!h) { snprintf(why, n, "no libasound: %s", dlerror()); return -1; }
    p_open = dlsym(h, "snd_pcm_open"); p_set_params = dlsym(h, "snd_pcm_set_params"); p_readi = dlsym(h, "snd_pcm_readi");
    p_recover = dlsym(h, "snd_pcm_recover"); p_close = dlsym(h, "snd_pcm_close"); p_strerror = dlsym(h, "snd_strerror");
    if (!p_open || !p_set_params || !p_readi || !p_recover || !p_close || !p_strerror) { snprintf(why, n, "libasound lacks a symbol"); return -1; }
    return 0;
}

/* 2nd-order Butterworth low pass (RBJ), direct form I */
typedef struct { double b0, b1, b2, a1, a2, x1, x2, y1, y2; } biquad;
static void lp_init(biquad *q, double fc) {
    double w = 2 * M_PI * fc / RATE, c = cos(w), al = sin(w) / (2 * M_SQRT1_2), a0 = 1 + al;
    q->b0 = (1 - c) / 2 / a0; q->b1 = (1 - c) / a0; q->b2 = q->b0; q->a1 = -2 * c / a0; q->a2 = (1 - al) / a0;
    q->x1 = q->x2 = q->y1 = q->y2 = 0;
}
static inline double lp(biquad *q, double x) {
    double y = q->b0 * x + q->b1 * q->x1 + q->b2 * q->x2 - q->a1 * q->y1 - q->a2 * q->y2;
    q->x2 = q->x1; q->x1 = x; q->y2 = q->y1; q->y1 = y;
    return y;
}

typedef struct {
    biquad f1, f2;
    double env, avg, peak, lvl;
    int since_beat;
} dsp;
#define PEAK_FLOOR 0.01            /* -40 dBFS: bass quieter than this is never stretched to a full level */
static void dsp_init(dsp *d) { memset(d, 0, sizeof *d); lp_init(&d->f1, 150); lp_init(&d->f2, 150); d->peak = PEAK_FLOOR; }

static double db(double rms) { return rms > 1e-9 ? 20 * log10(rms) : -120; }

/* one block of mono samples (-1..1) in; bass and full-band RMS (0..1) out; the envelope moved on */
static void dsp_block(dsp *d, const double *s, int frames, double *bass_rms, double *full_rms, int *beat) {
    double sb = 0, sf = 0;
    if (frames <= 0) { *bass_rms = *full_rms = 0; *beat = 0; return; }
    for (int i = 0; i < frames; i++) {
        double m = s[i];
        double b = lp(&d->f2, lp(&d->f1, m));
        sb += b * b; sf += m * m;
    }
    *bass_rms = sqrt(sb / frames); *full_rms = sqrt(sf / frames);
    double e = *bass_rms;
    d->env = e > d->env ? d->env + 0.6 * (e - d->env) : d->env + 0.12 * (e - d->env);   /* ~10 ms up, ~80 ms down */
    d->avg += 0.02 * (d->env - d->avg);                                                  /* ~0.5 s */
    d->peak = d->env > d->peak ? d->env : d->peak * 0.9985;                              /* -1.3 dB a second */
    if (d->peak < PEAK_FLOOR) d->peak = PEAK_FLOOR;
    double v = d->env / d->peak;
    d->lvl = v < 0 ? 0 : v > 1 ? 1 : v;
    d->since_beat++;
    *beat = 0;
    if (d->env > d->avg * 1.5 && d->env > d->peak * 0.35 && d->env > PEAK_FLOOR && d->since_beat > 15) { *beat = 1; d->since_beat = 0; }  /* >=150 ms apart */
}

static int clients[MAXC];
static int nclients;
static void drop(int i) { close(clients[i]); clients[i] = clients[--nclients]; }
static void send_all(const char *line) {
    size_t n = strlen(line);
    for (int i = 0; i < nclients;) {
        ssize_t w = send(clients[i], line, n, MSG_DONTWAIT | MSG_NOSIGNAL);
        if (w < 0 && errno != EAGAIN && errno != EWOULDBLOCK) drop(i); else i++;
    }
}

/* ---- the SmartXbar's ring buffers, read-only ---- */
#define SHM_DIR_DEFAULT "/dev/shm"
#define MAXB 96
typedef struct {
    char name[160];
    ino_t ino;
    const uint8_t *map; size_t size;
    size_t hdr;                    /* offset of IasAudioRingBufferReal */
    uint32_t P, N, C, fmt, ss;     /* period size, periods, channels, format (1 f32, 2 s16, 3 s32), bytes a sample */
    size_t data;                   /* offset of the samples: channel c at data + c*N*P*ss */
    uint32_t lastw; int primed;
    double e;                      /* full-band energy, smoothed over ~1 s */
    int stuck;                     /* ticks without the write position moving */
    int media;                     /* a playback buffer a music source would be in (not a microphone / capture) */
} rbuf;
static rbuf bufs[MAXB];
static int nbufs;
/* why each *_ringbuffer file was or was not used (SCAN shows it) */
#define MAXR 128
static char why_name[MAXR][120]; static char why_txt[MAXR][120]; static int nwhy;
/* a layout given by a client (LAYOUT): for a firmware whose header the search does not find */
typedef struct { char name[120]; size_t hdr, data; uint32_t P, N, C, fmt; } layout;
static layout lays[16]; static int nlays;
static const char *shm_dir = SHM_DIR_DEFAULT;

static inline uint32_t u32at(const uint8_t *m, size_t o) { uint32_t v; memcpy(&v, m + o, 4); return v; }
static inline int64_t i64at(const uint8_t *m, size_t o) { int64_t v; memcpy(&v, m + o, 8); return v; }

/* find the ring buffer's header by its values (the firmware's build may move it): period size, periods, channels,
 * channels max, read and write offset, format, sample size, fill level, two bools, two atomic bools, then the
 * offset pointer to the samples (boost offset_ptr: relative to its own address) */
static int find_header(rbuf *b) {
    const uint8_t *m = b->map;
    for (size_t o = 0; o + 64 <= b->size; o += 4) {
        uint32_t P = u32at(m, o), N = u32at(m, o + 4), C = u32at(m, o + 8), Cm = u32at(m, o + 12);
        if (P < 16 || P > 8192 || N < 2 || N > 64 || C < 1 || C > 32 || (Cm && Cm < C) || Cm > 64) continue;   /* BMW's build leaves channels-max 0 */
        uint32_t tot = P * N, r = u32at(m, o + 16), w = u32at(m, o + 20), fmt = u32at(m, o + 24), ss = u32at(m, o + 28), lvl = u32at(m, o + 32);
        if (tot > (1u << 20) || r >= tot || w >= tot || fmt < 1 || fmt > 3 || ss != (fmt == 2 ? 2u : 4u) || lvl > tot) continue;
        if (m[o + 36] > 1 || m[o + 37] > 1 || m[o + 38] > 1 || m[o + 39] > 1) continue;
        size_t need = (size_t)tot * C * ss;
        for (size_t k = 40; k <= 64; k += 8) {
            if ((o + k) % 8) continue;
            int64_t v = i64at(m, o + k);
            if (v == 1 || v == 0) continue;
            int64_t d = (int64_t)(o + k) + v;
            if (d < 0 || (uint64_t)d + need > b->size || (d % 16)) continue;
            b->hdr = o; b->P = P; b->N = N; b->C = C; b->fmt = fmt; b->ss = ss; b->data = (size_t)d;
            return 0;
        }
    }
    return -1;
}

static void unmap_all(void) { for (int i = 0; i < nbufs; i++) munmap((void *)bufs[i].map, bufs[i].size); nbufs = 0; }

/* every readable *_ringbuffer of a 48 kHz port with a header we understand */
static void scan_bufs(void) {
    unmap_all(); nwhy = 0;
    DIR *dir = opendir(shm_dir);
    if (!dir) return;
    struct dirent *de;
    while ((de = readdir(dir)) && nbufs < MAXB) {
        const char *n = de->d_name; size_t L = strlen(n);
        if (L < 12 || strcmp(n + L - 11, "_ringbuffer")) continue;
        int wi = nwhy < MAXR ? nwhy++ : -1;
        if (wi >= 0) { snprintf(why_name[wi], sizeof why_name[wi], "%.*s", (int)(L - 11), n); why_txt[wi][0] = 0; }
#define WHY(...) do { if (wi >= 0) snprintf(why_txt[wi], sizeof why_txt[wi], __VA_ARGS__); } while (0)
        char path[400]; snprintf(path, sizeof path, "%s/%s", shm_dir, n);
        int fd = open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);   /* never waits, never a link */
        if (fd < 0) { WHY("open: %s", strerror(errno)); continue; }
        struct stat st;
        if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size < 128 || st.st_size > (64 << 20)) { WHY("not a plain file of 128 B..64 MB"); close(fd); continue; }
        void *mp = mmap(NULL, st.st_size, PROT_READ, MAP_SHARED, fd, 0);   /* PROT_READ: nothing here can write to it */
        close(fd);
        if (mp == MAP_FAILED) { WHY("mmap: %s", strerror(errno)); continue; }
        rbuf *b = &bufs[nbufs]; memset(b, 0, sizeof *b);
        snprintf(b->name, sizeof b->name, "%.*s", (int)(L - 11), n);
        b->ino = st.st_ino; b->map = mp; b->size = st.st_size; b->e = 0;
        int given = 0;
        for (int k = 0; k < nlays; k++) if (!strcmp(lays[k].name, b->name)) {
            layout *y = &lays[k];
            uint32_t ss = y->fmt == 2 ? 2 : 4;
            if (y->hdr + 24 <= b->size && y->data + (size_t)y->P * y->N * y->C * ss <= b->size) {
                b->hdr = y->hdr; b->data = y->data; b->P = y->P; b->N = y->N; b->C = y->C; b->fmt = y->fmt; b->ss = ss; given = 1;
            }
        }
        if (!given && find_header(b)) { WHY("size %ld: no header found", (long)st.st_size); munmap(mp, st.st_size); continue; }
        WHY("ok%s size %ld hdr %zu data %zu", given ? " (layout given)" : "", (long)st.st_size, b->hdr, b->data);
        /* a microphone or a capture (the router writes, a client reads) is not where music is played */
        b->media = strstr(b->name, "_48_") && !(strstr(b->name, "SOURCE") || strstr(b->name, "MIC") || strstr(b->name, "Sink_") || (L > 13 && n[L - 13] == '_' && n[L - 12] == 'c'));
        nbufs++;
    }
    closedir(dir);
}

/* the newest frames of one buffer since the last look, as mono (all channels averaged); returns the count */
#define MAXF 4800
static int read_new(rbuf *b, double *out) {
    const uint8_t *m = b->map;
    uint32_t tot = b->P * b->N;
    uint32_t w = u32at(m, b->hdr + 20);           /* only ever read */
    if (w >= tot) return 0;
    if (!b->primed) { b->lastw = w; b->primed = 1; return 0; }
    uint32_t n = (w + tot - b->lastw) % tot;
    if (n == 0) { b->stuck++; return 0; }
    b->stuck = 0;
    if (n > MAXF) n = MAXF;
    if (n > tot / 2) n = tot / 2;                 /* far behind: the newest half only */
    uint32_t start = (w + tot - n) % tot;
    for (uint32_t i = 0; i < n; i++) out[i] = 0;
    for (uint32_t c = 0; c < b->C; c++) {
        size_t base = b->data + (size_t)c * tot * b->ss;
        for (uint32_t i = 0; i < n; i++) {
            size_t at = base + (size_t)((start + i) % tot) * b->ss;
            double v;
            if (b->fmt == 2) { int16_t x; memcpy(&x, m + at, 2); v = x / 32768.0; }
            else if (b->fmt == 3) { int32_t x; memcpy(&x, m + at, 4); v = x / 2147483648.0; }
            else { float x; memcpy(&x, m + at, 4); v = (x == x && x < 8 && x > -8) ? x : 0; }
            out[i] += v / b->C;
        }
    }
    b->lastw = w;
    return (int)n;
}

static int gone(rbuf *b) {   /* the router made the buffer again (a restart): look again */
    char path[400]; struct stat st;
    snprintf(path, sizeof path, "%s/%s_ringbuffer", shm_dir, b->name);
    return stat(path, &st) || st.st_ino != b->ino;
}

static void drop_root(void) {
    if (geteuid() != 0) return;
    struct group *g = getgrnam("mgu_alsa");
    if (!g) { fprintf(stderr, "bass-tap: no group mgu_alsa\n"); exit(1); }
    gid_t gids[2] = { g->gr_gid, 0 }; int ng = 1;
    struct group *av = getgrnam("mgu_avbs");                /* the AVB buffers to the amplifier: read only, too */
    if (av) gids[ng++] = av->gr_gid;
    if (setgroups(ng, gids) || setgid(gids[0]) || setuid(NOBODY)) { perror("bass-tap: drop root"); exit(1); }
    if (setuid(0) == 0) { fprintf(stderr, "bass-tap: still root\n"); exit(1); }
}

/* our own CPU since the last call, in % of one core */
static double cpu_now(struct rusage *ru0, struct timespec *t0, double last) {
    struct rusage ru; getrusage(RUSAGE_SELF, &ru); struct timespec t1; clock_gettime(CLOCK_MONOTONIC, &t1);
    double used = (ru.ru_utime.tv_sec - ru0->ru_utime.tv_sec + ru.ru_stime.tv_sec - ru0->ru_stime.tv_sec)
        + (ru.ru_utime.tv_usec - ru0->ru_utime.tv_usec + ru.ru_stime.tv_usec - ru0->ru_stime.tv_usec) / 1e6;
    double wall = (t1.tv_sec - t0->tv_sec) + (t1.tv_nsec - t0->tv_nsec) / 1e9;
    if (wall < 0.2) return last;
    *ru0 = ru; *t0 = t1;
    return 100 * used / wall;
}

static void send_one(int c, const char *line) { send(c, line, strlen(line), MSG_DONTWAIT | MSG_NOSIGNAL); }

static void scan_lines(int c) {
    char l[600];
    gid_t gs[32]; int ng = getgroups(32, gs);
    int o = snprintf(l, sizeof l, "S uid %d gid %d groups", (int)getuid(), (int)getgid());
    for (int i = 0; i < ng && o < 500; i++) { struct group *g = getgrgid(gs[i]); o += snprintf(l + o, sizeof l - o, " %d(%s)", (int)gs[i], g ? g->gr_name : "?"); }
    snprintf(l + o, sizeof l - o, "\n"); send_one(c, l);
    for (int i = 0; i < nwhy; i++) { snprintf(l, sizeof l, "F %s: %s\n", why_name[i], why_txt[i]); send_one(c, l); }
    snprintf(l, sizeof l, "S found %d buffers in %s\n", nbufs, shm_dir); send_one(c, l);
    for (int i = 0; i < nbufs; i++) {
        rbuf *b = &bufs[i];
        snprintf(l, sizeof l, "S %s per=%u n=%u ch=%u fmt=%u media=%d moving=%d db=%.1f\n", b->name, b->P, b->N, b->C, b->fmt, b->media,
                 b->stuck < 50, b->e > 1e-12 ? 10 * log10(b->e) : -120.0);
        send_one(c, l);
    }
}

int main(void) {
    struct rlimit r = {1, 1};
    setrlimit(RLIMIT_CORE, &r);               /* a core dump of ours must never reach the unit's crash handler */
    signal(SIGPIPE, SIG_IGN);
    const char *path = getenv("BASS_TAP_SOCK") ? getenv("BASS_TAP_SOCK") : "/run/bass-tap/level.sock";
    const char *pcm_name = getenv("BASS_TAP_PCM") ? getenv("BASS_TAP_PCM") : "smartx:FingerPrintSink_CF_48_STEREO";
    if (getenv("BASS_TAP_SHM_DIR")) shm_dir = getenv("BASS_TAP_SHM_DIR");

    if (geteuid() == 0) { mkdir("/run/bass-tap", 0755); }
    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_un a = { .sun_family = AF_UNIX };
    snprintf(a.sun_path, sizeof a.sun_path, "%s", path);
    unlink(path);
    if (ls < 0 || bind(ls, (struct sockaddr *)&a, sizeof a) || listen(ls, 4)) { perror("bass-tap: socket"); return 1; }
    chmod(path, 0666);
    drop_root();
    prctl(PR_SET_DUMPABLE, 0);

    char why[200] = "";
    int alsa_ok = load_alsa(why, sizeof why) == 0;
    snd_pcm_t *pcm = NULL;
    dsp d; dsp_init(&d);
    short sbuf[BLOCK * CH];
    static double mono[MAXF], tmp[MAXF];
    time_t retry_at = 0, scanned_at = 0, mode_at = 0;
    int blocks = 0, ticks = 0, cur = -1, forced = 0, want_pcm = 0, cand = -1, cand_ticks = 0;
    char forced_name[256] = "", prefer[128] = "";
    struct rusage ru0; getrusage(RUSAGE_SELF, &ru0); double cpu = 0; struct timespec cpu_t0; clock_gettime(CLOCK_MONOTONIC, &cpu_t0);
    double bass_acc = 0, full_acc = 0; int beat_acc = 0;
    fprintf(stderr, "bass-tap 0.2.2: listening on %s; buffers in %s, else capture %s\n", path, shm_dir, pcm_name);

    for (;;) {
        struct pollfd pf = { .fd = ls, .events = POLLIN };
        if (poll(&pf, 1, nclients ? 0 : 1000) > 0) {
            int c = accept4(ls, NULL, NULL, SOCK_CLOEXEC);
            if (c >= 0) { if (nclients < MAXC) clients[nclients++] = c; else close(c); }
        }
        /* commands, and clients that hung up */
        for (int i = 0; i < nclients;) {
            char cmd[256];
            ssize_t n = recv(clients[i], cmd, sizeof cmd - 1, MSG_DONTWAIT);
            if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) { drop(i); continue; }
            if (n > 0) {
                cmd[n] = 0;
                char *nl = strchr(cmd, '\n'); if (nl) *nl = 0;
                if (!strncmp(cmd, "SCAN", 4)) { scan_bufs(); scanned_at = time(NULL); cur = -1; usleep(300000);
                    for (int t = 0; t < 30; t++) { for (int k = 0; k < nbufs; k++) { int f = read_new(&bufs[k], tmp); if (f > 0) { double e = 0; for (int j = 0; j < f; j++) e += tmp[j] * tmp[j]; bufs[k].e = e / f; } } usleep(10000); }
                    scan_lines(clients[i]); }
                else if (!strncmp(cmd, "USE ", 4)) { snprintf(forced_name, sizeof forced_name, "%s", cmd + 4); forced = 1; want_pcm = 0; cur = -1; send_one(clients[i], "OK\n"); }
                else if (!strncmp(cmd, "DUMP ", 5)) {
                    /* DUMP <buffer> <offset> <length>: the bytes, hex, 32 a line (read only; at most 64 KB) */
                    char nm[160]; long off = 0, len = 0;
                    if (sscanf(cmd + 5, "%159s %ld %ld", nm, &off, &len) == 3) {
                        if (!nbufs) scan_bufs();
                        char path[400]; snprintf(path, sizeof path, "%s/%s_ringbuffer", shm_dir, nm);
                        int fd = strchr(nm, '/') ? -1 : open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW);
                        struct stat st;
                        if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode)) { char e[200]; snprintf(e, sizeof e, "D error %s\n", strerror(errno)); send_one(clients[i], e); if (fd >= 0) close(fd); }
                        else {
                            if (len > 65536) len = 65536;
                            if (off < 0) off = 0;
                            if (off > st.st_size) off = st.st_size;
                            if (off + len > st.st_size) len = st.st_size - off;
                            const uint8_t *mp = st.st_size ? mmap(NULL, st.st_size, PROT_READ, MAP_SHARED, fd, 0) : MAP_FAILED;
                            close(fd);
                            char hd[120]; snprintf(hd, sizeof hd, "D size %ld\n", (long)st.st_size); send_one(clients[i], hd);
                            if (mp != MAP_FAILED) {
                                for (long q = off; q < off + len; q += 32) {
                                    char hx[200]; int h = snprintf(hx, sizeof hx, "D %06lx", q);
                                    for (long z = q; z < q + 32 && z < off + len; z++) h += snprintf(hx + h, sizeof hx - h, "%s%02x", (z - q) % 4 ? "" : " ", mp[z]);
                                    snprintf(hx + h, sizeof hx - h, "\n");
                                    /* blocking briefly is fine here: the client asked for it */
                                    send(clients[i], hx, strlen(hx), MSG_NOSIGNAL);
                                }
                                munmap((void *)mp, st.st_size);
                            }
                        }
                    }
                }
                else if (!strncmp(cmd, "LAYOUT ", 7)) {
                    /* LAYOUT <buffer> <header offset> <data offset> <period> <periods> <channels> <format 1|2|3> */
                    layout y; memset(&y, 0, sizeof y); unsigned long h, dd; unsigned P, N, C, f;
                    if (sscanf(cmd + 7, "%119s %lu %lu %u %u %u %u", y.name, &h, &dd, &P, &N, &C, &f) == 7 && P && N && C && C <= 32 && f >= 1 && f <= 3 && nlays < 16) {
                        y.hdr = h; y.data = dd; y.P = P; y.N = N; y.C = C; y.fmt = f;
                        int k = 0; while (k < nlays && strcmp(lays[k].name, y.name)) k++;
                        lays[k] = y; if (k == nlays) nlays++;
                        scanned_at = 0; nbufs = nbufs ? nbufs : 0; unmap_all(); cur = -1;
                        send_one(clients[i], "OK\n");
                    } else send_one(clients[i], "ERR LAYOUT\n");
                }
                else if (!strncmp(cmd, "PREFER ", 7)) { snprintf(prefer, sizeof prefer, "%s", cmd + 7); forced = 0; want_pcm = 0; send_one(clients[i], "OK\n"); }
                else if (!strncmp(cmd, "AUTO", 4)) { forced = 0; want_pcm = 0; prefer[0] = 0; cur = -1; send_one(clients[i], "OK\n"); }
                else if (!strncmp(cmd, "PCM", 3)) { want_pcm = 1; cur = -1; send_one(clients[i], "OK\n"); }
            }
            i++;
        }
        if (!nclients) {
            if (pcm) { p_close(pcm); pcm = NULL; fprintf(stderr, "bass-tap: no client, port closed\n"); }
            if (nbufs) unmap_all();
            cur = -1;
            continue;
        }

        int frames = 0;
        if (!want_pcm) {
            if (time(NULL) - scanned_at >= 5) {
                /* (again every 5 s: a source that started later, a buffer made again) */
                int had = nbufs;
                char curname[160] = ""; if (cur >= 0) snprintf(curname, sizeof curname, "%s", bufs[cur].name);
                if (!had || (cur >= 0 && gone(&bufs[cur])) || time(NULL) - scanned_at >= 30) {
                    scan_bufs(); cur = -1;
                    for (int k = 0; k < nbufs; k++) if (curname[0] && !strcmp(bufs[k].name, curname)) cur = k;
                }
                scanned_at = time(NULL);
            }
            if (nbufs && pcm) { p_close(pcm); pcm = NULL; }   /* buffers came: the old capture is not needed */
            /* every buffer moved on; the loudest media one is listened to */
            int best = -1;
            for (int k = 0; k < nbufs; k++) {
                rbuf *b = &bufs[k];
                int f = read_new(b, k == cur ? mono : tmp);
                double e = 0;
                const double *src = k == cur ? mono : tmp;
                for (int j = 0; j < f; j++) e += src[j] * src[j];
                if (f > 0) b->e += 0.05 * (e / f - b->e);
                else if (b->stuck > 25) b->e *= 0.9;
                if (k == cur) frames = f;
                if (forced) { if (!strcmp(b->name, forced_name)) best = k; continue; }
                if (!b->media || b->stuck > 25) continue;
                if (best < 0 || b->e > bufs[best].e) best = k;
            }
            /* the playing source's own buffer, named by the app, while it moves */
            int pref = -1;
            if (!forced && prefer[0]) for (int k = 0; k < nbufs; k++) if (strstr(bufs[k].name, prefer) && bufs[k].stuck <= 25) { pref = k; break; }
            if (pref >= 0) { if (pref != cur) { cur = pref; dsp_init(&d); cand = -1; } best = cur; }
            if (pref < 0 && best >= 0 && bufs[best].e < 1e-9 && !forced) best = cur;      /* all quiet: stay */
            if (pref >= 0) { /* chosen above */ }
            else if (forced) { if (best != cur) { cur = best; dsp_init(&d); } }
            else if (cur < 0 || best < 0) { if (best != cur) { cur = best; dsp_init(&d); } }
            else if (best != cur) {
                /* another one clearly louder (6 dB) for a second: switch */
                if (cand != best) { cand = best; cand_ticks = 0; }
                if (bufs[best].e > bufs[cur].e * 4 || bufs[cur].stuck > 50) { if (++cand_ticks > 100) { cur = best; dsp_init(&d); cand = -1; } }
                else cand_ticks = 0;
            }
            if (cur >= 0 && frames > 0) {
                double br, fr; int bt;
                dsp_block(&d, mono, frames, &br, &fr, &bt);
                bass_acc += br * br; full_acc += fr * fr; beat_acc |= bt; blocks++;
            }
            if (nbufs && time(NULL) != mode_at) {   /* none readable at all: the old capture below says M pcm */
                mode_at = time(NULL);
                cpu = cpu_now(&ru0, &cpu_t0, cpu);
                char l[300];
                if (cur >= 0) snprintf(l, sizeof l, "M shm %s cpu=%.1f\n", bufs[cur].name, cpu);
                else snprintf(l, sizeof l, "M none %d cpu=%.1f\n", nbufs, cpu);
                send_all(l);
            }
            if (cur >= 0 || nbufs) {
                if (++ticks >= SEND_EVERY) {   /* a line every 20 ms; level 0 while the buffer is still (paused, silent) */
                    char l[96];
                    double bb = blocks ? db(sqrt(bass_acc / blocks)) : -120, ff = blocks ? db(sqrt(full_acc / blocks)) : -120;
                    snprintf(l, sizeof l, "L %.3f %d %.1f %.1f\n", blocks ? d.lvl : 0, beat_acc, bb, ff);
                    send_all(l);
                    ticks = 0; blocks = 0; bass_acc = full_acc = 0; beat_acc = 0;
                }
                usleep(10000);
                continue;
            }
            /* nothing readable: the old capture */
        }

        if (!alsa_ok) { char l[240]; snprintf(l, sizeof l, "E %s\n", why); send_all(l); sleep(2); continue; }
        if (!pcm) {
            if (time(NULL) < retry_at) { usleep(100000); continue; }
            int e = p_open(&pcm, pcm_name, SND_PCM_STREAM_CAPTURE, SND_PCM_NONBLOCK);   /* never stuck in a read: clients that left are seen */
            if (e >= 0) e = p_set_params(pcm, SND_PCM_FORMAT_S16_LE, SND_PCM_ACCESS_RW_INTERLEAVED, CH, RATE, 1, 100000);
            if (e < 0) {
                char l[240]; snprintf(l, sizeof l, "E open %s: %s\n", pcm_name, p_strerror(e));
                send_all(l); fputs(l + 2, stderr);
                if (pcm) { p_close(pcm); pcm = NULL; }
                retry_at = time(NULL) + 2;
                continue;
            }
            dsp_init(&d);
            fprintf(stderr, "bass-tap: capturing\n");
        }
        if (time(NULL) != mode_at) { mode_at = time(NULL); cpu = cpu_now(&ru0, &cpu_t0, cpu); char l[300]; snprintf(l, sizeof l, "M pcm %s cpu=%.1f\n", pcm_name, cpu); send_all(l); }
        long n = p_readi(pcm, sbuf, BLOCK);
        if (n == -EAGAIN) { usleep(5000); continue; }
        if (n < 0) {
            int e = p_recover(pcm, (int)n, 1);
            if (e < 0) {
                char l[240]; snprintf(l, sizeof l, "E read: %s\n", p_strerror(e));
                send_all(l); fputs(l + 2, stderr);
                p_close(pcm); pcm = NULL; retry_at = time(NULL) + 2;
            }
            continue;
        }
        if (n == 0) continue;
        for (long i = 0; i < n; i++) mono[i] = (sbuf[2 * i] + (double)sbuf[2 * i + 1]) / 65536.0;
        double br, fr; int bt;
        dsp_block(&d, mono, (int)n, &br, &fr, &bt);
        bass_acc += br * br; full_acc += fr * fr; beat_acc |= bt;
        if (++blocks >= SEND_EVERY) {
            char l[96];
            snprintf(l, sizeof l, "L %.3f %d %.1f %.1f\n", d.lvl, beat_acc, db(sqrt(bass_acc / blocks)), db(sqrt(full_acc / blocks)));
            send_all(l);
            blocks = 0; bass_acc = full_acc = 0; beat_acc = 0;
        }
    }
}
