/* fakelcd.so: LD_PRELOAD into fppoled to give it an HD44780 character LCD
 * behind an I2C GPIO expander, as the kernel shows one: a gpiochip whose
 * lines are the LCD's data, clock and backlight pins.
 *
 * fppoled registers the expander (a write to the bus's new_device, which
 * fakesys.c takes), finds its lines by the chip's label and drives them one
 * at a time through libgpiod. This answers the gpiochip ioctls of
 * $FAKELCD_CHIP for that chip, and latches the data lines on each falling
 * edge of E, the way the controller does: 8-bit until told 4-bit, then two
 * halves a byte, high first; commands with RS low, characters with it high.
 *
 *   FAKELCD_CHIP    the chip's device node, one the scenario made (oled.py):
 *                   libgpiod wants a character device whose /sys/dev/char entry
 *                   leads to the gpio bus, so realpath() says so for this node.
 *   FAKELCD_LABEL   the chip's label: "pcf8574" (8 lines), "mcp23017" (16)
 *   FAKELCD_WIRES   the lines RS,RW,E,D4,D5,D6,D7 are on
 *   FAKELCD_LIGHT   the backlight's lines, and the level that lights it:
 *                   "3=1", "7,6,8=0"
 *   FAKELCD_OUT     what the LCD holds, kept up to date (80 bytes and 2):
 *                   its memory, line 1 (0x00-0x27) then line 2 (0x40-0x67),
 *                   then '1' or '0' for the display on, and for the backlight.
 */
#undef _TIME_BITS
#undef _FILE_OFFSET_BITS
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/gpio.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#define MAXFD 1024
#define LINES 16

static char isChip[MAXFD];
static int lineOf[MAXFD]; /* a requested line's fd: its offset + 1 */

static int level[LINES];
static int wire[7] = { -1, -1, -1, -1, -1, -1, -1 };
enum { RS, RW, E, D4 };
static int light[LINES], nLight, lit = 1;
static char* out; /* FAKELCD_OUT */

static int fourBit, high = -1, addr;

