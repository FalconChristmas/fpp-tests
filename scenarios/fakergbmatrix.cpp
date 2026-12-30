/* A stand-in for the rpi-rgb-led-matrix library that fpp's RGBMatrix output
 * (HUB75 panels on a Raspberry Pi HAT) is linked against: built with the
 * library's own headers and pinout table, but driving no GPIO.
 *
 * $FAKERGB_DIR/log gets a line of JSON for each thing asked of the library:
 *   {"create": {options}, "refused": "<why>"}   CreateFromOptions()
 *   {"delete": <frames shown>}                  the matrix deleted
 * $FAKERGB_DIR/frame holds what the panels show, replaced at each
 * SwapOnVSync(): "<width> <height> <frame number> <pixels set outside>\n",
 * then width x height RGB bytes, top row first. Deleting the matrix leaves
 * it all black, as the library leaves the panels.
 *
 * The colours are those fpp sets, before the library's own brightness and
 * luminance correction.
 *
 * Like the library: options out of range are refused with a NULL matrix (the
 * limits are options-initialize.cc's), a pinout with fewer chains than asked
 * for or an unknown one ends the process, a pixel off the canvas is ignored,
 * and a canvas keeps its content when it is swapped out.
 */
#include <cstdio>
#include <cstdlib>
#include <string>
#include <strings.h>
#include <vector>

#include "led-matrix.h"
#include "../lib/hardware-mapping.h"

namespace rgb_matrix {
namespace internal {
class Framebuffer {
public:
    Framebuffer(int w, int h) : width(w), height(h), pixels(w * h * 3) {}
    int width, height;
    long outside = 0;
    std::vector<uint8_t> pixels;
};
}

static std::string path(const char* name) {
    const char* dir = getenv("FAKERGB_DIR");
    return std::string(dir ? dir : "/tmp") + "/" + name;
}

static void note(const std::string& line) {
    if (FILE* f = fopen(path("log").c_str(), "a")) {
        fprintf(f, "%s\n", line.c_str());
        fclose(f);
    }
}

class RGBMatrix::Impl {
public:
    int width = 0, height = 0;
    long shown = 0;
    FrameCanvas* active = nullptr;
    std::vector<FrameCanvas*> canvases;

