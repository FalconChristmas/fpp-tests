/* fakeasound.so: LD_PRELOAD into php-fpm to give the web container sound
 * cards.  It has no /proc/asound (Docker's kernel has no ALSA), and procfs
 * takes no directories, so the PHP that looks a card up there never finds
 * one.  This sends every path under /proc/asound to a plain directory the
 * test fills in instead (FAKE_ASOUND, default /tmp/fpp-tests-fakeasound): the
 * cards list, cardN/id and the <id> -> cardN links.  glob() results are
 * handed back under /proc/asound, as the PHP expects to see them.
 *
 * Also /sys/class/drm, for the display connectors, which Docker's sysfs has
 * none of and takes no files: sent to /tmp/fpp-tests-fakedrm, but only while
 * that directory exists, so the real one is seen otherwise.  In the same way
 * /sys/bus/usb goes to /tmp/fpp-tests-fakeusb and /sys/class/thermal to
 * /tmp/fpp-tests-fakethermal.  Of /sys/class/net only the look for wireless
 * adapters (a glob for their phy80211 links) goes to /tmp/fpp-tests-fakewifi,
 * and <if>/device (is it hardware?) for the interfaces that has: everything
 * else there is the player's own interfaces.
 *
 * The calls are the ones php-fpm8.4 imports for file access: open, fopen,
 * stat, lstat, access, readlink, opendir, scandir and glob.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <glob.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define PROC "/proc/asound"

static const char* root(void) {
    const char* r = getenv("FAKE_ASOUND");
    return r && *r ? r : "/tmp/fpp-tests-fakeasound";
}

#define DRM "/sys/class/drm"
#define FAKE_DRM "/tmp/fpp-tests-fakedrm"
#define USB "/sys/bus/usb"
#define FAKE_USB "/tmp/fpp-tests-fakeusb"
#define THERMAL "/sys/class/thermal"
#define FAKE_THERMAL "/tmp/fpp-tests-fakethermal"
#define NET "/sys/class/net"
#define WIFI_GLOB NET "/*/phy80211"
#define FAKE_WIFI "/tmp/fpp-tests-fakewifi"

static int under(const char* path, const char* dir) {
    size_t n = strlen(dir);
    return path && strncmp(path, dir, n) == 0 && (path[n] == '\0' || path[n] == '/');
}

static int (*real_access_fn)(const char*, int);

static int real_exists(const char* dir) {
    if (!real_access_fn)
        real_access_fn = (int (*)(const char*, int))dlsym(RTLD_NEXT, "access");
    return real_access_fn(dir, F_OK) == 0;
}

/* <if>/device of an interface FAKE_WIFI has. */
static int fake_device(const char* path) {
    char buf[4096];
    size_t n = path ? strlen(path) : 0;
    if (!under(path, NET) || n < 7 || strcmp(path + n - 7, "/device") != 0)
        return 0;
    snprintf(buf, sizeof(buf), "%s%s", FAKE_WIFI, path + strlen(NET));
    return real_exists(buf);
}

/* The tree `path` is under and where it is sent, or 0 if nowhere. */
static int sent(const char* path, const char** from, const char** to) {
    if (under(path, PROC)) {
        *from = PROC;
        *to = root();
        return 1;
    }
    if (under(path, DRM) && real_exists(FAKE_DRM)) {
        *from = DRM;
        *to = FAKE_DRM;
        return 1;
    }
    if (under(path, USB) && real_exists(FAKE_USB)) {
        *from = USB;
        *to = FAKE_USB;
        return 1;
    }
    if (under(path, THERMAL) && real_exists(FAKE_THERMAL)) {
        *from = THERMAL;
        *to = FAKE_THERMAL;
        return 1;
    }
    if (path && ((strcmp(path, WIFI_GLOB) == 0 && real_exists(FAKE_WIFI)) || fake_device(path))) {
        *from = NET;
        *to = FAKE_WIFI;
        return 1;
    }
    return 0;
}

/* `path` rewritten into `buf` if it is under a tree that is sent elsewhere;
 * otherwise `path` itself. */
static const char* fake(const char* path, char* buf, size_t len) {
    const char *from, *to;
    if (!sent(path, &from, &to))
        return path;
    snprintf(buf, len, "%s%s", to, path + strlen(from));
    return buf;
}

#define REAL(name) static __typeof__(name)* real_##name; \
    if (!real_##name) real_##name = (__typeof__(name)*)dlsym(RTLD_NEXT, #name)

int open(const char* path, int flags, ...) {
    REAL(open);
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = va_arg(ap, mode_t);
        va_end(ap);
    }
    char buf[4096];
    return real_open(fake(path, buf, sizeof(buf)), flags, mode);
}

FILE* fopen(const char* path, const char* mode) {
    REAL(fopen);
    char buf[4096];
    return real_fopen(fake(path, buf, sizeof(buf)), mode);
}

int stat(const char* path, struct stat* st) {
    REAL(stat);
    char buf[4096];
    return real_stat(fake(path, buf, sizeof(buf)), st);
}

int lstat(const char* path, struct stat* st) {
    REAL(lstat);
    char buf[4096];
    return real_lstat(fake(path, buf, sizeof(buf)), st);
}

int access(const char* path, int mode) {
    REAL(access);
    char buf[4096];
    return real_access(fake(path, buf, sizeof(buf)), mode);
}

ssize_t readlink(const char* path, char* out, size_t len) {
    REAL(readlink);
    char buf[4096];
    return real_readlink(fake(path, buf, sizeof(buf)), out, len);
}

DIR* opendir(const char* path) {
    REAL(opendir);
    char buf[4096];
    return real_opendir(fake(path, buf, sizeof(buf)));
}

int scandir(const char* path, struct dirent*** list, int (*sel)(const struct dirent*),
            int (*cmp)(const struct dirent**, const struct dirent**)) {
    REAL(scandir);
    char buf[4096];
    return real_scandir(fake(path, buf, sizeof(buf)), list, sel, cmp);
}

int glob(const char* pattern, int flags, int (*err)(const char*, int), glob_t* g) {
    REAL(glob);
    char buf[4096];
    const char *from, *to;
    if (!sent(pattern, &from, &to))
        return real_glob(pattern, flags, err, g);
    int rc = real_glob(fake(pattern, buf, sizeof(buf)), flags, err, g);
    if (rc != 0)
        return rc;
    size_t n = strlen(to);
    for (size_t i = g->gl_offs; i < g->gl_offs + g->gl_pathc; i++) {
        char* s = g->gl_pathv[i];
        if (!s || strncmp(s, to, n) != 0)
            continue;
        char* back = malloc(strlen(from) + strlen(s + n) + 1);
        if (!back)
            continue;
        strcpy(back, from);
        strcat(back, s + n);
        free(s);
        g->gl_pathv[i] = back;
    }
    return rc;
}
