/* fakev4l2.so: LD_PRELOAD into fppd to give it a USB camera or capture card,
 * as the kernel's uvcvideo driver shows one: a V4L2 capture node whose
 * formats, sizes, frame intervals and controls a scenario describes, and
 * which streams a picture (seven colour bars) into mmapped buffers, so
 * GStreamer's own v4l2src runs against it.  No kernel module, no real node:
 * only $FAKEV4L2_DEVICE is answered for, which does not exist.
 *
 *   FAKEV4L2_DEVICE  the node's path, one that isn't there (/dev/video190)
 *   FAKEV4L2_DIR     a directory (fakev4l2.py writes it) with
 *     camera   what the camera is, read whenever it is plugged in:
 *                format FOURCC [FILE]    FILE: the frame, for a compressed one
 *                nosizes                 it can't list that format's sizes (ENOTTY)
 *                size W H                a discrete size of that format
 *                sizes stepwise|continuous MINW MINH MAXW MAXH STEPW STEPH
 *                interval N D            a discrete frame interval, N/D s
 *                intervals stepwise|continuous MINN MIND MAXN MAXD STEPN STEPD
 *                control ID TYPE MIN MAX STEP DEFAULT FLAGS ERRNO NEEDS NAME
 *                  TYPE: V4L2_CTRL_TYPE_*. ERRNO: what setting it fails with,
 *                  or 0. NEEDS: "-", or ID=V[,V...]: the control is inactive
 *                  unless control ID has one of those values.
 *                item N                  a menu item of that control
 *     plug     a number while the camera is plugged in, another one each time
 *              it is; no file while it is unplugged
 *     busy     while it exists, another program is streaming from the camera
 *     stall    while it exists, the camera is there but sends no frames
 *     log      what was asked of the camera, one per line, flushed at once
 *
 * As the kernel documents it (Documentation/userspace-api/media/v4l):
 *  - Any number of opens; one at a time streams.  While another does,
 *    S_FMT, S_PARM, REQBUFS and STREAMON fail with EBUSY and the rest,
 *    controls included, works.
 *  - ENUM_FMT, ENUM_FRAMESIZES and ENUM_FRAMEINTERVALS end with EINVAL; a
 *    stepwise or continuous answer has index 0 only.
 *  - S_FMT and TRY_FMT never refuse a size or format, they answer with the
 *    nearest there is; S_PARM likewise with the nearest interval.
 *  - QUERYCTRL, G_CTRL and S_CTRL fail with EINVAL for a control that isn't
 *    there; S_CTRL clamps an integer, and refuses a menu value out of range
 *    with ERANGE, one that isn't in the menu with EINVAL, a read-only or
 *    inactive control with EACCES (uvcvideo's answer) and a disabled one
 *    with EINVAL.  QUERYMENU fails with EINVAL for an item that isn't there.
 *    Control values are the device's, not the open's, and are lost when it
 *    is unplugged.
 *  - A frame goes into the oldest queued buffer and is dropped if there is
 *    none.  DQBUF waits, or fails with EAGAIN if opened O_NONBLOCK.
 *  - Unplugged, the node is gone (ENOENT), and an open from before fails
 *    with ENODEV for ever, plugged in again or not.
 *  - An ioctl it doesn't have fails with ENOTTY.
 *
 * Left out:
 *  - poll() gives POLLIN only: an unplugged or stopped camera reads as
 *    readable, then DQBUF fails with ENODEV, where the kernel adds POLLERR
 *    and POLLHUP.  (The descriptor is an eventfd.)
 *  - Only mmapped buffers of the single-planar API: no read(), USERPTR,
 *    DMABUF, EXPBUF or CREATE_BUFS (EINVAL or ENOTTY, as a driver without
 *    them answers).
 *  - No events, extended controls, NEXT_CTRL compound controls, standards,
 *    cropping, interlacing, metadata node or media controller; no priority.
 *  - A bus too slow for the mode, frames cut short, USB resets.
 *  - /sys/class/video4linux and udev have no entry for it.
 *  - Of the libc calls, open, close, dup, ioctl, stat and mmap; an fcntl()
 *    F_DUPFD copy is a plain eventfd.  64-bit only (v4l2_buffer's time).
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/videodev2.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <time.h>
#include <unistd.h>

#define MAXFD 4096
#define MAXBUF 32
#define MAXLIST 16

struct frac {
    unsigned n, d;
};
struct size {
    int type; /* V4L2_FRMSIZE_TYPE_* */
    unsigned minW, minH, maxW, maxH, stepW, stepH;
    int ivalType, nIval;
    struct frac ival[MAXLIST]; /* stepwise: min, max, step */
};
struct format {
    unsigned fourcc;
    char file[512];
    int nSize, noSizes;
    struct size size[MAXLIST];
};
struct control {
    unsigned id, type;
    int min, max, step, def, value;
    unsigned flags;
    int err;
    unsigned needs;
    int nNeed, need[4];
    int nItem, item[MAXLIST];
    char name[32];
};

/* The device: what is plugged in now. */
static struct {
    int plug; /* 0: nothing */
    int nFormat, nControl;
    struct format format[MAXLIST];
    struct control control[MAXLIST];
    unsigned fourcc, width, height;
    struct frac ival;
    struct open* streamer; /* who has buffers */
} cam;

