/* LD_PRELOAD shim: a system() call on another thread that begins during fppd's
 * startup, before its HTTP server is up, and ends LIFE_SYSTEM_SECONDS later,
 * as the thread applying the startup volume does when pactl is slow. Started
 * from curl_global_init(), which main() calls before it starts any thread.
 * Touches LIFE_SYSTEM_DONE when system() has returned. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void* run(void* arg) {
    (void)arg;
    char cmd[64];
    const char* secs = getenv("LIFE_SYSTEM_SECONDS");
    snprintf(cmd, sizeof(cmd), "sleep %s", secs ? secs : "3");
    if (system(cmd) == -1) { /* fppd's SA_NOCLDWAIT: always -1 */
    }
    const char* done = getenv("LIFE_SYSTEM_DONE");
    int fd = done ? open(done, O_CREAT | O_WRONLY, 0644) : -1;
    if (fd >= 0)
        close(fd);
    return NULL;
}

int curl_global_init(long flags) {
    static int (*real)(long);
    if (!real)
        real = (int (*)(long))dlsym(RTLD_NEXT, "curl_global_init");
    static int once;
    if (getenv("LIFE_SYSTEM_DONE") && !__atomic_exchange_n(&once, 1, __ATOMIC_SEQ_CST)) {
        pthread_t t;
        pthread_create(&t, NULL, run, NULL);
        pthread_detach(t);
        usleep(200000); /* system() has saved SIGINT's action by now */
    }
    return real(flags);
}
