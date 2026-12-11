/* heldframes: a GStreamer tracer that follows each frame from the Pi 5 ISP
 * (pispconvert) to the display (kmssink), and reports one whose bytes changed
 * on the way or while the display still held it.
 *
 * A frame is checksummed as pispconvert pushes it, the sum kept on its memory.
 * When it reaches a kmssink it is checked against that sum: a frame written
 * over while it waited in a queue arrives with other bytes.  A display scans
 * a frame out of its buffer for as long as it shows it, and the frame before
 * it stays held until the flip to the next completes, so the last
 * HELDFRAMES_HOLD frames (default 2) each kmssink was given are checked again
 * as every new one arrives: one that changed there was written over on the
 * screen, a torn picture.  Each such frame appends "torn" to HELDFRAMES_LOG
 * (once per frame); "checked <n>" is appended every 60 frames that reached a
 * display with a sum, and "isp <n>" every 60 frames out of the ISP.
 *
 * The sum samples 256 spots of 8 bytes across the frame's first memory, so a
 * frame written over in part (the ISP's tiles) is caught too.  At a display
 * the frame stays mapped while it is held, so each check after the first is
 * a few hundred reads.
 *
 *   GST_TRACERS=heldframes GST_PLUGIN_PATH=<dir holding libgstheldframes.so>
 */
#define PACKAGE "fpp-tests"
#include <gst/gst.h>
#include <gst/gsttracer.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_HOLD 8
#define SPOTS 256

typedef struct {
    GstBuffer* buf;
    GstMapInfo map;
    gboolean mapped;
    guint64* sum; /* the one on the memory */
} Held;

typedef struct {
    GstPad* pad; /* the kmssink's sink pad, not reffed: only compared */
    Held held[MAX_HOLD];
    int n;
} Sink;

#define GST_TYPE_HELD_FRAMES (gst_held_frames_get_type())
G_DECLARE_FINAL_TYPE(GstHeldFrames, gst_held_frames, GST, HELD_FRAMES, GstTracer)

struct _GstHeldFrames {
    GstTracer parent;
    GMutex lock;
    Sink sinks[4];
    int nsinks;
    int hold;
    guint64 checked, isp;
};

G_DEFINE_TYPE(GstHeldFrames, gst_held_frames, GST_TYPE_TRACER)

static GQuark sum_quark(void) {
    return g_quark_from_static_string("fpp-tests-heldframes-sum");
}

static void note(const char* what, guint64 n) {
    const char* path = getenv("HELDFRAMES_LOG");
    FILE* f = path ? fopen(path, "a") : NULL;
    if (f) {
        if (n) {
            fprintf(f, "%s %" G_GUINT64_FORMAT "\n", what, n);
        } else {
            fprintf(f, "%s\n", what);
        }
        fclose(f);
    }
}

static guint64 checksum(const guint8* data, gsize size) {
    guint64 sum = 1469598103934665603ULL;
    if (size >= 8) {
        for (gsize i = 0; i < SPOTS; i++) {
            gsize at = (size - 8) * i / (SPOTS - 1);
            for (int b = 0; b < 8; b++) {
                sum = (sum ^ data[at + b]) * 1099511628211ULL;
            }
        }
    }
    return sum;
}

static const char* factory_of(GstPad* pad) {
    GstElement* el = pad ? gst_pad_get_parent_element(pad) : NULL;
    if (!el) {
        return "";
    }
    GstElementFactory* f = gst_element_get_factory(el);
    const char* name = f ? gst_plugin_feature_get_name(GST_PLUGIN_FEATURE(f)) : "";
    gst_object_unref(el);
    return name; /* the factory outlives the element */
}

