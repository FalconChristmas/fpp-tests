/* slowparse.so: LD_PRELOAD into fppd to make building a media pipeline slow,
 * as it is on a slow board: each gst_parse_launch() waits SLOWPARSE_MS
 * (default 400) first.  Nothing is linked against GStreamer.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <unistd.h>

void* gst_parse_launch(const char* description, void** error) {
    static void* (*real)(const char*, void**);
    if (!real) {
        real = (void* (*)(const char*, void**))dlsym(RTLD_NEXT, "gst_parse_launch");
    }
    const char* ms = getenv("SLOWPARSE_MS");
    usleep((ms ? atoi(ms) : 400) * 1000);
    return real(description, error);
}
