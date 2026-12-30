/* cutsave.so: LD_PRELOAD into fppd, fppinit or php to end the process part
 * way through a save, as a power cut would.  Each step it takes on
 * $CUTSAVE_FILE, or on a file beside it named after it (a temporary one that
 * is renamed over it), is counted: emptying it, half of a write, the whole
 * write, a rename.  After step $CUTSAVE_AT the process gets SIGKILL; 0 only
 * counts.  Nothing is counted while $CUTSAVE_ARM names a file that isn't
 * there.  Every step is a line in $CUTSAVE_LOG.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int steps;

static int ours(const char* path) {
    const char* want = getenv("CUTSAVE_FILE");
    const char* arm = getenv("CUTSAVE_ARM");
    if (!want || !path || (arm && access(arm, F_OK))) {
        return 0;
    }
    /* the directory has to match, and the name has to hold the file's */
    const char *wb = strrchr(want, '/'), *pb = strrchr(path, '/');
    if (!wb || !pb) {
        return 0;
    }
    return (pb - path) == (wb - want) && !strncmp(path, want, wb - want) && strstr(pb + 1, wb + 1);
}

static int ours_fd(int fd) {
    char link[64], path[4096];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t n = readlink(link, path, sizeof(path) - 1);
    if (n <= 0) {
        return 0;
    }
    path[n] = 0;
    return ours(path);
}

static void step(const char* what) {
    int n = __atomic_add_fetch(&steps, 1, __ATOMIC_SEQ_CST);
    const char* log = getenv("CUTSAVE_LOG");
    const char* at = getenv("CUTSAVE_AT");
    if (log) {
        char line[64];
        int len = snprintf(line, sizeof(line), "%s\n", what);
        int fd = syscall(SYS_openat, AT_FDCWD, log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
        if (fd >= 0) {
            syscall(SYS_write, fd, line, len);
            close(fd);
        }
    }
    if (at && atoi(at) == n) {
        kill(getpid(), SIGKILL);
        pause();
    }
}

#define REAL(ret, name, ...)                                     \
    static ret (*real)(__VA_ARGS__);                             \
    if (!real) {                                                 \
        real = (ret(*)(__VA_ARGS__))dlsym(RTLD_NEXT, #name);     \
    }

#define OPEN(name)                                               \
    int name(const char* path, int flags, ...) {                 \
        REAL(int, name, const char*, int, ...)                   \
        va_list ap;                                              \
        va_start(ap, flags);                                     \
        mode_t mode = (flags & (O_CREAT | O_TMPFILE)) ? va_arg(ap, mode_t) : 0; \
        va_end(ap);                                              \
        struct stat st;                                          \
        int cuts = (flags & O_TRUNC) && ours(path) && !stat(path, &st) && st.st_size; \
        int fd = real(path, flags, mode);                        \
        if (cuts && fd >= 0) {                                   \
            step("emptied");                                     \
        }                                                        \
        return fd;                                               \
    }
OPEN(open)
OPEN(open64)

#define TRUNCATE(name, type)                                     \
    int name(int fd, type length) {                              \
        REAL(int, name, int, type)                               \
        int r = real(fd, length);                                \
        if (!r && ours_fd(fd)) {                                 \
            step("emptied");                                     \
        }                                                        \
        return r;                                                \
    }
TRUNCATE(ftruncate, off_t)
TRUNCATE(ftruncate64, off64_t)

ssize_t write(int fd, const void* buf, size_t count) {
    REAL(ssize_t, write, int, const void*, size_t)
    if (count < 2 || !ours_fd(fd)) {
        return real(fd, buf, count);
    }
    ssize_t half = real(fd, buf, count / 2);
    if (half < 0) {
        return half;
    }
    step("half written");
    ssize_t rest = real(fd, (const char*)buf + half, count - half);
    step("written");
    return rest < 0 ? half : half + rest;
}

#define PWRITE(name, type)                                       \
    ssize_t name(int fd, const void* buf, size_t count, type at) { \
        REAL(ssize_t, name, int, const void*, size_t, type)      \
        if (count < 2 || !ours_fd(fd)) {                         \
            return real(fd, buf, count, at);                     \
        }                                                        \
        ssize_t half = real(fd, buf, count / 2, at);             \
        if (half < 0) {                                          \
            return half;                                         \
        }                                                        \
        step("half written");                                    \
        ssize_t rest = real(fd, (const char*)buf + half, count - half, at + half); \
        step("written");                                         \
        return rest < 0 ? half : half + rest;                    \
    }
PWRITE(pwrite, off_t)
PWRITE(pwrite64, off64_t)

int rename(const char* from, const char* to) {
    REAL(int, rename, const char*, const char*)
    int cuts = ours(to);
    int r = real(from, to);
    if (cuts && !r) {
        step("renamed");
    }
    return r;
}
