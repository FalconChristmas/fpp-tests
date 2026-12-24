/* fakedmadec: a GStreamer plugin whose VP8 decoder chooses the form of its
 * output the way a Pi 4's V4L2 H.264 decoder does.  When its first caps
 * arrive it asks downstream what it takes, and unless the answer puts system
 * memory first it hands out DMABuf frames (DMA_DRM, drm-format YU12; here
 * memfds).  Inside decodebin, before decodebin has exposed the decoder's pad,
 * nothing is linked downstream, and the answer is whatever decodebin's
 * "autoplug-query" makes of it.
 *
 * The real decoder asks again once it has been linked and the converter
 * after it objects, and goes over to system memory -- when that comes before
 * its first frame.  Whether it does is a race (an ffmpeg-made H.264 file on a
 * Pi 4 loses it 8 times in 10).  This one never asks again, so a wrong first
 * answer fails every time: "not-negotiated", as the real one does when it
 * loses.
 *
 * Inside, it is the real vp8dec, its I420 frames copied into memfd dmabufs
 * when it has chosen DMABuf.  Ranked above vp8dec, so decodebin picks it;
 * filed as a hardware decoder, as the V4L2 ones are.  Each choice appends
 * "dmabuf" or "system" to FAKEDMADEC_LOG, if set.
 *
 * With FAKEDMADEC_PLAIN=1 it always hands out what most such decoders do:
 * ordinary video/x-raw caps, over DMABuf memory, the same few buffers of its
 * own time after time.
 */
#define _GNU_SOURCE
#define PACKAGE "fpp-tests"
#include <gst/allocators/gstdmabuf.h>
#include <gst/gst.h>
#include <gst/video/video.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define GST_TYPE_FAKE_DMA_DEC (gst_fake_dma_dec_get_type())
G_DECLARE_FINAL_TYPE(GstFakeDmaDec, gst_fake_dma_dec, GST, FAKE_DMA_DEC, GstBin)

struct _GstFakeDmaDec {
    GstBin parent;
    GstAllocator* dmabuf;
    GstPad* src;
    gboolean decided;
    gboolean use_dmabuf;
    GstMemory* pool[8];  /* FAKEDMADEC_PLAIN */
    guint next;
};

G_DEFINE_TYPE(GstFakeDmaDec, gst_fake_dma_dec, GST_TYPE_BIN)

