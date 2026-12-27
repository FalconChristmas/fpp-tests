/* What a serial output asked a pty for, as c_cflag: a pty always runs at 8
 * data bits and no parity, so tcgetattr() on the other side can't show it.
 *
 * Each tcsetattr() on the terminal TERMIOSLOG_DEVICE names (/dev/pts/N) adds
 * a line with the c_cflag asked for, in hex, to TERMIOSLOG_FILE. The call goes on
 * with the 8N the pty can do, as glibc fails one asking it for parity.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int tcsetattr(int fd, int act, const struct termios* t) {
    static int (*real)(int, int, const struct termios*);
    if (!real)
        real = dlsym(RTLD_NEXT, "tcsetattr");
    const char *dev = getenv("TERMIOSLOG_DEVICE"), *file = getenv("TERMIOSLOG_FILE");
    char name[64];
    if (!dev || !file || ttyname_r(fd, name, sizeof(name)) || strcmp(name, dev))
        return real(fd, act, t);
    FILE* f = fopen(file, "a");
    if (f) {
        fprintf(f, "%x\n", (unsigned)t->c_cflag);
        fclose(f);
    }
    struct termios can = *t;
    can.c_cflag = (can.c_cflag & ~(CSIZE | PARENB)) | CS8;
    return real(fd, act, &can);
}
