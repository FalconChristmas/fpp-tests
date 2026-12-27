/* lategai.so: LD_PRELOAD into fppd to make one name resolve late.
 * getaddrinfo() for $LATEGAI_NAME fails with EAI_NONAME at once until the
 * file $LATEGAI_FILE exists, and from then on answers as if for
 * $LATEGAI_ADDRESS. A second name, $LATEGAI_STALLS, also fails at once until
 * then, and from then on only after $LATEGAI_STALL_S seconds, as with a name
 * server that doesn't answer. The real resolver is never asked for either.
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
    const char* stalls = getenv("LATEGAI_STALLS");
    if (node && stalls && strcmp(node, stalls) == 0) {
        if (access(getenv("LATEGAI_FILE"), F_OK) != 0) {
            return EAI_NONAME;
        }
        sleep(atoi(getenv("LATEGAI_STALL_S")));
        return EAI_AGAIN;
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