struct open {
    int refs, plug, flags, fd;
    int memfd, nBuf;
    size_t span, sizeimage;
    int state[MAXBUF]; /* 0 the program's, 1 queued, 2 filled */
    int queue[MAXBUF], nQueue, done[MAXBUF], nDone;
    struct v4l2_buffer buf[MAXBUF];
    unsigned char* frame; /* the picture, ready to copy */
    size_t frameLen;
    int streaming, stop;
    unsigned sequence;
    pthread_t thread;
};

static struct open* opens[MAXFD];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t filled = PTHREAD_COND_INITIALIZER;

static int (*realOpen)(const char*, int, ...);
static int (*realClose)(int);

static void reals(void) {
    if (!realClose) {
        realOpen = dlsym(RTLD_NEXT, "open");
        realClose = dlsym(RTLD_NEXT, "close");
    }
}

static const char* dirPath(char* out, size_t len, const char* name) {
    snprintf(out, len, "%s/%s", getenv("FAKEV4L2_DIR"), name);
    return out;
}

static int flag(const char* name) {
    char path[512];
    return access(dirPath(path, sizeof(path), name), F_OK) == 0;
}

static void note(const char* fmt, ...) {
    char path[512], line[512];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(line, sizeof(line) - 1, fmt, ap);
    va_end(ap);
    line[n++] = '\n';
    reals();
    int fd = realOpen(dirPath(path, sizeof(path), "log"), O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0644);
    if (fd >= 0) {
        if (write(fd, line, n) < 0) {
        }
        realClose(fd);
    }
}

static const char* cc(unsigned f, char* s) {
    snprintf(s, 5, "%c%c%c%c", f & 255, (f >> 8) & 255, (f >> 16) & 255, (f >> 24) & 255);
    return s;
}

static void readCamera(void) {
    char path[512], line[1024], word[32], kind[32], cont[32], file[512], needs[64];
    FILE* f = fopen(dirPath(path, sizeof(path), "camera"), "re");
    if (!f) {
        abort();
    }
    cam.nFormat = cam.nControl = 0;
    while (fgets(line, sizeof(line), f)) {
        if (sscanf(line, "%31s", word) != 1) {
            continue;
        }
        struct format* fm = cam.nFormat ? &cam.format[cam.nFormat - 1] : NULL;
        struct size* sz = fm && fm->nSize ? &fm->size[fm->nSize - 1] : NULL;
        struct control* c = cam.nControl ? &cam.control[cam.nControl - 1] : NULL;
        if (!strcmp(word, "format")) {
            fm = &cam.format[cam.nFormat++];
            memset(fm, 0, sizeof(*fm));
            file[0] = 0;
            /* a FOURCC may end in a space, written '_' */
            sscanf(line, "format %4c %511s", kind, file);
            for (int i = 0; i < 4; i++) {
                fm->fourcc |= (unsigned)(kind[i] == '_' ? ' ' : kind[i]) << (8 * i);
            }
            strcpy(fm->file, file);
        } else if (!strcmp(word, "nosizes") && fm) {
            fm->noSizes = 1;
        } else if (!strcmp(word, "size") && fm) {
            sz = &fm->size[fm->nSize++];
            sz->type = V4L2_FRMSIZE_TYPE_DISCRETE;
            sscanf(line, "size %u %u", &sz->minW, &sz->minH);
            sz->maxW = sz->minW;
            sz->maxH = sz->minH;
            sz->stepW = sz->stepH = 1;
        } else if (!strcmp(word, "sizes") && fm) {
            sz = &fm->size[fm->nSize++];
            sscanf(line, "sizes %31s %u %u %u %u %u %u", cont, &sz->minW, &sz->minH, &sz->maxW, &sz->maxH,
                   &sz->stepW, &sz->stepH);
            sz->type = !strcmp(cont, "stepwise") ? V4L2_FRMSIZE_TYPE_STEPWISE : V4L2_FRMSIZE_TYPE_CONTINUOUS;
        } else if (!strcmp(word, "interval") && sz) {
            struct frac* i = &sz->ival[sz->nIval++];
            sz->ivalType = V4L2_FRMIVAL_TYPE_DISCRETE;
            sscanf(line, "interval %u %u", &i->n, &i->d);
        } else if (!strcmp(word, "intervals") && sz) {
            struct frac* i = sz->ival;
            sscanf(line, "intervals %31s %u %u %u %u %u %u", cont, &i[0].n, &i[0].d, &i[1].n, &i[1].d, &i[2].n,
                   &i[2].d);
            sz->nIval = 1;
            sz->ivalType = !strcmp(cont, "stepwise") ? V4L2_FRMIVAL_TYPE_STEPWISE : V4L2_FRMIVAL_TYPE_CONTINUOUS;
        } else if (!strcmp(word, "control")) {
            c = &cam.control[cam.nControl++];
            memset(c, 0, sizeof(*c));
            sscanf(line, "control %x %u %d %d %d %d %u %d %63s %31s", &c->id, &c->type, &c->min, &c->max, &c->step,
                   &c->def, &c->flags, &c->err, needs, c->name);
            c->value = c->def;
            char* v = strchr(needs, '=');
            if (v) {
                c->needs = strtoul(needs, NULL, 16);
                for (; v && c->nNeed < 4; v = strchr(v + 1, ',')) {
                    c->need[c->nNeed++] = atoi(v + 1);
                }
            }
        } else if (!strcmp(word, "item") && c) {
            c->item[c->nItem++] = atoi(line + 5);
        }
    }
    fclose(f);
    /* What it comes up in: its first format, size and interval. */
    cam.fourcc = cam.format[0].fourcc;
    cam.width = cam.format[0].size[0].maxW;
    cam.height = cam.format[0].size[0].maxH;
    cam.ival = cam.format[0].size[0].nIval ? cam.format[0].size[0].ival[0] : (struct frac){ 1, 30 };
}