    void show(const internal::Framebuffer& fb) {
        std::string file = path("frame"), tmp = file + ".new";
        FILE* f = fopen(tmp.c_str(), "w");
        if (!f) {
            return;
        }
        fprintf(f, "%d %d %ld %ld\n", fb.width, fb.height, shown, fb.outside);
        fwrite(fb.pixels.data(), 1, fb.pixels.size(), f);
        fclose(f);
        rename(tmp.c_str(), file.c_str());
    }
};

RGBMatrix::Options::Options() :
    hardware_mapping("regular"), rows(32), cols(32), chain_length(1), parallel(1), pwm_bits(11),
    pwm_lsb_nanoseconds(130), pwm_dither_bits(0), brightness(100), scan_mode(0), row_address_type(0),
    multiplexing(0), disable_hardware_pulsing(false), show_refresh_rate(false), inverse_colors(false),
    led_rgb_sequence("RGB"), pixel_mapper_config(nullptr), panel_type(nullptr), limit_refresh_rate_hz(0),
    disable_busy_waiting(false) {}

RuntimeOptions::RuntimeOptions() :
    gpio_slowdown(1), rp1_pio(0), daemon(0), drop_privileges(1), do_gpio_init(true),
    drop_priv_user("daemon"), drop_priv_group("daemon") {}

bool RGBMatrix::Options::Validate(std::string* err) const {
    if (rows < 8 || rows > 64 || rows % 2) {
        *err = "rows";
    } else if (cols < 16) {
        *err = "cols";
    } else if (chain_length < 1) {
        *err = "chain_length";
    } else if (parallel < 1 || parallel > 3) {
        *err = "parallel";
    } else if (row_address_type < 0 || row_address_type > 5) {
        *err = "row_address_type";
    } else if (brightness < 1 || brightness > 100) {
        *err = "brightness";
    } else if (pwm_bits < 1 || pwm_bits > 11) {
        *err = "pwm_bits";
    }
    return err->empty();
}

RGBMatrix* RGBMatrix::CreateFromOptions(const Options& o, const RuntimeOptions& r) {
    std::string refused;
    o.Validate(&refused);
    auto text = [](const char* s) { return s ? "\"" + std::string(s) + "\"" : std::string("null"); };
    auto num = [](const char* name, int v) { return ", \"" + std::string(name) + "\": " + std::to_string(v); };
    note("{\"create\": {\"hardware_mapping\": " + text(o.hardware_mapping) + num("rows", o.rows) + num("cols", o.cols) +
         num("chain_length", o.chain_length) + num("parallel", o.parallel) + num("pwm_bits", o.pwm_bits) +
         num("brightness", o.brightness) + num("row_address_type", o.row_address_type) +
         num("multiplexing", o.multiplexing) + num("disable_hardware_pulsing", o.disable_hardware_pulsing) +
         ", \"panel_type\": " + text(o.panel_type) + num("gpio_slowdown", r.gpio_slowdown) + num("daemon", r.daemon) +
         num("drop_privileges", r.drop_privileges) + num("do_gpio_init", r.do_gpio_init) +
         "}, \"refused\": " + (refused.empty() ? "null" : text(refused.c_str())) + "}");
    if (!refused.empty()) {
        return nullptr;
    }
    const HardwareMapping* h = matrix_hardware_mappings;
    while (h->name && strcasecmp(h->name, o.hardware_mapping) != 0) {
        h++;
    }
    int chains = !h->name ? 0 : h->max_parallel_chains ? h->max_parallel_chains : h->p2_r1 ? 3 : h->p1_r1 ? 2 : 1;
    if (o.parallel > chains) {
        fprintf(stderr, "fakergbmatrix: pinout %s has %d chains, not %d\n", o.hardware_mapping, chains, o.parallel);
        abort();
    }
    Impl* impl = new Impl;
    impl->width = o.cols * o.chain_length;
    impl->height = o.rows * o.parallel;
    RGBMatrix* m = new RGBMatrix(impl);
    impl->active = m->CreateFrameCanvas();
    return m;
}

RGBMatrix::~RGBMatrix() {
    note("{\"delete\": " + std::to_string(impl_->shown) + "}");
    impl_->show(internal::Framebuffer(impl_->width, impl_->height));
    for (FrameCanvas* c : impl_->canvases) {
        delete c;
    }
    delete impl_;
}

FrameCanvas* RGBMatrix::CreateFrameCanvas() {
    FrameCanvas* c = new FrameCanvas(new internal::Framebuffer(impl_->width, impl_->height));
    impl_->canvases.push_back(c);
    return c;
}

FrameCanvas* RGBMatrix::SwapOnVSync(FrameCanvas* other, unsigned) {
    FrameCanvas* was = impl_->active;
    if (other) {
        impl_->active = other;
        impl_->shown++;
        impl_->show(*other->framebuffer());
    }
    return was;
}

int RGBMatrix::width() const { return impl_->width; }
int RGBMatrix::height() const { return impl_->height; }
void RGBMatrix::SetPixel(int x, int y, uint8_t r, uint8_t g, uint8_t b) { impl_->active->SetPixel(x, y, r, g, b); }
void RGBMatrix::Clear() { impl_->active->Clear(); }
void RGBMatrix::Fill(uint8_t r, uint8_t g, uint8_t b) { impl_->active->Fill(r, g, b); }

FrameCanvas::~FrameCanvas() { delete frame_; }
int FrameCanvas::width() const { return frame_->width; }
int FrameCanvas::height() const { return frame_->height; }
void FrameCanvas::SetPixel(int x, int y, uint8_t r, uint8_t g, uint8_t b) {
    if (x < 0 || y < 0 || x >= frame_->width || y >= frame_->height) {
        frame_->outside++;
        return;
    }
    uint8_t* p = &frame_->pixels[(y * frame_->width + x) * 3];
    p[0] = r;
    p[1] = g;
    p[2] = b;
}
void FrameCanvas::SetPixels(int x, int y, int width, int height, Color* c) {
    for (int j = 0; j < height; j++) {
        for (int i = 0; i < width; i++, c++) {
            SetPixel(x + i, y + j, c->r, c->g, c->b);
        }
    }
}
void FrameCanvas::Clear() { Fill(0, 0, 0); }
void FrameCanvas::Fill(uint8_t r, uint8_t g, uint8_t b) { SubFill(0, 0, width(), height(), r, g, b); }
void FrameCanvas::SubFill(int x, int y, int width, int height, uint8_t r, uint8_t g, uint8_t b) {
    for (int j = 0; j < height; j++) {
        for (int i = 0; i < width; i++) {
            SetPixel(x + i, y + j, r, g, b);
        }
    }
}
}
