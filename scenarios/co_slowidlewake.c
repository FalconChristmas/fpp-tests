/* co_slowidlewake.so: LD_PRELOAD into fppd to make the channel output thread
 * slow to come back from its idle wait.  On a thread whose name (prctl
 * PR_GET_NAME) starts with $CO_SLOWIDLEWAKE_THREAD, a timed condition wait
 * of more than 1.5 s (the output thread's 2.5 s idle wait; its frame waits
 * are a frame period) that is woken, not timed out, lets go of its mutex for
 * $CO_SLOWIDLEWAKE_MS (default 100) before taking it back and returning.
 * That is a thread woken and then kept off the CPU (a page fault on a busy
 * BeagleBone, a higher-priority thread) before it can retake the lock: the
 * lock is free meanwhile, so whoever woke it can take it and look.
 *
 * Each time it engages it appends a line to $CO_SLOWIDLEWAKE_MARK, so a
 * scenario can tell the shim reached the wait it is meant for.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

static int matches(void) {
    const char* want = getenv("CO_SLOWIDLEWAKE_THREAD");
    if (!want || !*want) {
        return 0;
    }
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    return strncmp(name, want, strlen(want)) == 0;
}

static int long_wait(clockid_t clk, const struct timespec* abstime) {
    struct timespec now;
    clock_gettime(clk, &now);
    double left = (double)(abstime->tv_sec - now.tv_sec) + (abstime->tv_nsec - now.tv_nsec) / 1e9;
    return left > 1.5;
}

static void slow_wake(pthread_mutex_t* mutex) {
    const char* mark = getenv("CO_SLOWIDLEWAKE_MARK");
    if (mark && *mark) {
        int fd = open(mark, O_WRONLY | O_CREAT | O_APPEND, 0644);
        if (fd >= 0) {
            (void)!write(fd, "woken\n", 6);
            close(fd);
        }
    }
    const char* ms = getenv("CO_SLOWIDLEWAKE_MS");
    pthread_mutex_unlock(mutex);
    usleep((ms ? atoi(ms) : 100) * 1000);
    pthread_mutex_lock(mutex);
}

int pthread_cond_clockwait(pthread_cond_t* cond, pthread_mutex_t* mutex, clockid_t clk,
                           const struct timespec* abstime) {
    static int (*real)(pthread_cond_t*, pthread_mutex_t*, clockid_t, const struct timespec*);
    if (!real) {
        real = (int (*)(pthread_cond_t*, pthread_mutex_t*, clockid_t, const struct timespec*))dlsym(RTLD_NEXT, "pthread_cond_clockwait");
    }
    int slow = matches() && long_wait(clk, abstime);
    int rc = real(cond, mutex, clk, abstime);
    if (slow && rc == 0) {
        slow_wake(mutex);
    }
    return rc;
}

int pthread_cond_timedwait(pthread_cond_t* cond, pthread_mutex_t* mutex, const struct timespec* abstime) {
    static int (*real)(pthread_cond_t*, pthread_mutex_t*, const struct timespec*);
    if (!real) {
        /* the default version: GLIBC_2.3.2 on x86_64, the base version on
         * aarch64, which has no older one */
        real = (int (*)(pthread_cond_t*, pthread_mutex_t*, const struct timespec*))dlvsym(RTLD_NEXT, "pthread_cond_timedwait", "GLIBC_2.3.2");
        if (!real) {
            real = (int (*)(pthread_cond_t*, pthread_mutex_t*, const struct timespec*))dlsym(RTLD_NEXT, "pthread_cond_timedwait");
        }
    }
    /* a condition variable's default clock */
    int slow = matches() && long_wait(CLOCK_REALTIME, abstime);
    int rc = real(cond, mutex, abstime);
    if (slow && rc == 0) {
        slow_wake(mutex);
    }
    return rc;
}
