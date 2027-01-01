/* crashthread.so: LD_PRELOAD into fppd to give it a thread that crashes when a
 * test asks for it: once $CRASHTHREAD_FILE exists, the thread, named
 * "crashthread", raises SIGSEGV on itself.  fppd's main thread is not
 * involved, as when a worker thread of fppd's own crashes.  Only fppd itself
 * gets the thread, not the programs it runs, which inherit LD_PRELOAD.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void* crash_when_asked(void* file) {
    pthread_setname_np(pthread_self(), "crashthread");
    while (access((const char*)file, F_OK) != 0) {
        usleep(20000);
    }
    raise(SIGSEGV);
    return NULL;
}

__attribute__((constructor)) static void init(void) {
    char* file = getenv("CRASHTHREAD_FILE");
    pthread_t t;
    if (file && strcmp(program_invocation_short_name, "fppd") == 0 &&
        pthread_create(&t, NULL, crash_when_asked, file) == 0) {
        pthread_detach(t);
    }
}
