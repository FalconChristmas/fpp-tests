/* co_holdexit.so: LD_PRELOAD into fppd to have a thread of an output library
 * still on its way out when that library is unloaded, as a thread that loses
 * its CPU there is.
 *
 * A std::thread's last step is to destroy its state object. The destructor is
 * code of the library that started the thread, and it calls
 * std::thread::_State's in libstdc++, which this interposes: a thread named
 * $CO_HOLDEXIT_THREAD (prctl PR_GET_NAME) is held there until something
 * waits for it with pthread_join(), or until the library whose path contains
 * $CO_HOLDEXIT_LIB has been unmapped. It then returns into the library.
 * Neither within $CO_HOLDEXIT_MS (default 60000) lets it go too, but then the
 * run shows nothing: the library may be unloaded later, with nobody in it.
 *
 * dlclose() is interposed to see the library go. If any of those threads still
 * exists then, dlclose() returns 3 s late, so that what they do next is over
 * before fppd exits.
 *
 * Lines written to $CO_HOLDEXIT_LOG:
 *   held            a thread is held
 *   joined          a held thread was let go because it is being joined
 *   expired         a held thread was let go because its time ran out
 *   unloaded <n>    the library was unmapped, with n of the threads existing
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <link.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

static volatile int unloaded;

/* the threads being joined right now; 0 is a free slot */
static pthread_t joining[64];
#define SLOTS ((int)(sizeof(joining) / sizeof(joining[0])))

static int being_joined(pthread_t t) {
    for (int i = 0; i < SLOTS; i++) {
        if (__atomic_load_n(&joining[i], __ATOMIC_ACQUIRE) == t) {
            return 1;
        }
    }
    return 0;
}

int pthread_join(pthread_t t, void** ret) {
    static int (*real)(pthread_t, void**);
    if (!real) {
        real = (int (*)(pthread_t, void**))dlsym(RTLD_NEXT, "pthread_join");
    }
    int slot = 0;
    for (; slot < SLOTS; slot++) {
        pthread_t none = 0;
        if (__atomic_compare_exchange_n(&joining[slot], &none, t, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            break;
        }
    }
    int rc = real(t, ret);
    if (slot < SLOTS) {
        __atomic_store_n(&joining[slot], 0, __ATOMIC_RELEASE);
    }
    return rc;
}

static void note(const char* line) {
    const char* path = getenv("CO_HOLDEXIT_LOG");
    int fd = path ? open(path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0644) : -1;
    if (fd >= 0) {
        if (write(fd, line, strlen(line)) < 0) {
        }
        close(fd);
    }
}

static int is_lib(struct dl_phdr_info* info, size_t size, void* want) {
    return info->dlpi_name && strstr(info->dlpi_name, (const char*)want) != NULL;
}

static int mapped(void) {
    const char* lib = getenv("CO_HOLDEXIT_LIB");
    return lib && *lib && dl_iterate_phdr(is_lib, (void*)lib);
}

/* the threads of this process with the name, held or not */
static int threads(void) {
    const char* want = getenv("CO_HOLDEXIT_THREAD");
    DIR* dir = opendir("/proc/self/task");
    int n = 0;
    struct dirent* e;
    while (want && dir && (e = readdir(dir))) {
        char path[300], name[32] = { 0 };
        snprintf(path, sizeof(path), "/proc/self/task/%s/comm", e->d_name);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd >= 0) {
            ssize_t len = read(fd, name, sizeof(name) - 1);
            close(fd);
            if (len > 0 && name[len - 1] == '\n') {
                name[len - 1] = 0;
            }
            n += strcmp(name, want) == 0;
        }
    }
    if (dir) {
        closedir(dir);
    }
    return n;
}

/* std::thread::_State::~_State(), as a derived class's destructor calls it */
void _ZNSt6thread6_StateD2Ev(void* self) {
    static void (*real)(void*);
    if (!real) {
        real = (void (*)(void*))dlsym(RTLD_NEXT, "_ZNSt6thread6_StateD2Ev");
    }
    real(self);
    const char* want = getenv("CO_HOLDEXIT_THREAD");
    char name[17] = { 0 };
    prctl(PR_GET_NAME, name);
    if (!want || strcmp(name, want) != 0) {
        return;
    }
    note("held\n");
    const char* ms = getenv("CO_HOLDEXIT_MS");
    for (int left = ms ? atoi(ms) : 60000; left > 0; left--) {
        if (unloaded) {
            return;
        }
        if (being_joined(pthread_self())) {
            note("joined\n");
            return;
        }
        usleep(1000);
    }
    note("expired\n");
}

int dlclose(void* handle) {
    static int (*real)(void*);
    if (!real) {
        real = (int (*)(void*))dlsym(RTLD_NEXT, "dlclose");
    }
    int before = mapped();
    int n = before ? threads() : 0;
    /* A thread can stay in /proc for a moment after pthread_join() has
     * returned for it: only one that stays longer is still running. */
    for (int tries = 0; n && tries < 60; tries++) {
        usleep(5000);
        n = threads();
    }
    int rc = real(handle);
    if (before && !mapped()) {
        char line[40];
        snprintf(line, sizeof(line), "unloaded %d\n", n);
        note(line);
        unloaded = 1;
        if (n) {
            sleep(3);
        }
    }
    return rc;
}
