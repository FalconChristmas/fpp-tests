/* co_failsendto.so: LD_PRELOAD into fppd to make every sendto() to UDP port
 * $CO_FAILSENDTO_PORT fail with ENOBUFS, as sends on a busy Wi-Fi interface
 * do.  Nothing is sent.  With $CO_FAILSENDTO_LOG, the address of each is
 * appended to that file, one to a line.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

ssize_t sendto(int fd, const void* buf, size_t len, int flags, const struct sockaddr* to, socklen_t tolen) {
    static ssize_t (*real)(int, const void*, size_t, int, const struct sockaddr*, socklen_t);
    if (!real) {
        real = (ssize_t(*)(int, const void*, size_t, int, const struct sockaddr*, socklen_t))dlsym(RTLD_NEXT, "sendto");
    }
    const char* port = getenv("CO_FAILSENDTO_PORT");
    if (port && to && to->sa_family == AF_INET &&
        ntohs(((const struct sockaddr_in*)to)->sin_port) == atoi(port)) {
        const char* log = getenv("CO_FAILSENDTO_LOG");
        int out = log ? open(log, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0666) : -1;
        if (out >= 0) {
            char ip[INET_ADDRSTRLEN], line[INET_ADDRSTRLEN + 1];
            inet_ntop(AF_INET, &((const struct sockaddr_in*)to)->sin_addr, ip, sizeof(ip));
            int n = snprintf(line, sizeof(line), "%s\n", ip);
            if (write(out, line, n) != n) {
            }
            close(out);
        }
        errno = ENOBUFS;
        return -1;
    }
    return real(fd, buf, len, flags, to, tolen);
}
