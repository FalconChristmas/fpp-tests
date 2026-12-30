/* seq_badread.so: LD_PRELOAD into fppd to play a sequence from a failing or
 * a slow drive.  Only fread() of a file whose path ends in $BADREAD_NAME is
 * touched, which is how FSEQFile reads one:
 *
 *   $BADREAD_FROM, $BADREAD_TO   bytes [from, to) of the file can't be read:
 *       a read that reaches them returns what comes before and fails with EIO
 *   $SLOWREAD_FROM, $SLOWREAD_MS   the first read at or past this byte takes
 *       this long, once per run
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static long long number(const char* name) {
    const char* v = getenv(name);
    return v && *v ? atoll(v) : -1;
}

size_t fread(void* ptr, size_t size, size_t n, FILE* f) {
    static size_t (*real)(void*, size_t, size_t, FILE*);
    static int slowed;
    if (!real) {
        real = (size_t (*)(void*, size_t, size_t, FILE*))dlsym(RTLD_NEXT, "fread");
    }
    const char* name = getenv("BADREAD_NAME");
    if (!name || !size || !n || fileno(f) < 0) {
        return real(ptr, size, n, f);
    }
    char link[40], path[512];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fileno(f));
    ssize_t len = readlink(link, path, sizeof(path));
    ssize_t want = strlen(name);
    if (len < want || memcmp(path + len - want, name, want) != 0) {
        return real(ptr, size, n, f);
    }
    long long at = ftello(f), end = at + (long long)(size * n);
    long long slow = number("SLOWREAD_FROM");
    if (slow >= 0 && at >= slow && !__atomic_exchange_n(&slowed, 1, __ATOMIC_RELAXED)) {
        usleep(number("SLOWREAD_MS") * 1000);
    }
    long long from = number("BADREAD_FROM"), to = number("BADREAD_TO");
    if (from < 0 || end <= from || at >= to) {
        return real(ptr, size, n, f);
    }
    size_t got = at < from ? real(ptr, 1, from - at, f) : 0;
    errno = EIO;
    return got / size;
}
