/* cbtube: play a video file on the head unit (decoded here, with our own static FFmpeg; the unit's libavcodec has only AAC).
 *
 *   cbtube wav  <in.m4a|webm> <out.wav>          decode the audio track to 48 kHz stereo 16-bit WAV (for BMW's player)
 *   cbtube play <in.mp4|webm> <frame file> [fps-cap]
 *        reads the file while it is still arriving (until <in>.done exists), decodes the video track, writes frames into
 *        the renderer's frame file (kit/renderd/PROTOCOL.md "Video"). Shows the first frame, prints "ready", then waits
 *        for a line "go <offset-ms>" on stdin: frame pts p is shown at go-time + p - offset. "stop" ends it.
 * One JSON line of statistics on stdout at the end. */
// LIBS: -I/opt/ff/include /opt/ff/lib/libavformat.a /opt/ff/lib/libavcodec.a /opt/ff/lib/libswresample.a /opt/ff/lib/libavutil.a -lm   (our own static FFmpeg)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static double now_s(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
static volatile sig_atomic_t stop_flag;
static void on_sig(int s) { (void)s; stop_flag = 1; }

/* ---- a file that may still be growing: reads wait for more bytes until <path>.done exists ---- */
typedef struct { int fd; char done[600]; long waits; int pipe; } growing;   /* pipe: "fd:N", a stream (no file, no seeking) */
static int g_read(void *op, uint8_t *buf, int n) {
    growing *g = op;
    for (;;) {
        ssize_t r = read(g->fd, buf, n);
        if (r > 0) return (int)r;
        if (g->pipe) { if (r < 0 && errno == EINTR) continue; return r == 0 ? AVERROR_EOF : AVERROR(errno); }
        if (r < 0 && errno != EINTR) return AVERROR(errno);
        if (access(g->done, F_OK) == 0) { r = read(g->fd, buf, n); return r > 0 ? (int)r : AVERROR_EOF; }
        if (stop_flag) return AVERROR_EXIT;
        g->waits++;
        usleep(30000);
    }
}
static int64_t g_seek(void *op, int64_t off, int whence) {
    growing *g = op;
    if (g->pipe) return -1;
    if (whence == AVSEEK_SIZE) {
        if (access(g->done, F_OK) != 0) return -1;   /* size unknown while it grows */
        struct stat st; return fstat(g->fd, &st) ? -1 : st.st_size;
    }
    whence &= ~AVSEEK_FORCE;
    if (whence == SEEK_SET) {   /* forward past what has arrived: wait for it */
        struct stat st;
        while (!stop_flag && fstat(g->fd, &st) == 0 && off > st.st_size && access(g->done, F_OK) != 0) usleep(30000);
    }
    return lseek(g->fd, off, whence);
}
static AVFormatContext *open_input(const char *path, growing *g) {
    if (!strncmp(path, "fd:", 3)) { g->fd = atoi(path + 3); g->pipe = 1; }
    else g->fd = open(path, O_RDONLY);
    if (g->fd < 0) return NULL;
    snprintf(g->done, sizeof g->done, "%s.done", path);
    uint8_t *iob = av_malloc(1 << 16);
    AVIOContext *io = avio_alloc_context(iob, 1 << 16, 0, g, g_read, NULL, g->pipe ? NULL : g_seek);
    if (g->pipe) io->seekable = 0;
    AVFormatContext *fc = avformat_alloc_context();
    fc->pb = io;
    if (avformat_open_input(&fc, NULL, NULL, NULL) < 0) return NULL;
    if (avformat_find_stream_info(fc, NULL) < 0) return NULL;
    return fc;
}

