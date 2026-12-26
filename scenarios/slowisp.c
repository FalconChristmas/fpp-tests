/* slowisp: a GStreamer tracer that makes a few frames in a row late, as a Pi 5
 * busy with something else does: it sleeps as the ISP (pispconvert) hands them
 * on, so they reach the display feed after their time.
 *
 * SLOWISP is "<first> <count> <ms>": frames first to first+count-1 out of the
 * ISP (1 is the first) are each held up by that long.  Each one appends
 * "slow <n>" to SLOWISP_LOG.
 *
 *   GST_TRACERS=slowisp GST_PLUGIN_PATH=<dir holding libgstslowisp.so>
 */
#define PACKAGE "fpp-tests"
#include <gst/gst.h>
#include <gst/gsttracer.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define GST_TYPE_SLOW_ISP (gst_slow_isp_get_type())
G_DECLARE_FINAL_TYPE(GstSlowIsp, gst_slow_isp, GST, SLOW_ISP, GstTracer)

struct _GstSlowIsp {
    GstTracer parent;
    int first, count, ms;
    gint frames;
};

G_DEFINE_TYPE(GstSlowIsp, gst_slow_isp, GST_TYPE_TRACER)

static gboolean from_isp(GstPad* pad) {
    GstElement* el = gst_pad_get_parent_element(pad);
    if (!el) {
        return FALSE;
    }
    GstElementFactory* f = gst_element_get_factory(el);
    gboolean isp = f && !strcmp(gst_plugin_feature_get_name(GST_PLUGIN_FEATURE(f)), "pispconvert");
    gst_object_unref(el);
    return isp;
}

static void on_push(GObject* obj, GstClockTime ts, GstPad* pad, GstBuffer* buf) {
    GstSlowIsp* self = GST_SLOW_ISP(obj);
    if (!from_isp(pad)) {
        return;
    }
    int n = g_atomic_int_add(&self->frames, 1) + 1;
    if (n < self->first || n >= self->first + self->count) {
        return;
    }
    const char* path = getenv("SLOWISP_LOG");
    FILE* f = path ? fopen(path, "a") : NULL;
    if (f) {
        fprintf(f, "slow %d\n", n);
        fclose(f);
    }
    g_usleep(self->ms * 1000);
}

static void gst_slow_isp_init(GstSlowIsp* self) {
    const char* spec = getenv("SLOWISP");
    if (spec && sscanf(spec, "%d %d %d", &self->first, &self->count, &self->ms) == 3) {
        gst_tracing_register_hook(GST_TRACER(self), "pad-push-pre", G_CALLBACK(on_push));
    }
}

static void gst_slow_isp_class_init(GstSlowIspClass* klass) {
}

static gboolean plugin_init(GstPlugin* plugin) {
    return gst_tracer_register(plugin, "slowisp", GST_TYPE_SLOW_ISP);
}

GST_PLUGIN_DEFINE(GST_VERSION_MAJOR, GST_VERSION_MINOR, slowisp, "fpp-tests late ISP frames",
                  plugin_init, "1.0", "LGPL", "fpp-tests", "https://github.com/FalconChristmas/fpp")