static void setup(void) {
    if (out) {
        return;
    }
    const char* w = getenv("FAKELCD_WIRES");
    for (int i = 0; w && i < 7; i++) {
        wire[i] = atoi(w);
        w = strchr(w, ',');
        w = w ? w + 1 : NULL;
    }
    const char* l = getenv("FAKELCD_LIGHT");
    while (l && *l) {
        char* end;
        light[nLight++] = strtol(l, &end, 10);
        if (*end == '=') {
            lit = atoi(end + 1);
        }
        l = *end == ',' ? end + 1 : NULL;
    }
    static int (*realOpen)(const char*, int, ...);
    realOpen = dlsym(RTLD_NEXT, "open");
    int fd = realOpen(getenv("FAKELCD_OUT"), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0 || ftruncate(fd, 82) != 0) {
        abort();
    }
    out = mmap(NULL, 82, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    memset(out, ' ', 80);
    out[80] = out[81] = '0';
}

static void advance(void) {
    addr++;
    if (addr == 0x28) {
        addr = 0x40;
    } else if (addr == 0x68) {
        addr = 0;
    }
}

static void take(int rs, int byte) {
    if (rs) {
        if (addr < 0x28 || (addr >= 0x40 && addr < 0x68)) {
            out[addr < 0x28 ? addr : addr - 0x40 + 40] = byte;
        }
        advance();
    } else if (byte & 0x80) {
        addr = byte & 0x7F;
    } else if (byte & 0x40) {
        /* character generator: not used */
    } else if (byte & 0x20) {
        if (fourBit && (byte & 0x10)) {
            fourBit = 0;
        }
    } else if (byte & 0x10) {
        /* cursor or display shift: fppoled only sets the cursor's */
    } else if (byte & 0x08) {
        out[80] = byte & 0x04 ? '1' : '0';
    } else if (byte & 0x02) {
        addr = 0;
    } else if (byte == 0x01) {
        memset(out, ' ', 80);
        addr = 0;
    }
}

static void latch(void) {
    int nibble = 0;
    for (int i = 0; i < 4; i++) {
        nibble |= level[wire[D4 + i]] << i;
    }
    int rs = level[wire[RS]];
    if (level[wire[RW]]) {
        return; /* a read */
    }
    if (!fourBit) {

        if (nibble == 0x2) {
            fourBit = 1;
            high = -1;
        } else {
            take(rs, nibble << 4);
        }
    } else if (high < 0) {
        high = nibble;
    } else {
        int byte = high << 4 | nibble;
        high = -1;
        take(rs, byte);
    }
}

static void drive(unsigned line, int v) {
    if (line >= LINES) {
        return;
    }
    int was = level[line];
    level[line] = v;
    if ((int)line == wire[E] && was && !v) {
        latch();
    }
    int on = nLight > 0;
    for (int i = 0; i < nLight; i++) {
        on = on && level[light[i]] == lit;
    }
    out[81] = on ? '1' : '0';
}

static int isNode(const char* path) {
    const char* chip = getenv("FAKELCD_CHIP");
    return chip && path && strcmp(path, chip) == 0;
}

#define OPEN_WRAPPER(name)                                              \
    int name(const char* path, int flags, ...) {                        \
        static int (*real)(const char*, int, ...);                      \
        if (!real)                                                      \
            real = dlsym(RTLD_NEXT, #name);                             \
        int mode = 0;                                                   \
        if (flags & (O_CREAT | O_TMPFILE)) {                            \
            va_list ap;                                                 \
            va_start(ap, flags);                                        \
            mode = va_arg(ap, int);                                     \
            va_end(ap);                                                 \
        }                                                               \
        int fd = real(path, flags, mode);                               \
        if (fd >= 0 && fd < MAXFD) {                                    \
            isChip[fd] = isNode(path);                                  \
            lineOf[fd] = 0;                                             \
        }                                                               \
        return fd;                                                      \
    }
OPEN_WRAPPER(open)
OPEN_WRAPPER(open64)

int close(int fd) {
    static int (*real)(int);
    if (!real)
        real = dlsym(RTLD_NEXT, "close");
    if (fd >= 0 && fd < MAXFD) {
        isChip[fd] = 0;
        lineOf[fd] = 0;
    }
    return real(fd);
}

static int sysfsOfNode(const char* path) {
    struct stat st;
    char want[64];
    const char* chip = getenv("FAKELCD_CHIP");
    if (!chip || !path || stat(chip, &st) != 0) {
        return 0;
    }
    snprintf(want, sizeof(want), "/sys/dev/char/%u:%u/subsystem", major(st.st_rdev), minor(st.st_rdev));
    return strcmp(path, want) == 0;
}

char* realpath(const char* path, char* resolved) {
    static char* (*real)(const char*, char*);
    if (!real)
        real = dlvsym(RTLD_NEXT, "realpath", "GLIBC_2.3");
    if (!real)
        real = dlsym(RTLD_NEXT, "realpath");
    if (sysfsOfNode(path)) {
        return resolved ? strcpy(resolved, "/sys/bus/gpio") : strdup("/sys/bus/gpio");
    }
    return real(path, resolved);
}

/* A fortified libgpiod calls this one. */
char* __realpath_chk(const char* path, char* resolved, size_t len) {
    return realpath(path, resolved);
}

static int chipIoctl(int fd, unsigned nr, void* arg) {
    const char* label = getenv("FAKELCD_LABEL");
    unsigned lines = label && strcmp(label, "pcf8574") == 0 ? 8 : 16;
    if (nr == GPIO_GET_CHIPINFO_IOCTL) {
        struct gpiochip_info* ci = arg;
        memset(ci, 0, sizeof(*ci));
        snprintf(ci->name, sizeof(ci->name), "%s", strrchr(getenv("FAKELCD_CHIP"), '/') + 1);
        snprintf(ci->label, sizeof(ci->label), "%s", label);
        ci->lines = lines;
        return 0;
    }
    if (nr == GPIO_V2_GET_LINEINFO_IOCTL) {
        struct gpio_v2_line_info* li = arg;
        unsigned off = li->offset;
        memset(li, 0, sizeof(*li));
        li->offset = off;
        li->flags = GPIO_V2_LINE_FLAG_INPUT;
        return 0;
    }
    if (nr == GPIO_V2_GET_LINE_IOCTL) {
        struct gpio_v2_line_request* r = arg;
        if (r->num_lines != 1 || r->offsets[0] >= lines || !(r->config.flags & GPIO_V2_LINE_FLAG_OUTPUT)) {
            errno = EINVAL;
            return -1;
        }
        r->fd = open("/dev/null", O_RDWR | O_CLOEXEC);
        if (r->fd < 0 || r->fd >= MAXFD) {
            errno = EMFILE;
            return -1;
        }
        lineOf[r->fd] = r->offsets[0] + 1;
        return 0;
    }
    errno = ENOTTY;
    return -1;
}

static int gpioIoctl(int (*real)(int, unsigned long, ...), int fd, unsigned long req, void* arg) {
    /* 32 bits, as the kernel reads it (see gpioexpander.c) */
    unsigned nr = (unsigned)req;
    if (fd < 0 || fd >= MAXFD || (!isChip[fd] && !lineOf[fd])) {
        return real(fd, req, arg);
    }
    setup();
    if (isChip[fd]) {
        return chipIoctl(fd, nr, arg);
    }
    struct gpio_v2_line_values* v = arg;
    if (nr == GPIO_V2_LINE_SET_VALUES_IOCTL) {
        if (v->mask & 1) {
            drive(lineOf[fd] - 1, v->bits & 1);
        }
        return 0;
    }
    if (nr == GPIO_V2_LINE_GET_VALUES_IOCTL) {
        v->bits = level[lineOf[fd] - 1];
        return 0;
    }
    errno = ENOTTY;
    return -1;
}

#define IOCTL_WRAPPER(name)                                            \
    int name(int fd, unsigned long req, ...) {                         \
        static int (*real)(int, unsigned long, ...);                   \
        if (!real)                                                     \
            real = dlsym(RTLD_NEXT, #name);                            \
        va_list ap;                                                    \
        va_start(ap, req);                                             \
        void* arg = va_arg(ap, void*);                                 \
        va_end(ap);                                                    \
        return gpioIoctl(real, fd, req, arg);                          \
    }
IOCTL_WRAPPER(ioctl)
IOCTL_WRAPPER(__ioctl_time64)
