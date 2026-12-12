/* artnet_eagain.so: LD_PRELOAD into fppd to make the shared Art-Net socket
 * (the one bound to UDP port 6454) behave like a send buffer that a frame
 * fills many times over: every other sendmmsg() on it fails with EAGAIN,
 * and the ones in between take at most ARTNET_EAGAIN_CHUNK (default 16)
 * messages.  Sends are never refused for good, so a sender that keeps
 * trying gets the whole frame out a chunk at a time; one that gives up
 * after a fixed number of EAGAINs loses the tail of every frame.
 * Other sockets are left alone.  ARTNET_EAGAIN_COUNT, if set, names a file
 * the shim writes the number of EAGAINs it returned to, so a test can tell
 * it engaged.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>

static atomic_uint calls;
static atomic_uint refused;

static int is_artnet(int fd) {
    struct sockaddr_in sa;
    socklen_t len = sizeof(sa);
    return getsockname(fd, (struct sockaddr*)&sa, &len) == 0 && sa.sin_family == AF_INET &&
           ntohs(sa.sin_port) == 6454;
}

static void record(void) {
    const char* path = getenv("ARTNET_EAGAIN_COUNT");
    if (!path) {
        return;
    }
    FILE* f = fopen(path, "w");
    if (f) {
        fprintf(f, "%u\n", atomic_load(&refused));
        fclose(f);
    }
}

int sendmmsg(int fd, struct mmsghdr* msgs, unsigned int n, int flags) {
    static int (*real)(int, struct mmsghdr*, unsigned int, int);
    if (!real) {
        real = (int (*)(int, struct mmsghdr*, unsigned int, int))dlsym(RTLD_NEXT, "sendmmsg");
    }
    if (n > 1 && is_artnet(fd)) {
        if (atomic_fetch_add(&calls, 1) % 2 == 1) {
            if (atomic_fetch_add(&refused, 1) % 64 == 0) {
                record();
            }
            errno = EAGAIN;
            return -1;
        }
        const char* c = getenv("ARTNET_EAGAIN_CHUNK");
        unsigned int chunk = c ? (unsigned int)atoi(c) : 16;
        if (n > chunk) {
            n = chunk;
        }
    }
    return real(fd, msgs, n, flags);
}
