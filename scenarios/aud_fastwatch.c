/* aud_fastwatch.so: LD_PRELOAD into fppd so a scenario needn't sit out the
 * 30 s between passes of the AES67 and Opus RTP watchdogs.  Every sleep of
 * those two threads takes 1/$FASTWATCH of its time (default 10: a pass every
 * 3 s).  Their clocks, and every other thread, are left alone.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <time.h>

static __thread int fast;

static void run(const char* name, void* self) {
    void (*real)(void*) = (void (*)(void*))dlsym(RTLD_NEXT, name);
    const char* by = getenv("FASTWATCH");
    fast = by ? atoi(by) : 10;
    real(self);
    fast = 0;
}

/* AES67Manager::WatchdogLoop() */
void _ZN12AES67Manager12WatchdogLoopEv(void* self) {
    run("_ZN12AES67Manager12WatchdogLoopEv", self);
}

/* OpusRTPManager::WatchdogLoop() */
void _ZN14OpusRTPManager12WatchdogLoopEv(void* self) {
    run("_ZN14OpusRTPManager12WatchdogLoopEv", self);
}

static struct timespec shorter(const struct timespec* t) {
    long long ns = (t->tv_sec * 1000000000LL + t->tv_nsec) / fast;
    struct timespec s = { ns / 1000000000LL, ns % 1000000000LL };
    return s;
}

int nanosleep(const struct timespec* t, struct timespec* left) {
    static int (*real)(const struct timespec*, struct timespec*);
    if (!real) {
        real = (int (*)(const struct timespec*, struct timespec*))dlsym(RTLD_NEXT, "nanosleep");
    }
    if (fast > 1) {
        struct timespec s = shorter(t);
        return real(&s, left);
    }
    return real(t, left);
}

int clock_nanosleep(clockid_t clock, int flags, const struct timespec* t, struct timespec* left) {
    static int (*real)(clockid_t, int, const struct timespec*, struct timespec*);
    if (!real) {
        real = (int (*)(clockid_t, int, const struct timespec*, struct timespec*))dlsym(RTLD_NEXT, "clock_nanosleep");
    }
    if (fast > 1 && !flags) {
        struct timespec s = shorter(t);
        return real(clock, flags, &s, left);
    }
    return real(clock, flags, t, left);
}
