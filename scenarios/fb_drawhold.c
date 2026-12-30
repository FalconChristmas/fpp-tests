/* fb_drawhold.so: LD_PRELOAD into fppd to hold the thread that draws a
 * display model at the end of its copy: in FrameBuffer::FBStartDraw()'s
 * notify_all(), for as long as the file named by FB_DRAWHOLD exists (10 s at
 * most). "<file>.held" is created when it is held.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* std::condition_variable::notify_all() */
void _ZNSt18condition_variable10notify_allEv(void* self) {
    static void (*real)(void*);
    if (!real) {
        real = (void (*)(void*))dlsym(RTLD_NEXT, "_ZNSt18condition_variable10notify_allEv");
    }
    real(self);
    const char* flag = getenv("FB_DRAWHOLD");
    Dl_info info;
    if (!flag || access(flag, F_OK) || !dladdr(__builtin_return_address(0), &info) || !info.dli_sname ||
        !strstr(info.dli_sname, "FBStartDraw")) {
        return;
    }
    char held[4096];
    snprintf(held, sizeof(held), "%s.held", flag);
    int fd = open(held, O_CREAT | O_WRONLY | O_CLOEXEC, 0644);
    if (fd >= 0) {
        close(fd);
    }
    for (int i = 0; i < 1000 && !access(flag, F_OK); i++) {
        usleep(10000);
    }
}