/* Lock held. What is plugged in now, 0 for nothing. */
static int plugged(void) {
    char path[512];
    int now = 0;
    FILE* f = fopen(dirPath(path, sizeof(path), "plug"), "re");
    if (f) {
        if (fscanf(f, "%d", &now) != 1) {
            now = cam.plug; /* being written */
        }
        fclose(f);
    }
    if (now != cam.plug) {
        cam.plug = now;
        cam.streamer = NULL;
        if (now) {
            readCamera();
        }
    }
    return now;
}

static struct format* findFormat(unsigned fourcc) {
    for (int i = 0; i < cam.nFormat; i++) {
        if (cam.format[i].fourcc == fourcc) {
            return &cam.format[i];
        }
    }
    return NULL;
}

static struct size* findSize(struct format* f, unsigned w, unsigned h) {
    for (int i = 0; f && i < f->nSize; i++) {
        struct size* s = &f->size[i];
        if (w >= s->minW && w <= s->maxW && h >= s->minH && h <= s->maxH && (w - s->minW) % s->stepW == 0 &&
            (h - s->minH) % s->stepH == 0) {
            return s;
        }
    }
    return NULL;
}

static struct control* findControl(unsigned id) {
    for (int i = 0; i < cam.nControl; i++) {
        if (cam.control[i].id == id) {
            return &cam.control[i];
        }
    }
    return NULL;
}

static int inactive(struct control* c) {
    struct control* m = c->needs ? findControl(c->needs) : NULL;
    if (!m) {
        return 0;
    }
    for (int i = 0; i < c->nNeed; i++) {
        if (m->value == c->need[i]) {
            return 0;
        }
    }
    return 1;
}

static int hasItem(struct control* c, int v) {
    for (int i = 0; i < c->nItem; i++) {
        if (c->item[i] == v) {
            return 1;
        }
    }
    return 0;
}

static unsigned clampStep(unsigned v, unsigned lo, unsigned hi, unsigned step) {
    if (v < lo) {
        v = lo;
    }
    if (v > hi) {
        v = hi;
    }
    return lo + (v - lo) / step * step;
}

static double secs(struct frac f) {
    return f.d ? (double)f.n / f.d : 0;
}

static struct frac nearestInterval(struct size* s, struct frac want) {
    if (!s || !s->nIval) {
        return (struct frac){ 1, 30 };
    }
    if (!want.n || !want.d) {
        return s->ival[0];
    }
    if (s->ivalType != V4L2_FRMIVAL_TYPE_DISCRETE) {
        return secs(want) < secs(s->ival[0]) ? s->ival[0] : secs(want) > secs(s->ival[1]) ? s->ival[1] : want;
    }
    struct frac best = s->ival[0];
    for (int i = 1; i < s->nIval; i++) {
        double a = secs(s->ival[i]) - secs(want), b = secs(best) - secs(want);
        if ((a < 0 ? -a : a) < (b < 0 ? -b : b)) {
            best = s->ival[i];
        }
    }
    return best;
}

static unsigned lineBytes(unsigned fourcc, unsigned w) {
    switch (fourcc) {
    case V4L2_PIX_FMT_YUYV:
    case V4L2_PIX_FMT_UYVY:
    case V4L2_PIX_FMT_Y16:
        return w * 2;
    case V4L2_PIX_FMT_RGB24:
    case V4L2_PIX_FMT_BGR24:
        return w * 3;
    case V4L2_PIX_FMT_GREY:
    case V4L2_PIX_FMT_NV12:
    case V4L2_PIX_FMT_YUV420:
    case V4L2_PIX_FMT_YVU420:
        return w;
    }
    return 0; /* compressed */
}

static size_t imageBytes(unsigned fourcc, unsigned w, unsigned h) {
    size_t line = lineBytes(fourcc, w);
    if (fourcc == V4L2_PIX_FMT_NV12 || fourcc == V4L2_PIX_FMT_YUV420 || fourcc == V4L2_PIX_FMT_YVU420) {
        return line * h * 3 / 2;
    }
    return line ? line * h : (size_t)w * h * 2 + 65536;
}