static GstStaticPadTemplate sink_template =
    GST_STATIC_PAD_TEMPLATE("sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_STATIC_CAPS("video/x-vp8"));
/* DMABuf first, as v4l2h264dec's template has it. */
static GstStaticPadTemplate src_template = GST_STATIC_PAD_TEMPLATE(
    "src", GST_PAD_SRC, GST_PAD_ALWAYS,
    GST_STATIC_CAPS("video/x-raw(memory:DMABuf), format=(string)DMA_DRM, drm-format=(string)YU12; "
                    "video/x-raw, format=(string)I420"));

static void note(const char* what) {
    const char* log = getenv("FAKEDMADEC_LOG");
    FILE* f = log ? fopen(log, "a") : NULL;
    if (f) {
        fprintf(f, "%s\n", what);
        fclose(f);
    }
}

/* What the real decoder does: intersect what downstream says it takes with
 * its own template, and take the first.  No answer (or ANY) leaves the
 * template's own order, DMABuf first. */
static gboolean choose_dmabuf(GstFakeDmaDec* self) {
    GstCaps* tmpl = gst_static_pad_template_get_caps(&src_template);
    GstCaps* peer = gst_pad_peer_query_caps(self->src, tmpl);
    gboolean dmabuf = TRUE;
    if (peer && !gst_caps_is_empty(peer) && !gst_caps_is_any(peer)) {
        GstCaps* both = gst_caps_intersect_full(peer, tmpl, GST_CAPS_INTERSECT_FIRST);
        if (!gst_caps_is_empty(both)) {
            GstCapsFeatures* f = gst_caps_get_features(both, 0);
            dmabuf = f && gst_caps_features_contains(f, GST_CAPS_FEATURE_MEMORY_DMABUF);
        }
        gst_caps_unref(both);
    }
    if (peer) {
        gst_caps_unref(peer);
    }
    gst_caps_unref(tmpl);
    return dmabuf;
}

static gboolean plain(void) {
    const char* p = getenv("FAKEDMADEC_PLAIN");
    return p && !strcmp(p, "1");
}

static GstBuffer* to_dmabuf(GstFakeDmaDec* self, GstBuffer* in) {
    gsize size = gst_buffer_get_size(in);
    GstMemory** slot = &self->pool[self->next++ % G_N_ELEMENTS(self->pool)];
    if (plain() && *slot && gst_memory_get_sizes(*slot, NULL, NULL) == size) {
        GstMapInfo map;
        if (gst_memory_map(*slot, &map, GST_MAP_WRITE)) {
            gst_buffer_extract(in, 0, map.data, size);
            gst_memory_unmap(*slot, &map);
        }
        GstBuffer* again = gst_buffer_new();
        gst_buffer_append_memory(again, gst_memory_ref(*slot));
        gst_buffer_copy_into(again, in, (GstBufferCopyFlags)(GST_BUFFER_COPY_FLAGS | GST_BUFFER_COPY_TIMESTAMPS), 0, -1);
        return again;
    }
    int fd = memfd_create("fakedmadec", MFD_CLOEXEC);
    if (fd < 0 || ftruncate(fd, size) < 0) {
        if (fd >= 0) {
            close(fd);
        }
        return NULL;
    }
    guint8* dst = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (dst == MAP_FAILED) {
        close(fd);
        return NULL;
    }
    gst_buffer_extract(in, 0, dst, size);
    munmap(dst, size);
    GstBuffer* out = gst_buffer_new();
    GstMemory* mem = gst_dmabuf_allocator_alloc(self->dmabuf, fd, size);
    if (plain()) {
        if (*slot) {
            gst_memory_unref(*slot);
        }
        *slot = gst_memory_ref(mem);
    }
    gst_buffer_append_memory(out, mem);
    gst_buffer_copy_into(out, in, (GstBufferCopyFlags)(GST_BUFFER_COPY_FLAGS | GST_BUFFER_COPY_TIMESTAMPS), 0, -1);
    return out;
}

static GstPadProbeReturn on_output(GstPad* pad, GstPadProbeInfo* info, gpointer data) {
    GstFakeDmaDec* self = GST_FAKE_DMA_DEC(data);
    if (info->type & GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM) {
        GstEvent* ev = GST_PAD_PROBE_INFO_EVENT(info);
        if (GST_EVENT_TYPE(ev) != GST_EVENT_CAPS) {
            return GST_PAD_PROBE_OK;
        }
        if (!self->decided) {
            self->decided = TRUE;
            self->use_dmabuf = !plain() && choose_dmabuf(self);
            note(self->use_dmabuf ? "dmabuf" : "system");
        }
        if (self->use_dmabuf) {
            GstCaps* caps;
            gst_event_parse_caps(ev, &caps);
            GstCaps* dma = gst_caps_copy(caps);
            gst_caps_set_simple(dma, "format", G_TYPE_STRING, "DMA_DRM", "drm-format", G_TYPE_STRING, "YU12", NULL);
            gst_caps_set_features(dma, 0, gst_caps_features_new(GST_CAPS_FEATURE_MEMORY_DMABUF, NULL));
            gst_event_unref(ev);
            GST_PAD_PROBE_INFO_DATA(info) = gst_event_new_caps(dma);
            gst_caps_unref(dma);
        }
        return GST_PAD_PROBE_OK;
    }
    GstBuffer* in = GST_PAD_PROBE_INFO_BUFFER(info);
    if (in && (self->use_dmabuf || plain())) {
        GstBuffer* out = to_dmabuf(self, in);
        if (out) {
            gst_buffer_unref(in);
            GST_PAD_PROBE_INFO_DATA(info) = out;
        }
    }
    return GST_PAD_PROBE_OK;
}

static void gst_fake_dma_dec_init(GstFakeDmaDec* self) {
    self->dmabuf = gst_dmabuf_allocator_new();
    GstElement* dec = gst_element_factory_make("vp8dec", "realdec");
    GstElement* filter = gst_element_factory_make("capsfilter", "i420");
    GstCaps* caps = gst_caps_from_string("video/x-raw,format=I420");
    g_object_set(filter, "caps", caps, NULL);
    gst_caps_unref(caps);
    gst_bin_add_many(GST_BIN(self), dec, filter, NULL);
    gst_element_link(dec, filter);
    GstPad* sink = gst_element_get_static_pad(dec, "sink");
    GstPad* src = gst_element_get_static_pad(filter, "src");
    gst_pad_add_probe(src, GST_PAD_PROBE_TYPE_BUFFER | GST_PAD_PROBE_TYPE_EVENT_DOWNSTREAM, on_output, self, NULL);
    gst_element_add_pad(GST_ELEMENT(self), gst_ghost_pad_new_from_template(
                                               "sink", sink, gst_static_pad_template_get(&sink_template)));
    self->src = gst_ghost_pad_new_from_template("src", src, gst_static_pad_template_get(&src_template));
    gst_element_add_pad(GST_ELEMENT(self), self->src);
    gst_object_unref(sink);
    gst_object_unref(src);
}

static void gst_fake_dma_dec_finalize(GObject* obj) {
    GstFakeDmaDec* self = GST_FAKE_DMA_DEC(obj);
    for (guint i = 0; i < G_N_ELEMENTS(self->pool); i++) {
        if (self->pool[i]) {
            gst_memory_unref(self->pool[i]);
        }
    }
    gst_object_unref(self->dmabuf);
    G_OBJECT_CLASS(gst_fake_dma_dec_parent_class)->finalize(obj);
}

static void gst_fake_dma_dec_class_init(GstFakeDmaDecClass* klass) {
    G_OBJECT_CLASS(klass)->finalize = gst_fake_dma_dec_finalize;
    GstElementClass* ec = GST_ELEMENT_CLASS(klass);
    gst_element_class_add_static_pad_template(ec, &sink_template);
    gst_element_class_add_static_pad_template(ec, &src_template);
    gst_element_class_set_static_metadata(ec, "Fake DMABuf-first VP8 decoder", "Codec/Decoder/Video/Hardware",
                                          "vp8dec, choosing DMABuf output unless asked not to", "fpp-tests");
}

static gboolean plugin_init(GstPlugin* plugin) {
    return gst_element_register(plugin, "fakedmadec", GST_RANK_PRIMARY + 100, GST_TYPE_FAKE_DMA_DEC);
}

GST_PLUGIN_DEFINE(GST_VERSION_MAJOR, GST_VERSION_MINOR, fakedmadec, "fpp-tests fake DMABuf-first decoder",
                  plugin_init, "1.0", "LGPL", "fpp-tests", "https://github.com/FalconChristmas/fpp")
