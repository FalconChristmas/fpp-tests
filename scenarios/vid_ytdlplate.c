/* vid_ytdlplate.so: LD_PRELOAD into fppd so a scenario needn't sit out the 45 s
 * fppd gives yt-dlp to answer.  Once the file $YTDLPLATE exists, the thread
 * that started yt-dlp reads the monotonic clock as a minute ahead, once: the
 * file is removed.  Only GetMonotonicTimeMS() is answered that way; every
 * other clock is left alone.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <spawn.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static __thread int ran;

int posix_spawnp(pid_t* pid, const char* file, const posix_spawn_file_actions_t* actions,
                 const posix_spawnattr_t* attr, char* const argv[], char* const envp[]) {
    static int (*real)(pid_t*, const char*, const posix_spawn_file_actions_t*, const posix_spawnattr_t*,
                       char* const[], char* const[]);
    if (!real) {
        real = dlsym(RTLD_NEXT, "posix_spawnp");
    }
    ran = strcmp(file, "yt-dlp") == 0;
    return real(pid, file, actions, attr, argv, envp);
}

/* GetMonotonicTimeMS() */
long long _Z18GetMonotonicTimeMSv(void) {
    static long long (*real)(void);
    if (!real) {
        real = dlsym(RTLD_NEXT, "_Z18GetMonotonicTimeMSv");
    }
    const char* path = getenv("YTDLPLATE");
    return real() + (ran && path && unlink(path) == 0 ? 60000 : 0);
}
