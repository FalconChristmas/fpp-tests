/* seq_blankgap.so: LD_PRELOAD into fppd to have the output thread run a pass
 * in the middle of the blackout at the end of a sequence, as it does when the
 * blanking thread loses its CPU there.
 *
 * It arms when the output thread (FPP-ChannelOut) has closed a sequence that
 * ended. From then on:
 *   - the output thread waits before its next send, until another thread is
 *     in Sequence::BlankSequenceData() and has made its first memset() of
 *     the channel data, which clears it;
 *   - that thread waits right after that memset(), until the output thread
 *     has made its send and then finished a Sequence::ProcessSequenceData().
 * Each wait gives up after 20 s, and then the run shows nothing.
 *
 * Lines written to $SEQ_BLANKGAP_LOG, which say whether it did:
 *   cleared   the channel data is cleared, and the clearing thread held
 *   sent      the output thread has sent since
 *   passed    it has processed the channel data too; the hold is over
 *   expired   one of the waits ran out
 *   self      the output thread blanked by itself before the hold was over,
 *             so there was no gap left to show; nobody is held any more
 *
 * The Sequence methods are libfpp's, called through its PLT, so the preload
 * replaces them for libfpp's own callers too. Their names are spelled out
 * mangled, and `self` is the Sequence.
 *
 * Only a memset() of the channel data counts, at the address the output thread
 * sends from. The sanitizers call memset() for their own bookkeeping too, also
 * where BlankSequenceData() frees a frame under frameCacheLock. Held there, it
 * would keep ProcessSequenceData() waiting for that lock. For the same reason,
 * code that holds that lock over the clear needs another place to be held.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

enum { IDLE, ARMED, CLEARED, SENT, DONE };
static int stage = IDLE;

static __thread bool blanking;

/* what SendChannelData() was last given: the start of the channel data */
static const char* channel_data;
#define CHANNEL_DATA_SIZE (8192 * 1024) /* FPPD_MAX_CHANNELS */

static bool is_channel_data(const void* at) {
    const char* start = __atomic_load_n(&channel_data, __ATOMIC_ACQUIRE);
    return start && (const char*)at >= start && (const char*)at < start + CHANNEL_DATA_SIZE;
}

#define REAL(ret, name, ...)                                        \
    static ret (*real)(__VA_ARGS__);                                \
    if (!real) {                                                    \
        real = (ret(*)(__VA_ARGS__))dlsym(RTLD_NEXT, name);         \
    }

static int now(void) {
    return __atomic_load_n(&stage, __ATOMIC_ACQUIRE);
}

static void note(const char* line) {
    const char* path = getenv("SEQ_BLANKGAP_LOG");
    int fd = path ? open(path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0644) : -1;
    if (fd >= 0) {
        if (write(fd, line, strlen(line)) < 0) {
        }
        close(fd);
    }
}

/* on to the next stage, if this is the one before it */
static bool step(int from, int to, const char* line) {
    if (!__atomic_compare_exchange_n(&stage, &from, to, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        return false;
    }
    note(line);
    return true;
}

static void wait_past(int last) {
    for (int ms = 0; ms < 20000; ms++) {
        if (now() > last) {
            return;
        }
        usleep(1000);
    }
    __atomic_store_n(&stage, DONE, __ATOMIC_RELEASE);
    note("expired\n");
}

static bool on_output_thread(void) {
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    return strcmp(name, "FPP-ChannelOut") == 0;
}

/* Sequence::CloseSequenceFile() */
void _ZN8Sequence17CloseSequenceFileEv(void* self) {
    REAL(void, "_ZN8Sequence17CloseSequenceFileEv", void*)
    if (on_output_thread()) {
        /* before the close: the playlist can see it, and blank, before the
         * call returns */
        step(IDLE, ARMED, "");
    }
    real(self);
}

/* Sequence::BlankSequenceData(bool) */
void _ZN8Sequence17BlankSequenceDataEb(void* self, bool clear_bridge) {
    REAL(void, "_ZN8Sequence17BlankSequenceDataEb", void*, bool)
    if (on_output_thread()) {
        for (int at = now(); at > IDLE && at < DONE; at = now()) {
            step(at, DONE, "self\n");
        }
    } else {
        blanking = now() == ARMED;
    }
    real(self, clear_bridge);
    blanking = false;
}

void* memset(void* to, int value, size_t n) {
    static void* (*real)(void*, int, size_t);
    if (!real) {
        /* dlsym() may clear memory itself */
        static __thread bool looking;
        if (looking) {
            for (volatile unsigned char* p = to; n; n--) {
                *p++ = (unsigned char)value;
            }
            return to;
        }
        looking = true;
        real = (void* (*)(void*, int, size_t))dlsym(RTLD_NEXT, "memset");
        looking = false;
    }
    real(to, value, n);
    if (blanking && is_channel_data(to)) {
        blanking = false;
        if (step(ARMED, CLEARED, "cleared\n")) {
            wait_past(SENT);
        }
    }
    return to;
}

/* SendChannelData(const char*) */
int _Z15SendChannelDataPKc(const char* data) {
    REAL(int, "_Z15SendChannelDataPKc", const char*)
    __atomic_store_n(&channel_data, data, __ATOMIC_RELEASE);
    return real(data);
}

/* Sequence::SendSequenceData() */
void _ZN8Sequence16SendSequenceDataEv(void* self) {
    REAL(void, "_ZN8Sequence16SendSequenceDataEv", void*)
    if (!on_output_thread()) {
        real(self);
        return;
    }
    if (now() == ARMED) {
        wait_past(ARMED);
    }
    bool cleared = now() == CLEARED;
    real(self);
    if (cleared) {
        step(CLEARED, SENT, "sent\n");
    }
}

/* Sequence::ProcessSequenceData(int) */
void _ZN8Sequence19ProcessSequenceDataEi(void* self, int ms) {
    REAL(void, "_ZN8Sequence19ProcessSequenceDataEi", void*, int)
    bool sent = now() == SENT;
    real(self, ms);
    if (sent && on_output_thread()) {
        step(SENT, DONE, "passed\n");
    }
}
