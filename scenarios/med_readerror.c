/* med_readerror.so: LD_PRELOAD into fppd, a media file on a drive that goes
 * bad part way: every read of a file whose path ends in $READERROR_NAME from
 * $READERROR_AT bytes in fails with EIO.  Only on GStreamer's streaming
 * threads (their names have a ':' in them, e.g. "typefind:sink"); fppd's own
 * look at the file for its tags and length reads it as it is.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/types.h>
#include <unistd.h>

ssize_t read(int fd, void* buf, size_t count) {
    static ssize_t (*real)(int, void*, size_t);
    static const char* name;
    if (!real) {
        real = (ssize_t (*)(int, void*, size_t))dlsym(RTLD_NEXT, "read");
        name = getenv("READERROR_NAME");
    }
    char thread[17] = "";
    if (name && prctl(PR_GET_NAME, thread) == 0 && strchr(thread, ':')) {
        char link[40], path[512];
        snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
        ssize_t n = readlink(link, path, sizeof(path) - 1);
        size_t want = strlen(name);
        if (n >= (ssize_t)want && memcmp(path + n - want, name, want) == 0
            && lseek(fd, 0, SEEK_CUR) >= atoll(getenv("READERROR_AT"))) {
            errno = EIO;
            return -1;
        }
    }
    return real(fd, buf, count);
}
