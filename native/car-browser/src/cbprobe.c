/* cbprobe: what can a native program do on the head unit? Prints one JSON object. Read-only: it never opens a sound
 * PCM (a SmartX lock made by the wrong user can silence the car's own audio), only dlopen()s libraries. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <gnu/libc-version.h>
#include <grp.h>
#include <stdio.h>
#include <string.h>
#include <sys/utsname.h>
#include <unistd.h>

static void open_test(const char *path, int flags, const char *label, int *first) {
    int fd = open(path, flags | O_NONBLOCK);
    printf("%s\"%s\":\"%s\"", *first ? "" : ",", label, fd >= 0 ? "ok" : strerror(errno));
    if (fd >= 0) close(fd);
    *first = 0;
}

int main(void) {
    struct utsname u; uname(&u);
    printf("{\"tool\":\"cbprobe\",\"glibc\":\"%s\",\"kernel\":\"%s\",\"machine\":\"%s\",", gnu_get_libc_version(), u.release, u.machine);
    printf("\"uid\":%d,\"gid\":%d,\"groups\":[", (int)getuid(), (int)getgid());
    gid_t g[64]; int n = getgroups(64, g);
    for (int i = 0; i < n; i++) printf("%s%d", i ? "," : "", (int)g[i]);
    printf("],\"cpu\":{");
    __builtin_cpu_init();
    printf("\"sse4_2\":%d,\"avx\":%d,\"avx2\":%d,\"aes\":%d}", __builtin_cpu_supports("sse4.2") ? 1 : 0, __builtin_cpu_supports("avx") ? 1 : 0,
           __builtin_cpu_supports("avx2") ? 1 : 0, __builtin_cpu_supports("aes") ? 1 : 0);
    printf(",\"libs\":{");
    const char *libs[] = { "libasound.so.2", "libavcodec.so.57", "libavutil.so.55", "libva.so.2", "libva-drm.so.2", "libva.so.1", "libva-drm.so.1", "libdrm.so.2",
                           "libdrm_intel.so.1", "libEGL.so.1", "libGLESv2.so.2", "libgbm.so.1", "libopus.so.0", "libstdc++.so.6", "libpulse.so.0", "libz.so.1",
                           "libssl.so.1.0.0", "libcrypto.so.1.0.0", "libssl.so.1.1", "libcrypto.so.1.1", "libvpx.so.5", "libX11.so.6", "libwayland-client.so.0" };
    for (unsigned i = 0; i < sizeof libs / sizeof *libs; i++) {
        void *h = dlopen(libs[i], RTLD_NOW | RTLD_LOCAL);
        printf("%s\"%s\":", i ? "," : "", libs[i]);
        if (!h) { const char *e = dlerror(); printf("\"FAIL: "); for (; e && *e; e++) { if (*e == '"' || *e == '\\') putchar('\\'); if (*e != '\n') putchar(*e); } printf("\""); continue; }
        const char *ver = "ok";
        if (i == 0) { const char *(*f)(void) = dlsym(h, "snd_asoundlib_version"); if (f) ver = f(); }
        if (i == 1) { unsigned (*f)(void) = dlsym(h, "avcodec_version"); static char b[32]; if (f) { unsigned v = f(); snprintf(b, sizeof b, "%u.%u.%u", v >> 16, (v >> 8) & 255, v & 255); ver = b; } }
        printf("\"%s\"", ver);
        dlclose(h);
    }
    printf("},\"open\":{");
    int first = 1;
    open_test("/dev/snd/pcmC0D0p", O_WRONLY, "pcmC0D0p_w", &first);
    open_test("/dev/snd/controlC0", O_RDONLY, "controlC0_r", &first);
    open_test("/dev/dri/card0", O_RDWR, "dri_card0_rw", &first);
    open_test("/dev/dri/renderD128", O_RDWR, "dri_renderD128_rw", &first);
    open_test("/dev/shm", O_RDONLY, "shm_r", &first);
    printf("}}\n");
    return 0;
}
