/* gst_refuse.so: LD_PRELOAD into fppd to have GStreamer refuse one step of
 * starting a song. $GST_REFUSE says which:
 *
 *   playing  the first media pipeline (one with the element "fsrc") told to
 *            go to PLAYING does not, and set_state() returns FAILURE
 *   seek     gst_element_seek_simple() does nothing and returns FALSE, as
 *            for a file GStreamer cannot seek in
 *
 * Each refusal adds a line to $GST_REFUSE_LOG. Nothing is linked against
 * GStreamer: GST_STATE_PLAYING is 4, GST_STATE_CHANGE_FAILURE 0.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static __thread int depth;

static int refuse(const char* what) {
    const char* want = getenv("GST_REFUSE");
    return want && !strcmp(want, what);
}

static void note(const char* what) {
    const char* log = getenv("GST_REFUSE_LOG");
    int fd = log ? open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644) : -1;
    if (fd >= 0) {
        if (write(fd, what, strlen(what)) < 0) {
        }
        close(fd);
    }
}

static int is_media_pipeline(void* element) {
    unsigned long (*bin_type)(void) = (unsigned long (*)(void))dlsym(RTLD_DEFAULT, "gst_bin_get_type");
    int (*is_a)(void*, unsigned long) =
        (int (*)(void*, unsigned long))dlsym(RTLD_DEFAULT, "g_type_check_instance_is_a");
    void* (*by_name)(void*, const char*) = (void* (*)(void*, const char*))dlsym(RTLD_DEFAULT, "gst_bin_get_by_name");
    void (*unref)(void*) = (void (*)(void*))dlsym(RTLD_DEFAULT, "gst_object_unref");
    if (!bin_type || !is_a || !by_name || !unref || !is_a(element, bin_type())) {
        return 0;
    }
    void* src = by_name(element, "fsrc");
    if (src) {
        unref(src);
    }
    return src != NULL;
}

int gst_element_set_state(void* element, int state) {
    static int (*real)(void*, int);
    static int done;
    if (!real) {
        real = (int (*)(void*, int))dlsym(RTLD_NEXT, "gst_element_set_state");
    }
    if (state == 4 && depth == 0 && refuse("playing") && is_media_pipeline(element) &&
        !__atomic_exchange_n(&done, 1, __ATOMIC_SEQ_CST)) {
        note("playing\n");
        return 0;
    }
    depth++;
    int r = real(element, state);
    depth--;
    return r;
}

int gst_element_seek_simple(void* element, int format, int flags, int64_t pos) {
    static int (*real)(void*, int, int, int64_t);
    if (!real) {
        real = (int (*)(void*, int, int, int64_t))dlsym(RTLD_NEXT, "gst_element_seek_simple");
    }
    if (refuse("seek")) {
        note("seek\n");
        return 0;
    }
    return real(element, format, flags, pos);
}