/* The nearest format there is, as S_FMT and TRY_FMT answer. */
static void nearest(struct v4l2_pix_format* p) {
    struct format* f = findFormat(p->pixelformat);
    if (!f) {
        f = &cam.format[0];
    }
    unsigned bestW = 0, bestH = 0;
    long best = -1;
    for (int i = 0; i < f->nSize; i++) {
        struct size* s = &f->size[i];
        unsigned w = clampStep(p->width, s->minW, s->maxW, s->stepW);
        unsigned h = clampStep(p->height, s->minH, s->maxH, s->stepH);
        long off = labs((long)w - (long)p->width) + labs((long)h - (long)p->height);
        if (best < 0 || off < best) {
            best = off;
            bestW = w;
            bestH = h;
        }
    }
    memset(p, 0, sizeof(*p));
    p->width = bestW;
    p->height = bestH;
    p->pixelformat = f->fourcc;
    p->field = V4L2_FIELD_NONE;
    p->bytesperline = lineBytes(f->fourcc, bestW);
    p->sizeimage = imageBytes(f->fourcc, bestW, bestH);
    p->colorspace = V4L2_COLORSPACE_SRGB;
    p->priv = V4L2_PIX_FMT_PRIV_MAGIC;
    p->ycbcr_enc = V4L2_YCBCR_ENC_601;
}

/* Seven bars, 75% white yellow cyan green magenta red blue, or the file. */
static void drawFrame(struct open* o) {
    unsigned w = cam.width, h = cam.height, f = cam.fourcc;
    struct format* fm = findFormat(f);
    free(o->frame);
    o->frame = calloc(1, o->sizeimage);
    o->frameLen = o->sizeimage;
    if (fm->file[0]) {
        FILE* in = fopen(fm->file, "re");
        o->frameLen = in ? fread(o->frame, 1, o->sizeimage, in) : 0;
        if (in) {
            fclose(in);
        }
        return;
    }
    static const unsigned char on[7][3] = { { 1, 1, 1 }, { 1, 1, 0 }, { 0, 1, 1 }, { 0, 1, 0 },
                                            { 1, 0, 1 }, { 1, 0, 0 }, { 0, 0, 1 } };
    unsigned char* p = o->frame;
    for (unsigned y = 0; y < h; y++) {
        for (unsigned x = 0; x < w; x++) {
            const unsigned char* c = on[x * 7 / w];
            int r = c[0] * 191, g = c[1] * 191, b = c[2] * 191;
            int Y = 16 + (66 * r + 129 * g + 25 * b + 128) / 256;
            int U = 128 + (-38 * r - 74 * g + 112 * b) / 256;
            int V = 128 + (112 * r - 94 * g - 18 * b) / 256;
            size_t at = (size_t)y * w + x;
            size_t half = (size_t)(y / 2) * (w / 2) + x / 2;
            switch (f) {
            case V4L2_PIX_FMT_YUYV:
                p[at * 2] = Y;
                p[at * 2 + 1] = x & 1 ? V : U;
                break;
            case V4L2_PIX_FMT_UYVY:
                p[at * 2 + 1] = Y;
                p[at * 2] = x & 1 ? V : U;
                break;
            case V4L2_PIX_FMT_Y16:
                p[at * 2 + 1] = Y;
                break;
            case V4L2_PIX_FMT_RGB24:
            case V4L2_PIX_FMT_BGR24:
                p[at * 3] = f == V4L2_PIX_FMT_RGB24 ? r : b;
                p[at * 3 + 1] = g;
                p[at * 3 + 2] = f == V4L2_PIX_FMT_RGB24 ? b : r;
                break;
            case V4L2_PIX_FMT_GREY:
                p[at] = Y;
                break;
            case V4L2_PIX_FMT_NV12:
                p[at] = Y;
                p[(size_t)w * h + half * 2] = U;
                p[(size_t)w * h + half * 2 + 1] = V;
                break;
            case V4L2_PIX_FMT_YUV420:
            case V4L2_PIX_FMT_YVU420:
                p[at] = Y;
                p[(size_t)w * h + half] = f == V4L2_PIX_FMT_YUV420 ? U : V;
                p[(size_t)w * h * 5 / 4 + half] = f == V4L2_PIX_FMT_YUV420 ? V : U;
                break;
            }
        }
    }
}

static void wake(struct open* o) {
    eventfd_write(o->fd, 1);
    pthread_cond_broadcast(&filled);
}

/* The camera: a frame every interval until told to stop. */
static void* stream(void* arg) {
    struct open* o = arg;
    struct timespec at;
    clock_gettime(CLOCK_MONOTONIC, &at);
    pthread_mutex_lock(&lock);
    long ns = (long)(secs(cam.ival) * 1e9);
    while (!o->stop) {
        pthread_mutex_unlock(&lock);
        at.tv_nsec += ns;
        at.tv_sec += at.tv_nsec / 1000000000;
        at.tv_nsec %= 1000000000;
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &at, NULL);
        pthread_mutex_lock(&lock);
        if (o->stop) {
            break;
        }
        if (plugged() != o->plug) {
            note("lost");
            wake(o); /* DQBUF finds it gone */
            break;
        }
        if (flag("stall")) {
            continue;
        }
        o->sequence++;
        if (!o->nQueue) {
            continue; /* dropped */
        }
        int i = o->queue[0];
        memmove(o->queue, o->queue + 1, --o->nQueue * sizeof(int));
        if (pwrite(o->memfd, o->frame, o->frameLen, i * o->span) < 0) {
        }
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        o->buf[i].timestamp.tv_sec = now.tv_sec;
        o->buf[i].timestamp.tv_usec = now.tv_nsec / 1000;
        o->buf[i].sequence = o->sequence - 1;
        o->buf[i].bytesused = o->frameLen;
        o->state[i] = 2;
        o->done[o->nDone++] = i;
        wake(o);
    }
    pthread_mutex_unlock(&lock);
    return NULL;
}

