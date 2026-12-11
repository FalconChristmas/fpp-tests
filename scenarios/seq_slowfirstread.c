/* seq_slowfirstread.so: LD_PRELOAD into fppd to make a sequence's first
 * frame slow to read, as a compressed block read inline or a slow card
 * makes it, without slowing the frames after it.
 *
 * Sequence::ReadFramesLoop() calls GetTimeMS() just before it reads each
 * frame.  On the thread named FPP-ReadFrames, the first call site seen is
 * that one; a call from it that comes after the reader has read nothing for
 * 500 ms (the first frame of each sequence opened) sleeps
 * $SEQ_FIRSTREAD_MS (default 35) first.  OpenSequenceFile() waits up to a
 * frame for that frame while it holds the sequence lock, so the open holds
 * it that long.
 *
 * GetTimeMS() is libfpp's, called through its PLT, so the preload replaces
 * it for libfpp's own callers too.  The C++ name is spelled out mangled.
 */
#define _GNU_SOURCE
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/time.h>
#include <unistd.h>

static __thread void* read_site;
static __thread long long last_read_ms;

static long long now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return tv.tv_sec * 1000LL + tv.tv_usec / 1000;
}

long long _Z9GetTimeMSv(void) {
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    if (strcmp(name, "FPP-ReadFrames") == 0) {
        void* ra = __builtin_return_address(0);
        if (!read_site) {
            read_site = ra;
        }
        if (ra == read_site) {
            if (now_ms() - last_read_ms > 500) {
                const char* ms = getenv("SEQ_FIRSTREAD_MS");
                usleep((ms && *ms ? atoi(ms) : 35) * 1000);
            }
            last_read_ms = now_ms();
        }
    }
    return now_ms();
}
