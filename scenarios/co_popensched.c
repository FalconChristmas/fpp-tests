/* co_popensched.so: LD_PRELOAD into fppd to record how the threads that run
 * commands with popen(), and the commands themselves, are scheduled.  For
 * each popen() on the thread named $CO_POPENSCHED_THREAD, two lines go to the
 * file $CO_POPENSCHED_LOG, both as the kernel has them in /proc/.../stat:
 * the calling thread's, and that of the command's process, written by its
 * shell, which then becomes the command (exec).
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

FILE* popen(const char* cmd, const char* type) {
    static FILE* (*real)(const char*, const char*);
    if (!real) {
        real = (FILE * (*)(const char*, const char*)) dlsym(RTLD_NEXT, "popen");
    }
    const char* want = getenv("CO_POPENSCHED_THREAD");
    const char* log = getenv("CO_POPENSCHED_LOG");
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    if (!want || !log || strcmp(name, want) != 0) {
        return real(cmd, type);
    }
    char stat[1024];
    int in = open("/proc/thread-self/stat", O_RDONLY);
    ssize_t n = in >= 0 ? read(in, stat, sizeof(stat)) : -1;
    if (in >= 0) {
        close(in);
    }
    int out = open(log, O_WRONLY | O_APPEND | O_CREAT, 0644);
    if (out >= 0) {
        if (n > 0 && write(out, stat, n) < 0) {
        }
        close(out);
    }
    char* logged = NULL;
    if (asprintf(&logged, "cat /proc/$$/stat >> \"$CO_POPENSCHED_LOG\"; exec %s", cmd) < 0) {
        return real(cmd, type);
    }
    FILE* f = real(logged, type);
    free(logged);
    return f;
}