/* Lock held; let go of while the thread ends. */
static void streamOff(struct open* o) {
    if (o->streaming) {
        o->streaming = 0;
        o->stop = 1;
        pthread_mutex_unlock(&lock);
        pthread_join(o->thread, NULL);
        pthread_mutex_lock(&lock);
        note("streamoff");
    }
    eventfd_t n;
    while (o->fd >= 0 && eventfd_read(o->fd, &n) == 0) {
    }
    o->nQueue = o->nDone = 0;
    memset(o->state, 0, sizeof(o->state));
    pthread_cond_broadcast(&filled);
}

static void freeBuffers(struct open* o) {
    streamOff(o);
    if (o->memfd >= 0) {
        realClose(o->memfd);
        o->memfd = -1;
    }
    o->nBuf = 0;
    if (cam.streamer == o) {
        cam.streamer = NULL;
    }
}

static int fail(int e) {
    errno = e;
    return -1;
}

static int busy(struct open* o) {
    return flag("busy") || (cam.streamer && cam.streamer != o);
}

static int setControl(struct v4l2_control* a) {
    struct control* c = findControl(a->id);
    int e = 0, v = a->value;
    if (!c || (c->flags & V4L2_CTRL_FLAG_DISABLED)) {
        e = EINVAL;
    } else if ((c->flags & V4L2_CTRL_FLAG_READ_ONLY) || inactive(c)) {
        e = EACCES;
    } else if (c->type == V4L2_CTRL_TYPE_MENU && (v < c->min || v > c->max)) {
        e = ERANGE;
    } else if (c->type == V4L2_CTRL_TYPE_MENU && !hasItem(c, v)) {
        e = EINVAL;
    } else if (c->err) {
        e = c->err;
    }
    if (e) {
        note("control %s %d errno %d", c ? c->name : "?", v, e);
        return fail(e);
    }
    if (c->type == V4L2_CTRL_TYPE_BOOLEAN) {
        v = !!v;
    } else if (c->type == V4L2_CTRL_TYPE_INTEGER) {
        v = v < c->min ? c->min : v > c->max ? c->max : v;
    }
    note("control %s %d", c->name, a->value);
    a->value = c->value = v;
    return 0;
}

static int queryControl(struct v4l2_queryctrl* q) {
    struct control* c = NULL;
    if (q->id & V4L2_CTRL_FLAG_NEXT_CTRL) {
        unsigned after = q->id & V4L2_CTRL_ID_MASK;
        for (int i = 0; i < cam.nControl; i++) {
            if (cam.control[i].id > after && (!c || cam.control[i].id < c->id)) {
                c = &cam.control[i];
            }
        }
    } else {
        c = findControl(q->id);
    }
    if (!c) {
        return fail(EINVAL);
    }
    memset(q, 0, sizeof(*q));
    q->id = c->id;
    q->type = c->type;
    snprintf((char*)q->name, sizeof(q->name), "%s", c->name);
    q->minimum = c->min;
    q->maximum = c->max;
    q->step = c->step;
    q->default_value = c->def;
    q->flags = c->flags | (inactive(c) ? V4L2_CTRL_FLAG_INACTIVE : 0);
    return 0;
}

static int dequeue(struct open* o, struct v4l2_buffer* b) {
    while (!o->nDone) {
        if (plugged() != o->plug) {
            return fail(ENODEV);
        }
        if (!o->streaming) {
            return fail(EINVAL);
        }
        if (o->flags & O_NONBLOCK) {
            return fail(EAGAIN);
        }
        pthread_cond_wait(&filled, &lock);
    }
    int i = o->done[0];
    memmove(o->done, o->done + 1, --o->nDone * sizeof(int));
    eventfd_t n;
    eventfd_read(o->fd, &n);
    o->state[i] = 0;
    *b = o->buf[i];
    b->flags = V4L2_BUF_FLAG_TIMESTAMP_MONOTONIC | V4L2_BUF_FLAG_MAPPED;
    return 0;
}

