/* cbplay: decode a raw H.264 (Annex B) file with the head unit's own libavcodec and write the frames, paced to real
 * time, into the renderer's video frame file (kit/renderd/PROTOCOL.md "Video": 64-byte MGVF header + 3 I420 slots).
 *   cbplay <in.h264> <frame file /dev/shm/mgu-video-NAME> <seconds> [fps]
 * Prints one JSON line of statistics at the end (frames, decode ms, CPU, sizes, luma mean/var of a mid frame).
 * --codecs: which decoders this libavcodec has. */
// LIBS: -I/opt/ff/include /opt/ff/lib/libavcodec.a /opt/ff/lib/libswresample.a /opt/ff/lib/libavutil.a -lm   (our own static FFmpeg: the unit's libavcodec has only AAC)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <libavcodec/avcodec.h>
#include <libavutil/avutil.h>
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

static volatile sig_atomic_t stop_flag;
static void on_sig(int s) { (void)s; stop_flag = 1; }
static double now_s(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }

#define NSLOT 3
static uint32_t *hdr; static uint8_t *base; static int W, H; static size_t fsz; static uint32_t seq;

static int map_file(const char *path, int w, int h) {
    fsz = 64 + (size_t)NSLOT * w * h * 3 / 2;
    int fd = open(path, O_RDWR | O_CREAT | O_NOFOLLOW, 0644);
    if (fd < 0) return -errno;
    if (ftruncate(fd, fsz) < 0) { int e = errno; close(fd); return -e; }
    void *m = mmap(NULL, fsz, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (m == MAP_FAILED) return -errno;
    base = m; hdr = m;
    memset(hdr, 0, 64);
    hdr[0] = 0x4656474d; hdr[1] = 1; hdr[2] = w; hdr[3] = h; hdr[4] = 0; hdr[5] = 0; hdr[6] = NSLOT; hdr[7] = 0; hdr[8] = 0;
    W = w; H = h; seq = 0;
    return 0;
}

static double lmean, lvar; static int sampled;
static void put_frame(AVFrame *f) {
    uint32_t slot = (hdr[5] + 1) % NSLOT;
    uint8_t *d = base + 64 + (size_t)slot * W * H * 3 / 2;
    for (int y = 0; y < H; y++) memcpy(d + (size_t)y * W, f->data[0] + (size_t)y * f->linesize[0], W);
    d += (size_t)W * H;
    for (int y = 0; y < H / 2; y++) memcpy(d + (size_t)y * W / 2, f->data[1] + (size_t)y * f->linesize[1], W / 2);
    d += (size_t)W * H / 4;
    for (int y = 0; y < H / 2; y++) memcpy(d + (size_t)y * W / 2, f->data[2] + (size_t)y * f->linesize[2], W / 2);
    __sync_synchronize();
    hdr[5] = slot;
    __sync_synchronize();
    hdr[4] = ++seq;
}

int main(int argc, char **argv) {
#if LIBAVCODEC_VERSION_INT < AV_VERSION_INT(58, 9, 100)
    avcodec_register_all();
#endif
    if (argc > 1 && !strcmp(argv[1], "--codecs")) {
        const char *names[] = { "h264", "hevc", "vp8", "vp9", "av1", "mpeg4", "aac", "opus", "mp3", "vorbis" };
        printf("{\"avcodec\":\"%s\",\"decoders\":{", av_version_info());
        for (unsigned i = 0; i < sizeof names / sizeof *names; i++) printf("%s\"%s\":%d", i ? "," : "", names[i], avcodec_find_decoder_by_name(names[i]) ? 1 : 0);
        printf("}}\n");
        return 0;
    }
    if (argc < 4) { fprintf(stderr, "usage: cbplay in.h264 /dev/shm/mgu-video-NAME seconds [fps]\n"); return 2; }
    double secs = atof(argv[3]), fps = argc > 4 ? atof(argv[4]) : 30;
    signal(SIGTERM, on_sig); signal(SIGINT, on_sig);
    FILE *in = fopen(argv[1], "rb");
    if (!in) { printf("{\"ok\":false,\"err\":\"open input: %s\"}\n", strerror(errno)); return 1; }
    const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_H264);
    if (!codec) { printf("{\"ok\":false,\"err\":\"no h264 decoder in this libavcodec\"}\n"); return 1; }
    AVCodecParserContext *parser = av_parser_init(codec->id);
    AVCodecContext *cx = avcodec_alloc_context3(codec);
    cx->thread_count = 3; cx->thread_type = FF_THREAD_SLICE | FF_THREAD_FRAME;
    if (!parser || avcodec_open2(cx, codec, NULL) < 0) { printf("{\"ok\":false,\"err\":\"decoder open failed\"}\n"); return 1; }
    AVPacket *pkt = av_packet_alloc(); AVFrame *fr = av_frame_alloc();
    static uint8_t buf[(1 << 16) + AV_INPUT_BUFFER_PADDING_SIZE];
    double t0 = now_s(), next = t0, dec = 0; long frames = 0, late = 0, loops = 0; int err = 0;
    char ebuf[160] = "";
    while (!stop_flag && now_s() - t0 < secs && !err) {
        size_t n = fread(buf, 1, 1 << 16, in);
        if (n == 0) { rewind(in); loops++; avcodec_flush_buffers(cx); continue; }   /* loop the clip */
        uint8_t *p = buf;
        while (n > 0 && !err && !stop_flag) {
            int used = av_parser_parse2(parser, cx, &pkt->data, &pkt->size, p, n, AV_NOPTS_VALUE, AV_NOPTS_VALUE, 0);
            if (used < 0) { err = 1; snprintf(ebuf, sizeof ebuf, "parse %d", used); break; }
            p += used; n -= used;
            if (!pkt->size) continue;
            double d0 = now_s();
            if (avcodec_send_packet(cx, pkt) < 0) continue;
            while (avcodec_receive_frame(cx, fr) == 0) {
                dec += now_s() - d0;
                if (fr->format != AV_PIX_FMT_YUV420P && fr->format != AV_PIX_FMT_YUVJ420P) { err = 1; snprintf(ebuf, sizeof ebuf, "pixel format %d, not yuv420p", fr->format); break; }
                if (!hdr) { int r = map_file(argv[2], fr->width & ~1, fr->height & ~1); if (r) { err = 1; snprintf(ebuf, sizeof ebuf, "frame file: %s", strerror(-r)); break; } }
                double t = now_s();
                if (t < next) usleep((useconds_t)((next - t) * 1e6)); else if (t - next > 0.1) late++;
                next += 1.0 / fps; if (now_s() - next > 0.5) next = now_s();
                put_frame(fr);
                frames++;
                if (!sampled && frames == 45) {   /* a mid frame's luma, to tell a real picture from a blank one */
                    double s = 0, s2 = 0; long k = 0;
                    for (int y = 0; y < H; y += 8) for (int x = 0; x < W; x += 8) { double v = fr->data[0][y * fr->linesize[0] + x]; s += v; s2 += v * v; k++; }
                    lmean = s / k; lvar = s2 / k - lmean * lmean; sampled = 1;
                }
                d0 = now_s();
                if (stop_flag || now_s() - t0 >= secs) break;
            }
        }
    }
    struct rusage ru; getrusage(RUSAGE_SELF, &ru);
    double wall = now_s() - t0, cpu = ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6;
    printf("{\"ok\":%s,\"err\":\"%s\",\"w\":%d,\"h\":%d,\"frames\":%ld,\"loops\":%ld,\"late\":%ld,\"wall\":%.2f,\"fps\":%.1f,\"decodeMsPerFrame\":%.2f,\"cpuCores\":%.2f,\"maxRssKB\":%ld,\"lumaMean\":%.1f,\"lumaVar\":%.1f,\"avcodec\":\"%s\"}\n",
           err ? "false" : "true", ebuf, W, H, frames, loops, late, wall, frames / wall, frames ? dec * 1000 / frames : 0, cpu / wall, ru.ru_maxrss, lmean, lvar, av_version_info());
    return err ? 1 : 0;
}
