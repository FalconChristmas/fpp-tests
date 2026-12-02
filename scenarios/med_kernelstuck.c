/* med_kernelstuck.so: LD_PRELOAD into fppd to make it look as though the
 * kernel itself is stuck, the way a Pi 4's bcm2835-codec leaves it after an
 * oops: no fppd restart can finish, and only a reboot recovers.
 *
 *   KSTUCK_TAINT=<n>  /proc/sys/kernel/tainted reads n (128 = the kernel
 *                     has oopsed, taint flag D).
 *   KSTUCK_THREAD=1   a thread sits in state D for good from fppd's start:
 *                     it vforks a child that never execs, and a vfork
 *                     parent waits in TASK_KILLABLE, which /proc shows as D.
 *   KSTUCK_EXEC=1     fppd's restart (execlp) never completes: the calling
 *                     thread waits in D the same way.  A real stuck thread
 *                     makes execve wait in the kernel; this stands in for it.
 *                     execvp is caught too: a --coverage build turns fppd's
 *                     execlp() into libgcov's __gcov_execlp(), which calls
 *                     execvp().  Only fppd's own process waits, not the
 *                     children it forks to run something else.
 *
 * A vfork wait, unlike a thread stuck in a driver, still dies on SIGKILL, so
 * the harness can stop fppd afterwards.  The vforked children are fppd's
 * own children and die with it (PR_SET_PDEATHSIG).
 */
#undef _TIME_BITS
#undef _FILE_OFFSET_BITS
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sched.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

/* Wait in D forever: start a child with CLONE_VFORK that never execs.  A
 * vfork parent waits in TASK_KILLABLE, which /proc shows as D.  Raw
 * syscalls, and no CLONE_VM: the child gets its own copy of memory, so
 * nothing it does can reach fppd's (ASan's vfork() support could not
 * cope with a child that stays). */
static void wait_in_d(void) {
    for (;;) {
        long child = syscall(SYS_clone, (long)(CLONE_VFORK | SIGCHLD), 0L, 0L, 0L, 0L);
        if (child == 0) {
            syscall(SYS_prctl, (long)PR_SET_PDEATHSIG, (long)SIGKILL, 0L, 0L, 0L);
            for (;;) {
                syscall(SYS_ppoll, 0L, 0L, 0L, 0L, 0L); /* no fds, no timeout: forever */
            }
        }
        if (child < 0) {
            sleep(1);
        }
    }
}

static void* stuck_thread(void* arg) {
    (void)arg;
    wait_in_d();
    return NULL;
}

static pid_t fppd_pid;

__attribute__((constructor)) static void start_stuck_thread(void) {
    const char* comm = program_invocation_short_name;
    if (comm && strcmp(comm, "fppd") == 0) {
        fppd_pid = getpid();
    }
    if (getenv("KSTUCK_THREAD") && fppd_pid) {
        pthread_t t;
        pthread_create(&t, NULL, stuck_thread, NULL);
        pthread_detach(t);
    }
}

static FILE* fake_taint(const char* path) {
    const char* taint = getenv("KSTUCK_TAINT");
    if (!taint || !path || strcmp(path, "/proc/sys/kernel/tainted") != 0) {
        return NULL;
    }
    static char buf[32];
    snprintf(buf, sizeof(buf), "%s\n", taint);
    return fmemopen(buf, strlen(buf), "r");
}

FILE* fopen(const char* path, const char* mode) {
    static FILE* (*real)(const char*, const char*);
    FILE* f = fake_taint(path);
    if (f) {
        return f;
    }
    if (!real) {
        real = (FILE * (*)(const char*, const char*)) dlsym(RTLD_NEXT, "fopen");
    }
    return real(path, mode);
}

FILE* fopen64(const char* path, const char* mode) {
    static FILE* (*real)(const char*, const char*);
    FILE* f = fake_taint(path);
    if (f) {
        return f;
    }
    if (!real) {
        real = (FILE * (*)(const char*, const char*)) dlsym(RTLD_NEXT, "fopen64");
    }
    return real(path, mode);
}

static int exec_stuck(void) {
    return getenv("KSTUCK_EXEC") && fppd_pid && getpid() == fppd_pid;
}

int execvp(const char* file, char* const argv[]) {
    static int (*real)(const char*, char* const[]);
    if (exec_stuck()) {
        wait_in_d();
    }
    if (!real) {
        real = (int (*)(const char*, char* const[]))dlsym(RTLD_NEXT, "execvp");
    }
    return real(file, argv);
}

int execlp(const char* file, const char* arg, ...) {
    if (exec_stuck()) {
        wait_in_d();
    }
    char* argv[64];
    int n = 0;
    argv[n++] = (char*)arg;
    va_list ap;
    va_start(ap, arg);
    while (n < 63 && (argv[n] = va_arg(ap, char*)) != NULL) {
        n++;
    }
    va_end(ap);
    argv[n] = NULL;
    return execvp(file, argv);
}
