/* co_slowlockwake.so: LD_PRELOAD into fppd to make the output thread slow to
 * run again after waiting for a lock, as it is on a loaded player: the
 * thread that let the lock go runs on first.
 *
 * On the thread named FPP-ChannelOut, a pthread_mutex_lock() that waited
 * more than 10 ms sleeps $CO_SLOWLOCKWAKE_MS (default 20) once it has the
 * lock.  The output thread's own locks are not contended for that long in
 * normal running, so only a real wait (on the sequence lock an open holds,
 * say) is stretched.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

typedef int (*lock_fn)(pthread_mutex_t*);

static long long now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec * 1000000LL + ts.tv_nsec / 1000;
}

int pthread_mutex_lock(pthread_mutex_t* m) {
    static lock_fn real;
    if (!real) {
        real = (lock_fn)dlsym(RTLD_NEXT, "pthread_mutex_lock");
    }
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    if (strcmp(name, "FPP-ChannelOut") != 0) {
        return real(m);
    }
    long long start = now_us();
    int rc = real(m);
    if (now_us() - start > 10000) {
        const char* ms = getenv("CO_SLOWLOCKWAKE_MS");
        usleep((ms && *ms ? atoi(ms) : 20) * 1000);
    }
    return rc;
}
