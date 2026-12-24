/* Gives every interface a PTP hardware clock: ETHTOOL_GET_TS_INFO answers
 * phc_index 0, /dev/ptp0 opens (as /dev/null), and clock_gettime() on the
 * dynamic clock of that fd reads CLOCK_REALTIME plus FAKEPHC_OFFSET_S
 * seconds (default 100) -- a PHC nothing disciplines, on its own timeline.
 * FAKEPHC_PPM (default 0) makes that PHC run that many parts per million
 * fast against the system clock, from its first read: a crystal that is not
 * the sound card's.
 * FAKEPHC_CTL names a file that changes the PHC as it runs, by what it holds:
 * a number steps it that many seconds (a grandmaster change), "gone" makes
 * every read of it fail (a USB network adapter unplugged).  "noopen" there
 * from the start makes /dev/ptp0 fail to open.
 * Every other clock and file is untouched. Calls before the constructor
 * (ASan's own start-up among them) go straight to the kernel, without
 * dlsym. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/ethtool.h>
#include <linux/sockios.h>
#include <net/if.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

static int phc_fd = -1;
static long offset_s = 100;
static long skew_ppm = 0;
static struct timespec skew_t0;
static int skew_t0_set;
static int (*real_ioctl)(int, unsigned long, ...);
static int (*real_open)(const char*, int, ...);
static int (*real_open64)(const char*, int, ...);
static int (*real_clock_gettime)(clockid_t, struct timespec*);

__attribute__((constructor)) static void init(void) {
    const char* off = getenv("FAKEPHC_OFFSET_S");
    if (off) offset_s = atol(off);
    const char* ppm = getenv("FAKEPHC_PPM");
    if (ppm) skew_ppm = atol(ppm);
    real_ioctl = dlsym(RTLD_NEXT, "ioctl");
    real_open = dlsym(RTLD_NEXT, "open");
    real_open64 = dlsym(RTLD_NEXT, "open64");
    real_clock_gettime = dlsym(RTLD_NEXT, "clock_gettime");
}

int ioctl(int fd, unsigned long req, ...) {
    va_list ap;
    va_start(ap, req);
    void* arg = va_arg(ap, void*);
    va_end(ap);
    if (req == SIOCETHTOOL && arg) {
        struct ifreq* ifr = arg;
        struct ethtool_ts_info* tsi = (struct ethtool_ts_info*)ifr->ifr_data;
        if (tsi && tsi->cmd == ETHTOOL_GET_TS_INFO) {
            memset(tsi, 0, sizeof(*tsi));
            tsi->cmd = ETHTOOL_GET_TS_INFO;
            tsi->phc_index = 0;
            return 0;
        }
    }
    return real_ioctl ? real_ioctl(fd, req, arg) : syscall(SYS_ioctl, fd, req, arg);
}

/* What FAKEPHC_CTL holds now: the step in seconds, or -1 for "gone" and
 * "noopen" (*gone set).  Read again at most every 20 ms. */
static long ctl(int* gone) {
    static const char* path;
    static atomic_llong next;
    static atomic_long step;
    static atomic_int bad;
    if (!path && !(path = getenv("FAKEPHC_CTL"))) {
        *gone = 0;
        return 0;
    }
    struct timespec m;
    syscall(SYS_clock_gettime, CLOCK_MONOTONIC, &m);
    long long ms = m.tv_sec * 1000LL + m.tv_nsec / 1000000;
    if (ms >= next) {
        next = ms + 20;
        char buf[32] = { 0 };
        int fd = (int)syscall(SYS_openat, AT_FDCWD, path, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            if (read(fd, buf, sizeof(buf) - 1) > 0) {
                bad = buf[0] == 'g' || buf[0] == 'n';
                step = atol(buf);
            }
            close(fd);
        }
    }
    *gone = bad;
    return step;
}

static int open_common(int (*real)(const char*, int, ...), const char* path, int flags, mode_t mode) {
    if (path && strcmp(path, "/dev/ptp0") == 0) {
        const char* c = getenv("FAKEPHC_CTL");
        char how = 0;
        int cfd = c ? (int)syscall(SYS_openat, AT_FDCWD, c, O_RDONLY | O_CLOEXEC) : -1;
        if (cfd >= 0) {
            if (read(cfd, &how, 1) < 1) how = 0;
            close(cfd);
        }
        if (how == 'n') {
            errno = EACCES;
            return -1;
        }
        int fd = (int)syscall(SYS_openat, AT_FDCWD, "/dev/null", O_RDONLY | O_CLOEXEC);
        phc_fd = fd;
        return fd;
    }
    return real ? real(path, flags, mode) : (int)syscall(SYS_openat, AT_FDCWD, path, flags, mode);
}

int open(const char* path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = va_arg(ap, int);
        va_end(ap);
    }
    return open_common(real_open, path, flags, mode);
}

int open64(const char* path, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap;
        va_start(ap, flags);
        mode = va_arg(ap, int);
        va_end(ap);
    }
    return open_common(real_open64, path, flags, mode);
}

int clock_gettime(clockid_t id, struct timespec* ts) {
    if (phc_fd >= 0 && id == (clockid_t)((((unsigned int)~phc_fd) << 3) | 3)) {
        int gone;
        long step = ctl(&gone);
        if (gone) {
            errno = ENODEV;
            return -1;
        }
        int r = (int)syscall(SYS_clock_gettime, CLOCK_REALTIME, ts);
        if (skew_ppm) {
            if (!__atomic_load_n(&skew_t0_set, __ATOMIC_ACQUIRE)) {
                static struct timespec first;
                first = *ts;
                skew_t0 = first;
                __atomic_store_n(&skew_t0_set, 1, __ATOMIC_RELEASE);
            }
            long long dt_ns = (long long)(ts->tv_sec - skew_t0.tv_sec) * 1000000000LL + (ts->tv_nsec - skew_t0.tv_nsec);
            long long add = dt_ns / 1000000 * skew_ppm + (dt_ns % 1000000) * skew_ppm / 1000000;
            long long ns = ts->tv_nsec + add;
            ts->tv_sec += ns / 1000000000LL;
            ts->tv_nsec = ns % 1000000000LL;
            if (ts->tv_nsec < 0) { ts->tv_nsec += 1000000000LL; ts->tv_sec--; }
        }
        ts->tv_sec += offset_s + step;
        return r;
    }
    return real_clock_gettime ? real_clock_gettime(id, ts) : (int)syscall(SYS_clock_gettime, id, ts);
}