/* Out of the ISP: sum the frame, and keep the sum on its memory. */
static void from_isp(GstHeldFrames* self, GstBuffer* buf) {
    GstMemory* mem = gst_buffer_n_memory(buf) ? gst_buffer_peek_memory(buf, 0) : NULL;
    GstMapInfo map;
    if (!mem || !gst_memory_map(mem, &map, GST_MAP_READ)) {
        return;
    }
    guint64* sum = g_new(guint64, 1);
    *sum = checksum(map.data, map.size);
    gst_memory_unmap(mem, &map);
    gst_mini_object_set_qdata(GST_MINI_OBJECT(mem), sum_quark(), sum, g_free);
    g_mutex_lock(&self->lock);
    if (++self->isp % 60 == 0) {
        note("isp", self->isp);
    }
    g_mutex_unlock(&self->lock);
}

static void release(Held* h) {
    if (h->mapped) {
        gst_memory_unmap(h->map.memory, &h->map);
    }
    gst_buffer_unref(h->buf);
}

static void check(Held* h) {
    guint64 now = h->mapped ? checksum(h->map.data, h->map.size) : *h->sum;
    if (now != *h->sum) {
        note("torn", 0);
        *h->sum = now; /* each frame once */
    }
}

/* At a display: check the frame, and the ones it still holds. */
static void to_display(GstHeldFrames* self, GstPad* peer, GstBuffer* buf) {
    GstMemory* mem = gst_buffer_n_memory(buf) ? gst_buffer_peek_memory(buf, 0) : NULL;
    guint64* sum = mem ? gst_mini_object_get_qdata(GST_MINI_OBJECT(mem), sum_quark()) : NULL;
    if (!sum) {
        return; /* not a frame from the ISP */
    }
    Held old = { NULL };
    g_mutex_lock(&self->lock);
    Sink* s = NULL;
    for (int i = 0; i < self->nsinks; i++) {
        if (self->sinks[i].pad == peer) {
            s = &self->sinks[i];
        }
    }
    if (!s && self->nsinks < 4) {
        s = &self->sinks[self->nsinks++];
        s->pad = peer;
        s->n = 0;
    }
    if (s) {
        for (int i = 0; i < s->n; i++) {
            check(&s->held[i]);
        }
        if (s->n == self->hold) {
            old = s->held[0]; /* released below, outside the lock */
            memmove(&s->held[0], &s->held[1], sizeof(Held) * (s->n - 1));
            s->n--;
        }
        Held* h = &s->held[s->n++];
        h->buf = gst_buffer_ref(buf);
        h->mapped = gst_memory_map(mem, &h->map, GST_MAP_READ);
        h->sum = sum;
        check(h);
        if (++self->checked % 60 == 0) {
            note("checked", self->checked);
        }
    }
    g_mutex_unlock(&self->lock);
    if (old.buf) {
        release(&old);
    }
}

static void on_push(GObject* obj, GstClockTime ts, GstPad* pad, GstBuffer* buf) {
    GstHeldFrames* self = GST_HELD_FRAMES(obj);
    if (!strcmp(factory_of(pad), "pispconvert")) {
        from_isp(self, buf);
        return;
    }
    GstPad* peer = gst_pad_get_peer(pad);
    if (peer) {
        if (!strcmp(factory_of(peer), "kmssink")) {
            to_display(self, peer, buf);
        }
        gst_object_unref(peer);
    }
}

static void gst_held_frames_init(GstHeldFrames* self) {
    g_mutex_init(&self->lock);
    const char* hold = getenv("HELDFRAMES_HOLD");
    self->hold = hold ? atoi(hold) : 2;
    if (self->hold < 1 || self->hold > MAX_HOLD) {
        self->hold = 2;
    }
    gst_tracing_register_hook(GST_TRACER(self), "pad-push-pre", G_CALLBACK(on_push));
}

static void gst_held_frames_class_init(GstHeldFramesClass* klass) {
}

static gboolean plugin_init(GstPlugin* plugin) {
    return gst_tracer_register(plugin, "heldframes", GST_TYPE_HELD_FRAMES);
}

GST_PLUGIN_DEFINE(GST_VERSION_MAJOR, GST_VERSION_MINOR, heldframes, "fpp-tests ISP-to-display frame checker",
                  plugin_init, "1.0", "LGPL", "fpp-tests", "https://github.com/FalconChristmas/fpp")