/* ---- wav ---- */
static void wav_header(FILE *f, uint32_t data) {
    uint32_t rate = 48000; uint16_t ch = 2, bits = 16, fmt = 1, align = 4; uint32_t brate = rate * 4, sz = 36 + data, sixteen = 16;
    fseek(f, 0, SEEK_SET);
    fwrite("RIFF", 1, 4, f); fwrite(&sz, 4, 1, f); fwrite("WAVEfmt ", 1, 8, f); fwrite(&sixteen, 4, 1, f);
    fwrite(&fmt, 2, 1, f); fwrite(&ch, 2, 1, f); fwrite(&rate, 4, 1, f); fwrite(&brate, 4, 1, f); fwrite(&align, 2, 1, f); fwrite(&bits, 2, 1, f);
    fwrite("data", 1, 4, f); fwrite(&data, 4, 1, f);
}
static int do_wav(const char *in, const char *out) {
    growing g = { 0 };
    double t0 = now_s();
    AVFormatContext *fc = open_input(in, &g);
    if (!fc) { printf("{\"ok\":false,\"err\":\"cannot open %s\"}\n", in); return 1; }
    int si = av_find_best_stream(fc, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
    if (si < 0) { printf("{\"ok\":false,\"err\":\"no audio stream\"}\n"); return 1; }
    const AVCodec *c = avcodec_find_decoder(fc->streams[si]->codecpar->codec_id);
    if (!c) { printf("{\"ok\":false,\"err\":\"no decoder for audio codec %d\"}\n", fc->streams[si]->codecpar->codec_id); return 1; }
    AVCodecContext *cx = avcodec_alloc_context3(c);
    avcodec_parameters_to_context(cx, fc->streams[si]->codecpar);
    if (avcodec_open2(cx, c, NULL) < 0) { printf("{\"ok\":false,\"err\":\"audio decoder open\"}\n"); return 1; }
    FILE *f = fopen(out, "wb");
    if (!f) { printf("{\"ok\":false,\"err\":\"write %s: %s\"}\n", out, strerror(errno)); return 1; }
    wav_header(f, 0);
    SwrContext *sw = NULL; AVChannelLayout stereo = AV_CHANNEL_LAYOUT_STEREO;
    AVPacket *pkt = av_packet_alloc(); AVFrame *fr = av_frame_alloc();
    uint8_t *ob = NULL; int obn = 0; uint64_t bytes = 0;
    int inrate = 0;
    for (;;) {
        int r = av_read_frame(fc, pkt);
        if (r < 0) avcodec_send_packet(cx, NULL);
        else if (pkt->stream_index != si) { av_packet_unref(pkt); continue; }
        else { avcodec_send_packet(cx, pkt); av_packet_unref(pkt); }
        while (avcodec_receive_frame(cx, fr) == 0) {
            if (!sw) {
                inrate = fr->sample_rate;
                swr_alloc_set_opts2(&sw, &stereo, AV_SAMPLE_FMT_S16, 48000, &fr->ch_layout, fr->format, fr->sample_rate, 0, NULL);
                if (!sw || swr_init(sw) < 0) { printf("{\"ok\":false,\"err\":\"resampler\"}\n"); return 1; }
            }
            int max = (int)av_rescale_rnd(swr_get_delay(sw, fr->sample_rate) + fr->nb_samples, 48000, fr->sample_rate, AV_ROUND_UP);
            if (max > obn) { av_free(ob); ob = av_malloc(max * 4); obn = max; }
            int n = swr_convert(sw, &ob, max, (const uint8_t **)fr->extended_data, fr->nb_samples);
            if (n > 0) { fwrite(ob, 4, n, f); bytes += (uint64_t)n * 4; }
        }
        if (r < 0) break;
    }
    if (bytes > 0xFFFFFFF0u) bytes = 0xFFFFFFF0u;
    wav_header(f, (uint32_t)bytes);
    fclose(f);
    printf("{\"ok\":true,\"inRate\":%d,\"seconds\":%.2f,\"bytes\":%llu,\"ms\":%.0f}\n", inrate, bytes / 4.0 / 48000, (unsigned long long)bytes, (now_s() - t0) * 1000);
    return 0;
}

/* ---- frame file (MGVF, 3 slots of I420) ---- */
#define NSLOT 3
static uint32_t *hdr; static uint8_t *base; static int W, H;
static int map_file(const char *path, int w, int h) {
    size_t fsz = 64 + (size_t)NSLOT * w * h * 3 / 2;
    int fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW, 0644);
    if (fd < 0) return -errno;
    if (ftruncate(fd, fsz) < 0) { int e = errno; close(fd); return -e; }
    void *m = mmap(NULL, fsz, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (m == MAP_FAILED) return -errno;
    base = m; hdr = m; memset(hdr, 0, 64);
    hdr[0] = 0x4656474d; hdr[1] = 1; hdr[2] = w; hdr[3] = h; hdr[6] = NSLOT; hdr[7] = 1; /* BT.709 */
    W = w; H = h;
    return 0;
}
static void put_frame(AVFrame *f) {
    uint32_t slot = (hdr[5] + 1) % NSLOT;
    uint8_t *d = base + 64 + (size_t)slot * W * H * 3 / 2;
    for (int y = 0; y < H; y++) memcpy(d + (size_t)y * W, f->data[0] + (size_t)y * f->linesize[0], W);
    d += (size_t)W * H;
    for (int y = 0; y < H / 2; y++) memcpy(d + (size_t)y * W / 2, f->data[1] + (size_t)y * f->linesize[1], W / 2);
    d += (size_t)W * H / 4;
    for (int y = 0; y < H / 2; y++) memcpy(d + (size_t)y * W / 2, f->data[2] + (size_t)y * f->linesize[2], W / 2);
    __sync_synchronize(); hdr[5] = slot; __sync_synchronize(); hdr[4] = hdr[4] + 1;
}

/* stdin: "go <offset-ms>" / "stop" */
static double go_at = -1;
static void poll_stdin(int block_ms) {
    struct pollfd p = { 0, POLLIN, 0 };
    if (poll(&p, 1, block_ms) <= 0) return;
    char line[128]; ssize_t n = read(0, line, sizeof line - 1);
    if (n <= 0) { stop_flag = 1; return; }   /* the app went away */
    line[n] = 0;
    if (!strncmp(line, "stop", 4)) stop_flag = 1;
    else if (!strncmp(line, "go", 2)) go_at = now_s() - atof(line + 2) / 1000.0;
}

static int do_play(const char *in, const char *ff, double fpscap) {
    growing g = { 0 };
    double t0 = now_s();
    AVFormatContext *fc = open_input(in, &g);
    if (!fc) { printf("{\"ok\":false,\"err\":\"cannot open %s\"}\n", in); return 1; }
    int si = av_find_best_stream(fc, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    if (si < 0) { printf("{\"ok\":false,\"err\":\"no video stream\"}\n"); return 1; }
    AVStream *st = fc->streams[si];
    const AVCodec *c = avcodec_find_decoder(st->codecpar->codec_id);
    if (!c) { printf("{\"ok\":false,\"err\":\"no decoder for video codec %d\"}\n", st->codecpar->codec_id); return 1; }
    AVCodecContext *cx = avcodec_alloc_context3(c);
    avcodec_parameters_to_context(cx, st->codecpar);
    cx->thread_count = 3; cx->thread_type = FF_THREAD_FRAME | FF_THREAD_SLICE;
    if (avcodec_open2(cx, c, NULL) < 0) { printf("{\"ok\":false,\"err\":\"video decoder open\"}\n"); return 1; }
    AVPacket *pkt = av_packet_alloc(); AVFrame *fr = av_frame_alloc();
    long shown = 0, dropped = 0, decoded = 0; double maxlate = 0, startpts = -1, lastshow = -1, openms = (now_s() - t0) * 1000;
    char err[160] = ""; int eof = 0;
    while (!stop_flag && !eof) {
        int r = av_read_frame(fc, pkt);
        if (r < 0) { avcodec_send_packet(cx, NULL); eof = 1; }
        else if (pkt->stream_index != si) { av_packet_unref(pkt); continue; }
        else { avcodec_send_packet(cx, pkt); av_packet_unref(pkt); }
        while (!stop_flag && avcodec_receive_frame(cx, fr) == 0) {
            decoded++;
            if (fr->format != AV_PIX_FMT_YUV420P && fr->format != AV_PIX_FMT_YUVJ420P) { snprintf(err, sizeof err, "pixel format %d", fr->format); stop_flag = 1; break; }
            if (!hdr) {
                int e = map_file(ff, fr->width & ~1, fr->height & ~1);
                if (e) { snprintf(err, sizeof err, "frame file: %s", strerror(-e)); stop_flag = 1; break; }
                put_frame(fr);   /* the first picture, still */
                printf("ready %d %d\n", W, H); fflush(stdout);
                while (go_at < 0 && !stop_flag) poll_stdin(200);
            }
            double pts = (fr->best_effort_timestamp == AV_NOPTS_VALUE ? 0 : fr->best_effort_timestamp) * av_q2d(st->time_base);
            if (startpts < 0) startpts = pts;
            double due = go_at + (pts - startpts), t = now_s();
            poll_stdin(0);
            if (t < due) { double w = due - t; while (w > 0 && !stop_flag) { poll_stdin(w > 0.05 ? 50 : (int)(w * 1000)); w = due - now_s(); } }
            else if (t - due > 0.08) { dropped++; if (t - due > maxlate) maxlate = t - due; continue; }   /* behind: skip showing, keep decoding */
            if (fpscap > 0 && lastshow > 0 && now_s() - lastshow < 1.0 / fpscap) continue;
            put_frame(fr); shown++; lastshow = now_s();
        }
    }
    struct rusage ru; getrusage(RUSAGE_SELF, &ru);
    double wall = now_s() - (go_at > 0 ? go_at : t0), cpu = ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6;
    printf("{\"ok\":%s,\"err\":\"%s\",\"codec\":\"%s\",\"w\":%d,\"h\":%d,\"decoded\":%ld,\"shown\":%ld,\"dropped\":%ld,\"maxLateMs\":%.0f,\"openMs\":%.0f,\"playedS\":%.1f,\"cpuCores\":%.2f,\"maxRssKB\":%ld,\"waits\":%ld,\"eof\":%d}\n",
           err[0] ? "false" : "true", err, c->name, W, H, decoded, shown, dropped, maxlate * 1000, openms, wall, wall > 0 ? cpu / wall : 0, ru.ru_maxrss, g.waits, eof);
    return err[0] ? 1 : 0;
}

int main(int argc, char **argv) {
    signal(SIGTERM, on_sig); signal(SIGINT, on_sig); signal(SIGPIPE, SIG_IGN);
    av_log_set_level(AV_LOG_ERROR);
    if (argc >= 4 && !strcmp(argv[1], "wav")) return do_wav(argv[2], argv[3]);
    if (argc >= 4 && !strcmp(argv[1], "play")) return do_play(argv[2], argv[3], argc > 4 ? atof(argv[4]) : 0);
    fprintf(stderr, "usage: cbtube wav in out.wav | cbtube play in frame-file [fps-cap]\n");
    return 2;
}
