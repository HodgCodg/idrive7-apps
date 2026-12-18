/*
 * bass-tap - how loud the bass of the car's music is, for the Bass Ambient app (apps/bass_ambient/bass.js).
 *
 * Started as root by bass-tap.service. It makes /run/bass-tap/level.sock (anyone may connect: it only ever sends
 * levels), then gives up root for good: uid nobody (65534), group mgu_alsa (the SmartXbar's shared memory group).
 * It never opens audio as root: a SmartXbar lock made by root leaves CarPlay silent.
 *
 * While at least one client is connected it captures smartx:FingerPrintSink_CF_48_STEREO (the song recognition
 * sink; the app routes the playing source there), S16LE 48 kHz stereo, and every 20 ms sends each client
 *     L <level 0..1> <beat 0|1> <bass dBFS> <full dBFS>\n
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
#include <sys/prctl.h>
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

/* one 10 ms block of interleaved stereo in; bass and full-band RMS (0..1) out; the envelope moved on */
static void dsp_block(dsp *d, const short *s, int frames, double *bass_rms, double *full_rms, int *beat) {
    double sb = 0, sf = 0;
    for (int i = 0; i < frames; i++) {
        double m = (s[2 * i] + (double)s[2 * i + 1]) / 65536.0;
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

static void drop_root(void) {
    if (geteuid() != 0) return;
    struct group *g = getgrnam("mgu_alsa");
    if (!g) { fprintf(stderr, "bass-tap: no group mgu_alsa\n"); exit(1); }
    gid_t gid = g->gr_gid;
    if (setgroups(1, &gid) || setgid(gid) || setuid(NOBODY)) { perror("bass-tap: drop root"); exit(1); }
    if (setuid(0) == 0) { fprintf(stderr, "bass-tap: still root\n"); exit(1); }
}

int main(void) {
    struct rlimit r = {1, 1};
    setrlimit(RLIMIT_CORE, &r);               /* a core dump of ours must never reach the unit's crash handler */
    signal(SIGPIPE, SIG_IGN);
    const char *path = getenv("BASS_TAP_SOCK") ? getenv("BASS_TAP_SOCK") : "/run/bass-tap/level.sock";
    const char *pcm_name = getenv("BASS_TAP_PCM") ? getenv("BASS_TAP_PCM") : "smartx:FingerPrintSink_CF_48_STEREO";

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
    short buf[BLOCK * CH];
    time_t retry_at = 0;
    int blocks = 0;
    double bass_acc = 0, full_acc = 0; int beat_acc = 0;
    fprintf(stderr, "bass-tap: listening on %s, capture %s\n", path, pcm_name);

    for (;;) {
        /* new clients; with none, sleep in accept */
        struct pollfd pf = { .fd = ls, .events = POLLIN };
        if (poll(&pf, 1, pcm ? 0 : 1000) > 0) {
            int c = accept4(ls, NULL, NULL, SOCK_CLOEXEC);
            if (c >= 0) { if (nclients < MAXC) clients[nclients++] = c; else close(c); }
        }
        /* a client that hung up */
        for (int i = 0; i < nclients;) {
            char tmp[64];
            ssize_t n = recv(clients[i], tmp, sizeof tmp, MSG_DONTWAIT);
            if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) drop(i); else i++;
        }
        if (!nclients) {
            if (pcm) { p_close(pcm); pcm = NULL; fprintf(stderr, "bass-tap: no client, port closed\n"); }
            continue;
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
        long n = p_readi(pcm, buf, BLOCK);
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
        double br, fr; int bt;
        dsp_block(&d, buf, (int)n, &br, &fr, &bt);
        bass_acc += br * br; full_acc += fr * fr; beat_acc |= bt;
        if (++blocks >= SEND_EVERY) {
            char l[96];
            snprintf(l, sizeof l, "L %.3f %d %.1f %.1f\n", d.lvl, beat_acc, db(sqrt(bass_acc / blocks)), db(sqrt(full_acc / blocks)));
            send_all(l);
            blocks = 0; bass_acc = full_acc = 0; beat_acc = 0;
        }
    }
}
