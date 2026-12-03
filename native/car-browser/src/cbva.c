// cbva: can this process use the GPU's hardware video decoder? Opens the render node, loads the unit's own libva
// (dlopen: libva.so.1/.2 and libva-drm), initialises it on the Intel driver and lists the profiles it decodes (VLD).
//   cbva [/dev/dri/renderD128]
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

typedef void *VADisplay;
typedef int VAStatus;
static const struct { int id; const char *name; } P[] = {
    {0, "MPEG2Simple"}, {1, "MPEG2Main"}, {5, "H264Baseline(old)"}, {6, "H264Main"}, {7, "H264High"}, {8, "VC1Simple"},
    {9, "VC1Main"}, {10, "VC1Advanced"}, {12, "JPEGBaseline"}, {13, "H264ConstrainedBaseline"}, {14, "VP8"},
    {17, "HEVCMain"}, {18, "HEVCMain10"}, {19, "VP9Profile0"}, {20, "VP9Profile1"}, {21, "VP9Profile2"},
    {22, "VP9Profile3"}, {32, "AV1Profile0"}};

static void *lib(const char *const *names) {
    for (int i = 0; names[i]; i++) {
        void *h = dlopen(names[i], RTLD_NOW | RTLD_GLOBAL);
        if (h) { printf("loaded %s\n", names[i]); return h; }
        printf("no %s: %s\n", names[i], dlerror());
    }
    return NULL;
}

int main(int argc, char **argv) {
    const char *node = argc > 1 ? argv[1] : "/dev/dri/renderD128";
    int fd = open(node, O_RDWR | O_CLOEXEC);
    if (fd < 0) { printf("cbva: open %s: %s\n", node, strerror(errno)); return 1; }
    printf("cbva: opened %s\n", node);
    const char *va_n[] = {"libva.so.2", "libva.so.1", NULL}, *drm_n[] = {"libva-drm.so.2", "libva-drm.so.1", NULL};
    void *va = lib(va_n), *drm = lib(drm_n);
    if (!va || !drm) return 2;
    VADisplay (*getdpy)(int) = (VADisplay (*)(int))dlsym(drm, "vaGetDisplayDRM");
    VAStatus (*init)(VADisplay, int *, int *) = (VAStatus (*)(VADisplay, int *, int *))dlsym(va, "vaInitialize");
    const char *(*vendor)(VADisplay) = (const char *(*)(VADisplay))dlsym(va, "vaQueryVendorString");
    int (*maxp)(VADisplay) = (int (*)(VADisplay))dlsym(va, "vaMaxNumProfiles");
    int (*maxe)(VADisplay) = (int (*)(VADisplay))dlsym(va, "vaMaxNumEntrypoints");
    VAStatus (*qp)(VADisplay, int *, int *) = (VAStatus (*)(VADisplay, int *, int *))dlsym(va, "vaQueryConfigProfiles");
    VAStatus (*qe)(VADisplay, int, int *, int *) = (VAStatus (*)(VADisplay, int, int *, int *))dlsym(va, "vaQueryConfigEntrypoints");
    VAStatus (*term)(VADisplay) = (VAStatus (*)(VADisplay))dlsym(va, "vaTerminate");
    if (!getdpy || !init || !maxp || !qp || !qe) { printf("cbva: libva symbols missing\n"); return 3; }
    VADisplay d = getdpy(fd);
    if (!d) { printf("cbva: vaGetDisplayDRM failed\n"); return 4; }
    int maj = 0, min = 0;
    VAStatus s = init(d, &maj, &min);
    if (s) { printf("cbva: vaInitialize failed, status %d\n", s); return 5; }
    printf("cbva: VA-API %d.%d, driver: %s\n", maj, min, vendor ? vendor(d) : "?");
    int np = maxp(d), ne = maxe(d), prof[64], ent[32], n = 0;
    if (np > 64) np = 64;
    if (ne > 32) ne = 32;
    qp(d, prof, &n);
    for (int i = 0; i < n; i++) {
        int m = 0, vld = 0;
        if (qe(d, prof[i], ent, &m) == 0)
            for (int k = 0; k < m; k++) vld |= ent[k] == 1;
        const char *name = "?";
        for (unsigned k = 0; k < sizeof P / sizeof *P; k++) if (P[k].id == prof[i]) name = P[k].name;
        printf("profile %d %s: %s\n", prof[i], name, vld ? "DECODE" : "(no decode)");
    }
    if (term) term(d);
    return 0;
}
