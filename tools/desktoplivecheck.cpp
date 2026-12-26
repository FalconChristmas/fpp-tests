// Runs fppd's DesktopLiveInput and DesktopVban, the sound a desktop computer's
// mixer takes in from outside, on a simulated clock and prints what it
// measured, one "name value" per line, for scenarios/test_desktop_live_audio.py.
#include "DesktopLiveInput.h"
#include "DesktopVban.h"
#include "stubs.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <map>
#include <random>

namespace {
constexpr double TWO_PI = 2 * M_PI;
constexpr double HZ = 997, LEVEL = 0.5;

void say(const char* name, double value) {
    printf("%s %.9g\n", name, value);
}

struct Case {
    int rate = 48000;
    double senderPpm = 0, devicePpm = 0;
    int lump = 960;        // frames that arrive together
    double jitterMs = 0;   // each lump late by up to this
    int bufferMs = 25;
    double leadMs = 10;    // how far ahead of the device it is mixed
    double gapAt = 0, gapS = 0;
    double seconds = 60;
};

// How far `out` is from the nearest sine at `hz`, over windows of 50 ms, from `from` s.
double impurity(const std::vector<float>& out, double hz, double from, double* worstAt) {
    double worst = 0;
    const int n = 2400;
    for (size_t i = (size_t)(from * 48000); i + n < out.size(); i += n) {
        double ss = 0, cc = 0, sc = 0, xs = 0, xc = 0;
        for (int k = 0; k < n; k++) {
            double a = TWO_PI * hz * k / 48000, s = sin(a), c = cos(a), x = out[i + k];
            ss += s * s, cc += c * c, sc += s * c, xs += x * s, xc += x * c;
        }
        double det = ss * cc - sc * sc, a = (xs * cc - xc * sc) / det, b = (xc * ss - xs * sc) / det, e = 0;
        for (int k = 0; k < n; k++) {
            double w = TWO_PI * hz * k / 48000, d = out[i + k] - a * sin(w) - b * cos(w);
            e += d * d;
        }
        e = sqrt(e / n) / (LEVEL / sqrt(2.0));
        if (e > worst) {
            worst = e;
            *worstAt = (double)i / 48000;
        }
    }
    return worst;
}

void run(const Case& c) {
    DesktopLiveInput in(c.rate, c.bufferMs);
    std::mt19937 rng(7);
    std::uniform_real_distribution<double> late(0, c.jitterMs);
    const int64_t start = 1000000000000LL;
    const double sendRate = c.rate * (1 + c.senderPpm / 1e6), playRate = 48000 * (1 + c.devicePpm / 1e6);
    std::vector<float> lump(2 * c.lump), block(2 * 512), out;
    int64_t sent = 0, played = 0;
    double nextLate = late(rng), minDelay = 1e9, maxDelay = 0, lastArrival = 0;
    while (played < c.seconds * 48000) {
        double arrives = std::max(lastArrival, (sent + c.lump) / sendRate + nextLate / 1000), pulls = played / playRate;
        if (c.gapS && arrives > c.gapAt) {
            arrives += c.gapS;
        }
        if (arrives <= pulls) {
            g_now = start + (int64_t)(arrives * 1e9);
            for (int i = 0; i < c.lump; i++) {
                double a = TWO_PI * HZ * (sent + i) / c.rate;
                lump[2 * i] = LEVEL * sin(a);
                lump[2 * i + 1] = LEVEL * cos(a);
            }
            in.Write(lump.data(), c.lump, g_now);
            lastArrival = arrives - (c.gapS && arrives > c.gapAt + c.gapS ? c.gapS : 0);
            sent += c.lump;
            nextLate = late(rng);
            continue;
        }
        g_now = start + (int64_t)(pulls * 1e9);
        int64_t due = g_now + (int64_t)(c.leadMs * 1e6);
        in.MixPull(block.data(), 512, due, due);
        for (int i = 0; i < 512; i++) {
            out.push_back(block[2 * i]);
        }
        played += 512;
        if (pulls > 10) {
            minDelay = std::min(minDelay, in.DelayMs());
            maxDelay = std::max(maxDelay, in.DelayMs());
        }
    }
    double at = 0, step = 0, silent = 0;
    size_t first = 0;
    while (first < out.size() && fabs(out[first]) < 1e-4) {
        first++;
    }
    for (size_t i = 1; i < out.size(); i++) {
        step = std::max(step, (double)fabs(out[i] - out[i - 1]));
    }
    int run = 0;
    for (size_t i = first; i < out.size(); i++) {
        run = fabs(out[i]) < 1e-4 ? run + 1 : 0;
        silent = std::max(silent, run / 48.0);
    }
    say("started_ms", first / 48.0);
    say("impurity", impurity(out, HZ * (1 + c.senderPpm / 1e6) / (1 + c.devicePpm / 1e6), c.gapS ? c.gapAt + c.gapS + 5 : 15, &at));
    say("worst_at_s", at);
    say("largest_step", step);
    say("sine_step", LEVEL * TWO_PI * HZ / 48000);
    say("longest_silence_ms", silent);
    say("dropouts", (double)in.Dropouts());
    say("min_delay_ms", minDelay);
    say("max_delay_ms", maxDelay);
}

// What is written in place of a late packet, and then the packet.
void patch() {
    DesktopLiveInput in(48000, 40);
    const int64_t start = 1000000000000LL;
    std::vector<float> p(2 * 256), block(2 * 512), out;
    auto packet = [&](int k) {
        for (int i = 0; i < 256; i++) {
            p[2 * i] = p[2 * i + 1] = LEVEL * sin(TWO_PI * HZ * (k * 256 + i) / 48000);
        }
    };
    for (int k = 0; k < 2000; k++) {
        g_now = start + (int64_t)((k + 1) * 256 / 48000.0 * 1e9);
        if (k % 20 == 7) {
            in.Write(nullptr, 256, g_now);
        } else {
            if (k % 20 == 8) {
                packet(k - 1);
                in.Patch(p.data(), 256, 256);
            }
            packet(k);
            in.Write(p.data(), 256, g_now);
        }
        if (k % 2) {
            in.MixPull(block.data(), 512, g_now + 10000000, g_now + 10000000);
            for (int i = 0; i < 512; i++) {
                out.push_back(block[2 * i]);
            }
        }
    }
    double at = 0;
    say("impurity", impurity(out, HZ, 5, &at));
    say("dropouts", (double)in.Dropouts());
}

// Every format there and back, and what must be turned away.
void codec() {
    using H = DesktopVban::Header;
    std::vector<float> in(2 * 256), out;
    for (int i = 0; i < 256; i++) {
        in[2 * i] = 0.9 * sin(i * 0.1);
        in[2 * i + 1] = 0.7 * cos(i * 0.1);
    }
    double worst8 = 0, worst16 = 0, worst = 0, bad = 0;
    for (auto f : { H::Format::U8, H::Format::S16, H::Format::S24, H::Format::S32, H::Format::F32, H::Format::F64 }) {
        for (int channels : { 1, 2, 6 }) {
            H h, got;
            h.rate = 44100;
            h.channels = channels;
            h.format = f;
            h.frames = DesktopVban::MaxFrames(channels, f);
            h.stream = "ABCDEFGHIJKLMNOPQ";
            h.counter = 0x01020304;
            auto packet = DesktopVban::Encode(h, in.data());
            bad += packet.size() > 1464;
            bad += !DesktopVban::Decode(packet.data(), packet.size(), &got, &out);
            bad += got.rate != 44100 || got.frames != h.frames || got.channels != channels || got.format != f || got.stream != "ABCDEFGHIJKLMNOP" || got.counter != h.counter;
            for (int i = 0; i < h.frames && out.size() >= (size_t)h.frames * 2; i++) {
                double l = channels == 1 ? (in[2 * i] + in[2 * i + 1]) / 2 : in[2 * i], r = channels == 1 ? l : in[2 * i + 1];
                double e = std::max(fabs(out[2 * i] - l), fabs(out[2 * i + 1] - r));
                double& w = f == H::Format::U8 ? worst8 : f == H::Format::S16 ? worst16 : worst;
                w = std::max(w, e);
            }
            // Cut short, one byte at a time, in a buffer of just that size.
            for (size_t n = 0; n < packet.size(); n += 1 + n / 40) {
                std::vector<uint8_t> cut(packet.begin(), packet.begin() + n);
                bad += DesktopVban::Decode(cut.data(), cut.size(), &got, &out);
            }
        }
    }
    H h, got;
    h.frames = 100;
    auto packet = DesktopVban::Encode(h, in.data());
    // As the protocol's description has it.
    const uint8_t want[] = { 'V', 'B', 'A', 'N', 3, 99, 1, 1 };
    bad += memcmp(packet.data(), want, sizeof(want)) != 0;
    for (auto [at, value] : { std::pair{ 0, 'X' }, { 4, (char)0x43 }, { 4, (char)31 }, { 7, (char)0x11 }, { 7, (char)7 } }) {
        auto other = packet;
        other[at] = value;
        bad += DesktopVban::Decode(other.data(), other.size(), &got, &out);
    }
    say("bad", bad);
    say("worst_u8", worst8);
    say("worst_s16", worst16);
    say("worst_other", worst);
}

// A sender and receivers of the real thing over loopback, on the real clock.
void network(int port) {
    g_now = 0;
    struct Heard {
        std::mutex lock;
        std::vector<float> left;
        int rate = 0, silence = 0;
    } named, any;
    auto take = [](Heard& h) {
        return [&h](const float* s, uint32_t frames, int rate, int64_t, uint32_t back) {
            std::lock_guard<std::mutex> lock(h.lock);
            h.rate = rate;
            if (!s) {
                h.silence++;
            }
            for (uint32_t i = 0; s && !back && i < frames; i++) {
                h.left.push_back(s[2 * i]);
            }
        };
    };
    std::string error;
    auto receiver = DesktopVban::Receiver::Open("127.0.0.1", port, { { "", take(any) }, { "One", take(named) } }, &error);
    say("receiving", receiver != nullptr);
    std::string second;
    say("port_taken", DesktopVban::Receiver::Open("127.0.0.1", port, { { "x", take(any) } }, &second) == nullptr);
    struct Tone {
        int64_t n = 0;
        double level;
        int rate;
    };
    auto render = [](void* ctx, float* out, uint32_t frames, int64_t, int64_t) {
        Tone& t = *(Tone*)ctx;
        for (uint32_t i = 0; i < frames; i++, t.n++) {
            out[2 * i] = out[2 * i + 1] = t.level * sin(TWO_PI * HZ * t.n / t.rate);
        }
    };
    Tone a{ 0, 0.5, 48000 }, b{ 0, 0.25, 44100 };
    DesktopVban::Sender s;
    s.id = s.name = "a";
    s.destIP = "127.0.0.1";
    s.port = port;
    s.stream = "One";
    s.format = DesktopVban::Header::Format::S24;
    auto first = DesktopVban::Open(s, render, &a, &error);
    s.stream = "Two";
    s.rate = 44100;
    auto other = DesktopVban::Open(s, render, &b, &error);
    first->Start(&error);
    other->Start(&error);
    std::this_thread::sleep_for(std::chrono::seconds(2));
    first.reset();
    other.reset();
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    receiver.reset();
    auto level = [](Heard& h) {
        float m = 0;
        for (float f : h.left) {
            m = std::max(m, std::fabs(f));
        }
        return m;
    };
    auto wrong = [](Heard& h, double level, int rate) {
        double e = 0;
        for (size_t i = 0; i < h.left.size(); i++) {
            e = std::max(e, fabs(h.left[i] - level * sin(TWO_PI * HZ * i / rate)));
        }
        return e;
    };
    say("named_seconds", named.left.size() / 48000.0);
    say("named_level", level(named));
    say("named_error", wrong(named, 0.5, 48000));
    say("any_rate", any.rate);
    say("any_error", wrong(any, 0.25, 44100));
    say("lost", named.silence + any.silence);
}
}

int main(int argc, char** argv) {
    std::string mode = argc > 1 ? argv[1] : "";
    if (mode == "run") {
        Case c;
        for (int i = 2; i + 1 < argc; i += 2) {
            std::map<std::string, double*> d = { { "sender", &c.senderPpm }, { "device", &c.devicePpm }, { "jitter", &c.jitterMs }, { "lead", &c.leadMs }, { "gapAt", &c.gapAt }, { "gap", &c.gapS }, { "seconds", &c.seconds } };
            std::map<std::string, int*> n = { { "rate", &c.rate }, { "lump", &c.lump }, { "buffer", &c.bufferMs } };
            if (d.count(argv[i])) {
                *d[argv[i]] = atof(argv[i + 1]);
            } else if (n.count(argv[i])) {
                *n[argv[i]] = atoi(argv[i + 1]);
            } else {
                return 2;
            }
        }
        run(c);
    } else if (mode == "patch") {
        patch();
    } else if (mode == "codec") {
        codec();
    } else if (mode == "network") {
        network(argc > 2 ? atoi(argv[2]) : 46980);
    } else {
        return 2;
    }
}
