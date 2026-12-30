/* nomulticast.so: LD_PRELOAD into fppd to have the kernel refuse to join a
 * multicast group (IP_ADD_MEMBERSHIP fails with ENOBUFS), as it does past
 * net.ipv4.igmp_max_memberships.  Every other socket option is set.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <sys/socket.h>

int setsockopt(int fd, int level, int name, const void* val, socklen_t len) {
    static int (*real)(int, int, int, const void*, socklen_t);
    if (!real) {
        real = (int (*)(int, int, int, const void*, socklen_t))dlsym(RTLD_NEXT, "setsockopt");
    }
    if (level == IPPROTO_IP && name == IP_ADD_MEMBERSHIP) {
        errno = ENOBUFS;
        return -1;
    }
    return real(fd, level, name, val, len);
}