static int camIoctl(struct open* o, unsigned req, void* arg) {
    char s[5];
    if (plugged() != o->plug) {
        return fail(ENODEV);
    }
    switch (req) {
    case VIDIOC_QUERYCAP: {
        struct v4l2_capability* c = arg;
        memset(c, 0, sizeof(*c));
        strcpy((char*)c->driver, "uvcvideo");
        strcpy((char*)c->card, "Fake Camera");
        strcpy((char*)c->bus_info, "usb-fake-1");
        c->version = 6 << 16;
        c->device_caps = V4L2_CAP_VIDEO_CAPTURE | V4L2_CAP_STREAMING;
        c->capabilities = c->device_caps | V4L2_CAP_DEVICE_CAPS;
        return 0;
    }
    case VIDIOC_ENUM_FMT: {
        struct v4l2_fmtdesc* d = arg;
        unsigned i = d->index;
        if (d->type != V4L2_BUF_TYPE_VIDEO_CAPTURE || i >= (unsigned)cam.nFormat) {
            return fail(EINVAL);
        }
        memset(d, 0, sizeof(*d));
        d->index = i;
        d->type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
        d->pixelformat = cam.format[i].fourcc;
        d->flags = lineBytes(d->pixelformat, 2) ? 0 : V4L2_FMT_FLAG_COMPRESSED;
        cc(d->pixelformat, (char*)d->description);
        return 0;
    }
    case VIDIOC_ENUM_FRAMESIZES: {
        struct v4l2_frmsizeenum* e = arg;
        struct format* f = findFormat(e->pixel_format);
        if (f && f->noSizes) {
            return fail(ENOTTY);
        }
        if (!f || e->index >= (unsigned)f->nSize) {
            return fail(EINVAL);
        }
        struct size* z = &f->size[e->index];
        e->type = z->type;
        if (z->type == V4L2_FRMSIZE_TYPE_DISCRETE) {
            e->discrete.width = z->minW;
            e->discrete.height = z->minH;
        } else {
            e->stepwise.min_width = z->minW;
            e->stepwise.max_width = z->maxW;
            e->stepwise.step_width = z->stepW;
            e->stepwise.min_height = z->minH;
            e->stepwise.max_height = z->maxH;
            e->stepwise.step_height = z->stepH;
        }
        return 0;
    }
    case VIDIOC_ENUM_FRAMEINTERVALS: {
        struct v4l2_frmivalenum* e = arg;
        struct size* z = findSize(findFormat(e->pixel_format), e->width, e->height);
        if (!z || e->index >= (unsigned)z->nIval) {
            return fail(EINVAL);
        }
        e->type = z->ivalType;
        if (z->ivalType == V4L2_FRMIVAL_TYPE_DISCRETE) {
            e->discrete.numerator = z->ival[e->index].n;
            e->discrete.denominator = z->ival[e->index].d;
        } else {
            e->stepwise.min = (struct v4l2_fract){ z->ival[0].n, z->ival[0].d };
            e->stepwise.max = (struct v4l2_fract){ z->ival[1].n, z->ival[1].d };
            e->stepwise.step = (struct v4l2_fract){ z->ival[2].n, z->ival[2].d };
        }
        return 0;
    }
    case VIDIOC_G_FMT:
    case VIDIOC_TRY_FMT:
    case VIDIOC_S_FMT: {
        struct v4l2_format* f = arg;
        if (f->type != V4L2_BUF_TYPE_VIDEO_CAPTURE) {
            return fail(EINVAL);
        }
        if (req == VIDIOC_G_FMT) {
            f->fmt.pix.pixelformat = cam.fourcc;
            f->fmt.pix.width = cam.width;
            f->fmt.pix.height = cam.height;
        }
        if (req == VIDIOC_S_FMT && (busy(o) || o->nBuf)) {
            note("busy format");
            return fail(EBUSY);
        }
        nearest(&f->fmt.pix);
        if (req == VIDIOC_S_FMT) {
            cam.fourcc = f->fmt.pix.pixelformat;
            cam.width = f->fmt.pix.width;
            cam.height = f->fmt.pix.height;
            cam.ival = nearestInterval(findSize(findFormat(cam.fourcc), cam.width, cam.height), (struct frac){ 0, 0 });
            note("format %s %ux%u", cc(cam.fourcc, s), cam.width, cam.height);
        }
        return 0;
    }
    case VIDIOC_G_PARM:
    case VIDIOC_S_PARM: {
        struct v4l2_streamparm* p = arg;
        if (p->type != V4L2_BUF_TYPE_VIDEO_CAPTURE) {
            return fail(EINVAL);
        }
        struct v4l2_fract want = p->parm.capture.timeperframe;
        if (req == VIDIOC_S_PARM) {
            if (busy(o) || o->streaming) {
                return fail(EBUSY);
            }
            cam.ival = nearestInterval(findSize(findFormat(cam.fourcc), cam.width, cam.height),
                                       (struct frac){ want.numerator, want.denominator });
            note("interval %u/%u", cam.ival.n, cam.ival.d);
        }
        memset(&p->parm, 0, sizeof(p->parm));
        p->parm.capture.capability = V4L2_CAP_TIMEPERFRAME;
        p->parm.capture.timeperframe = (struct v4l2_fract){ cam.ival.n, cam.ival.d };
        return 0;
    }
    case VIDIOC_ENUMINPUT: {
        struct v4l2_input* i = arg;
        if (i->index != 0) {
            return fail(EINVAL);
        }
        memset(i, 0, sizeof(*i));
        strcpy((char*)i->name, "Camera 1");
        i->type = V4L2_INPUT_TYPE_CAMERA;
        return 0;
    }
    case VIDIOC_G_INPUT:
        *(int*)arg = 0;
        return 0;
    case VIDIOC_S_INPUT:
        return *(int*)arg == 0 ? 0 : fail(EINVAL);
    case VIDIOC_QUERYCTRL:
        return queryControl(arg);
    case VIDIOC_QUERYMENU: {
        struct v4l2_querymenu* m = arg;
        struct control* c = findControl(m->id);
        if (!c || c->type != V4L2_CTRL_TYPE_MENU || !hasItem(c, m->index)) {
            return fail(EINVAL);
        }
        snprintf((char*)m->name, sizeof(m->name), "Item %u", m->index);
        m->reserved = 0;
        return 0;
    }
    case VIDIOC_G_CTRL: {
        struct v4l2_control* a = arg;
        struct control* c = findControl(a->id);
        if (!c || (c->flags & V4L2_CTRL_FLAG_DISABLED)) {
            return fail(EINVAL);
        }
        a->value = c->value;
        return 0;
    }
    case VIDIOC_S_CTRL:
        return setControl(arg);
    case VIDIOC_REQBUFS: {
        struct v4l2_requestbuffers* r = arg;
        if (r->type != V4L2_BUF_TYPE_VIDEO_CAPTURE || r->memory != V4L2_MEMORY_MMAP) {
            return fail(EINVAL);
        }
        if (busy(o)) {
            note("busy buffers");
            return fail(EBUSY);
        }
        if (o->streaming) {
            return fail(EBUSY);
        }
        freeBuffers(o);
        r->capabilities = V4L2_BUF_CAP_SUPPORTS_MMAP;
        if (!r->count) {
            return 0;
        }
        o->nBuf = r->count = r->count < 2 ? 2 : r->count > MAXBUF ? MAXBUF : r->count;
        o->sizeimage = imageBytes(cam.fourcc, cam.width, cam.height);
        size_t page = sysconf(_SC_PAGESIZE);
        o->span = (o->sizeimage + page - 1) / page * page;
        o->memfd = memfd_create("fakev4l2", MFD_CLOEXEC);
        if (o->memfd < 0 || ftruncate(o->memfd, o->span * o->nBuf) != 0) {
            return fail(ENOMEM);
        }
        for (int i = 0; i < o->nBuf; i++) {
            struct v4l2_buffer* b = &o->buf[i];
            memset(b, 0, sizeof(*b));
            b->index = i;
            b->type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
            b->memory = V4L2_MEMORY_MMAP;
            b->field = V4L2_FIELD_NONE;
            b->length = o->sizeimage;
            b->m.offset = i * o->span;
        }
        cam.streamer = o;
        return 0;
    }
    case VIDIOC_QUERYBUF:
    case VIDIOC_QBUF: {
        struct v4l2_buffer* b = arg;
        unsigned i = b->index;
        if (b->type != V4L2_BUF_TYPE_VIDEO_CAPTURE || i >= (unsigned)o->nBuf) {
            return fail(EINVAL);
        }
        if (req == VIDIOC_QBUF) {
            if (b->memory != V4L2_MEMORY_MMAP || o->state[i]) {
                return fail(EINVAL);
            }
            o->state[i] = 1;
            o->queue[o->nQueue++] = i;
        }
        *b = o->buf[i];
        b->flags = V4L2_BUF_FLAG_TIMESTAMP_MONOTONIC | V4L2_BUF_FLAG_MAPPED |
                   (o->state[i] == 1 ? V4L2_BUF_FLAG_QUEUED : o->state[i] == 2 ? V4L2_BUF_FLAG_DONE : 0);
        return 0;
    }
    case VIDIOC_DQBUF: {
        struct v4l2_buffer* b = arg;
        if (b->type != V4L2_BUF_TYPE_VIDEO_CAPTURE || b->memory != V4L2_MEMORY_MMAP || !o->nBuf) {
            return fail(EINVAL);
        }
        return dequeue(o, b);
    }
    case VIDIOC_STREAMON:
        if (*(int*)arg != V4L2_BUF_TYPE_VIDEO_CAPTURE || !o->nBuf) {
            return fail(EINVAL);
        }
        if (busy(o)) {
            note("busy streamon");
            return fail(EBUSY);
        }
        if (!o->streaming) {
            drawFrame(o);
            o->stop = 0;
            o->sequence = 0;
            if (pthread_create(&o->thread, NULL, stream, o) != 0) {
                return fail(ENOMEM);
            }
            o->streaming = 1;
            note("streamon %s %ux%u %u/%u", cc(cam.fourcc, s), cam.width, cam.height, cam.ival.n, cam.ival.d);
        }
        return 0;
    case VIDIOC_STREAMOFF:
        if (*(int*)arg != V4L2_BUF_TYPE_VIDEO_CAPTURE) {
            return fail(EINVAL);
        }
        streamOff(o);
        return 0;
    }
    return fail(ENOTTY);
}

