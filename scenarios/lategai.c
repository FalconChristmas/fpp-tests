/* lategai.so: LD_PRELOAD into fppd to make one name resolve late.
 * getaddrinfo() for $LATEGAI_NAME fails with EAI_NONAME at once until the
 * file $LATEGAI_FILE exists, and from then on answers as if for
 * $LATEGAI_ADDRESS. The real resolver is never asked for the name.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <netdb.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int getaddrinfo(const char* node, const char* service, const struct addrinfo* hints, struct addrinfo** res) {
    static int (*real)(const char*, const char*, const struct addrinfo*, struct addrinfo**);
    if (!real) {
        real = (int (*)(const char*, const char*, const struct addrinfo*, struct addrinfo**))dlsym(RTLD_NEXT, "getaddrinfo");
    }
    const char* name = getenv("LATEGAI_NAME");
    if (!node || !name || strcmp(node, name) != 0) {
        return real(node, service, hints, res);
    }
    if (access(getenv("LATEGAI_FILE"), F_OK) != 0) {
        return EAI_NONAME;
    }
    return real(getenv("LATEGAI_ADDRESS"), service, hints, res);
}
