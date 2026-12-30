/* eepromwp.so: LD_PRELOAD to make a cape EEPROM write-protected, or its disk
 * full: every write to the file $EEPROMWP_FILE fails with errno
 * $EEPROMWP_ERRNO, after the first $EEPROMWP_AFTER bytes.  It still opens
 * for writing, as a real EEPROM behind a write-protect jumper does.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

ssize_t write(int fd, const void* buf, size_t count) {
    static ssize_t (*real)(int, const void*, size_t);
    static size_t done;
    if (!real) {
        real = (ssize_t(*)(int, const void*, size_t))dlsym(RTLD_NEXT, "write");
    }
    const char* want = getenv("EEPROMWP_FILE");
    char link[64], path[4096];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t n = want ? readlink(link, path, sizeof(path) - 1) : -1;
    if (n > 0) {
        path[n] = 0;
        if (!strcmp(path, want)) {
            const char* after = getenv("EEPROMWP_AFTER");
            size_t left = after ? strtoul(after, NULL, 10) : 0;
            left = left > done ? left - done : 0;
            if (!left) {
                errno = atoi(getenv("EEPROMWP_ERRNO"));
                return -1;
            }
            ssize_t r = real(fd, buf, count < left ? count : left);
            done += r > 0 ? r : 0;
            return r;
        }
    }
    return real(fd, buf, count);
}