static int isNode(const char* path) {
    const char* node = getenv("FAKEV4L2_DEVICE");
    return node && path && getenv("FAKEV4L2_DIR") && strcmp(path, node) == 0;
}

static int openNode(int flags) {
    reals();
    pthread_mutex_lock(&lock);
    int plug = plugged(), fd = -1;
    if (!plug) {
        note("open errno %d", ENOENT);
        errno = ENOENT;
    } else {
        fd = eventfd(0, EFD_SEMAPHORE | EFD_NONBLOCK | (flags & O_CLOEXEC ? EFD_CLOEXEC : 0));
        if (fd >= MAXFD) {
            realClose(fd);
            fd = -1;
            errno = EMFILE;
        }
        if (fd >= 0) {
            struct open* o = calloc(1, sizeof(*o));
            o->refs = 1;
            o->plug = plug;
            o->flags = flags;
            o->fd = fd;
            o->memfd = -1;
            opens[fd] = o;
            note("open");
        }
    }
    int e = errno;
    pthread_mutex_unlock(&lock);
    errno = e;
    return fd;
}

#define OPEN_WRAPPER(name)                              \
    int name(const char* path, int flags, ...) {        \
        static int (*real)(const char*, int, ...);      \
        if (!real)                                      \
            real = dlsym(RTLD_NEXT, #name);             \
        int mode = 0;                                   \
        if (flags & (O_CREAT | O_TMPFILE)) {            \
            va_list ap;                                 \
            va_start(ap, flags);                        \
            mode = va_arg(ap, int);                     \
            va_end(ap);                                 \
        }                                               \
        return isNode(path) ? openNode(flags) : real(path, flags, mode); \
    }
OPEN_WRAPPER(open)
OPEN_WRAPPER(open64)

/* Lock held. */
static struct open* at(int fd) {
    return fd >= 0 && fd < MAXFD ? opens[fd] : NULL;
}

int close(int fd) {
    reals();
    if (fd < 0 || fd >= MAXFD || !__atomic_load_n(&opens[fd], __ATOMIC_ACQUIRE)) {
        return realClose(fd);
    }
    pthread_mutex_lock(&lock);
    struct open* o = at(fd);
    opens[fd] = NULL;
    if (o && --o->refs == 0) {
        freeBuffers(o);
        note("close");
        free(o->frame);
        free(o);
    } else if (o && o->fd == fd) {
        /* another copy keeps the open: signal through that one */
        for (int i = 0; i < MAXFD; i++) {
            if (opens[i] == o) {
                o->fd = i;
                break;
            }
        }
    }
    pthread_mutex_unlock(&lock);
    return realClose(fd);
}

int dup(int fd) {
    static int (*real)(int);
    if (!real)
        real = dlsym(RTLD_NEXT, "dup");
    int copy = real(fd);
    if (copy >= 0 && copy < MAXFD && fd >= 0 && fd < MAXFD && __atomic_load_n(&opens[fd], __ATOMIC_ACQUIRE)) {
        pthread_mutex_lock(&lock);
        opens[copy] = opens[fd];
        opens[copy]->refs++;
        pthread_mutex_unlock(&lock);
    }
    return copy;
}

int ioctl(int fd, unsigned long req, ...) {
    static int (*real)(int, unsigned long, ...);
    if (!real)
        real = dlsym(RTLD_NEXT, "ioctl");
    va_list ap;
    va_start(ap, req);
    void* arg = va_arg(ap, void*);
    va_end(ap);
    if (fd < 0 || fd >= MAXFD || !__atomic_load_n(&opens[fd], __ATOMIC_ACQUIRE)) {
        return real(fd, req, arg);
    }
    pthread_mutex_lock(&lock);
    int r = opens[fd] ? camIoctl(opens[fd], (unsigned)req, arg) : fail(EBADF);
    int e = errno;
    pthread_mutex_unlock(&lock);
    errno = e;
    return r;
}

static void* mapBuffer(void* (*real)(void*, size_t, int, int, int, off_t), void* addr, size_t len, int prot,
                       int flags, int fd, off_t off) {
    if (fd < 0 || fd >= MAXFD || !__atomic_load_n(&opens[fd], __ATOMIC_ACQUIRE)) {
        return real(addr, len, prot, flags, fd, off);
    }
    pthread_mutex_lock(&lock);
    struct open* o = at(fd);
    void* p = MAP_FAILED;
    if (o && o->nBuf && off % o->span == 0 && off / o->span < (size_t)o->nBuf && len <= o->span) {
        p = real(addr, len, prot, flags, o->memfd, off);
    } else {
        errno = EINVAL;
    }
    pthread_mutex_unlock(&lock);
    return p;
}

#define MMAP_WRAPPER(name)                                                               \
    void* name(void* addr, size_t len, int prot, int flags, int fd, off_t off) {         \
        static void* (*real)(void*, size_t, int, int, int, off_t);                       \
        if (!real)                                                                       \
            real = dlsym(RTLD_NEXT, #name);                                              \
        return mapBuffer(real, addr, len, prot, flags, fd, off);                         \
    }
MMAP_WRAPPER(mmap)
MMAP_WRAPPER(mmap64)

static int statNode(struct stat* st) {
    pthread_mutex_lock(&lock);
    int there = plugged();
    pthread_mutex_unlock(&lock);
    if (!there) {
        return fail(ENOENT);
    }
    memset(st, 0, sizeof(*st));
    st->st_mode = S_IFCHR | 0660;
    st->st_nlink = 1;
    st->st_rdev = makedev(81, 190);
    return 0;
}

int stat(const char* path, struct stat* st) {
    static int (*real)(const char*, struct stat*);
    if (!real)
        real = dlsym(RTLD_NEXT, "stat");
    return isNode(path) ? statNode(st) : real(path, st);
}

int stat64(const char* path, struct stat64* st) {
    static int (*real)(const char*, struct stat64*);
    if (!real)
        real = dlsym(RTLD_NEXT, "stat64");
    return isNode(path) ? statNode((struct stat*)st) : real(path, st);
}
