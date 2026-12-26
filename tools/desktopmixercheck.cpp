// Runs fppd's DesktopAudioMixer against simulated sound devices and prints
// what it measured, one "name value" per line, for
// scenarios/test_desktop_audio_mixer.py, which builds it with stand-ins for
// the few things the mixer uses from the rest of fppd.
#include "DesktopAudioMixer.h"
#include "stubs.h"

#include <chrono>
#include <cmath>
#include <functional>
#include <thread>

namespace {
constexpr double TWO_PI = 2 * M_PI;

// What the simulated computer has.
std::string g_default = "1";
std::string g_chosen;
int g_rate = 48000;
bool g_threaded = false;           // the device calls for sound by itself
std::atomic<bool> g_good{ true };  // the open device is still connected
std::atomic<bool> g_hung{ false }; // it stops calling for sound
std::atomic<int> g_open{ 0 };
bool g_refuse = false;             // devices can't be opened, and trying is a change
int g_tries = 0;
std::string g_openId;
void (*g_changed)() = nullptr;
DesktopAudioDevice::RenderFn g_render;
void* g_ctx;

void say(const char* name, double value) {
    printf("%s %.9g\n", name, value);
}

class SimDevice : public DesktopAudioDevice {
public:
    explicit SimDevice(const std::string& id) : m_id(id), m_rate(g_rate) {}
    ~SimDevice() override {
        m_stop = true;
        if (m_thread.joinable()) {
            m_thread.join();
        }
        g_open--;
    }
    bool Start(std::string*) override {
        g_open++;
        g_openId = m_id;
        if (g_threaded) {
            m_thread = std::thread([this] {
                std::vector<float> block(2 * 512);
                while (!m_stop) {
                    if (!g_hung) {
                        int64_t now = MonotonicNs();
                        g_render(g_ctx, block.data(), 512, now, now);
                    }
                    std::this_thread::sleep_for(std::chrono::microseconds(200));
                }
            });
        }
        return true;
    }
    const std::string& Id() const override { return m_id; }
    const std::string& Name() const override { return m_id; }
    int Rate() const override { return m_rate; }
    bool StillGood() override { return g_good; }
    uint64_t Overloads() const override { return 0; }
    double LatencyMs() const override { return 0; }

private:
    const std::string m_id;
    const int m_rate;
    std::atomic<bool> m_stop{ false };
    std::thread m_thread;
};

class Tone : public DesktopAudioMixer::Source {
public:
    Tone(double hz, double level) : m_hz(hz), m_level(level) {}
    void MixPull(float* out, uint32_t frames, int64_t deviceNs, int64_t) override {
        if (m_due.size() < 100000) {
            m_due.push_back({ m_n, deviceNs });
        }
        for (uint32_t i = 0; i < frames; i++, m_n++) {
            out[2 * i] = Left(m_n / 48000.0);
            out[2 * i + 1] = Right(m_n / 48000.0);
        }
    }
    double Left(double t) const { return m_level * sin(TWO_PI * m_hz * t); }
    double Right(double t) const { return m_level * cos(TWO_PI * m_hz * t); }

    std::vector<std::pair<int64_t, int64_t>> m_due;  // frame, when it was said to be due

private:
    const double m_hz, m_level;
    int64_t m_n = 0;
};

// Runs the worker's part, as fppd's does, until `done` or `ms` have passed.
bool service(int ms, const std::function<bool()>& done = {}) {
    long long end = GetMonotonicTimeMS() + ms;
    while (GetMonotonicTimeMS() < end) {
        DesktopAudioMixer::Instance().Service();
        if (done && done()) {
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    return false;
}

DesktopAudioMixer::Position position() {
    DesktopAudioMixer::Position p{};
    DesktopAudioMixer::Instance().GetPosition(&p);
    return p;
}

// One second of a tone on a device at `rate`, asked for in uneven pieces.
void resample(int rate, double hz) {
    auto& mixer = DesktopAudioMixer::Instance();
    g_rate = rate;
    Tone tone(hz, 0.5);
    mixer.AddSource(1, &tone);
    mixer.Start();
    const int64_t start = 1000000000LL;
    const int sizes[] = { 512, 480, 1, 4096, 37, 5000, 8192 };
    std::vector<float> all, block(2 * 8192);
    int64_t played = 0;
    double posError = 0;
    for (int k = 0; played < rate; k++) {
        int n = sizes[k % 7];
        int64_t ns = start + (int64_t)(played * 1e9 / rate);
        g_render(g_ctx, block.data(), n, ns, ns);
        posError = std::max(posError, fabs((double)position().frame - (double)played * 48000 / rate));
        all.insert(all.end(), block.begin(), block.begin() + 2 * n);
        played += n;
    }
    double dueError = 0;
    for (auto& [frame, ns] : tone.m_due) {
        dueError = std::max(dueError, fabs((ns - start) / 1e9 - frame / 48000.0));
    }
    double err = 0, sum = 0;
    for (int64_t i = 200; i < played - 200; i++) {
        double l = all[2 * i] - tone.Left((double)i / rate), r = all[2 * i + 1] - tone.Right((double)i / rate);
        err += l * l + r * r;
        sum += 0.25;
    }
    say("error_db", 10 * log10(err / sum + 1e-20));
    say("due_error_us", dueError * 1e6);
    say("position_error_frames", posError);
    mixer.RemoveSource(1);
}

void mix() {
    auto& mixer = DesktopAudioMixer::Instance();
    Tone a(500, 0.4), b(700, 0.8);
    mixer.AddSource(1, &a);
    mixer.AddSource(3, &b);
    mixer.SetGain(0.5);
    mixer.Start();
    std::vector<float> out(2 * 1024);
    g_render(g_ctx, out.data(), 1024, 1, 1);
    double off = 0, step = 0, peak = 0;
    for (int i = 0; i < 1024; i++) {
        off = std::max(off, fabs(out[2 * i] - 0.5 * (a.Left(i / 48000.0) + b.Left(i / 48000.0))));
    }
    double last = out[2 * 1023];
    mixer.SetGain(1);
    for (int block = 0; block < 20; block++) {
        g_render(g_ctx, out.data(), 1024, 1, 1);
        for (int i = 0; i < 1024; i++) {
            step = std::max(step, fabs(out[2 * i] - last));
            last = out[2 * i];
            peak = std::max({ peak, (double)fabs(out[2 * i]), (double)fabs(out[2 * i + 1]) });
        }
    }
    say("sum_error", off);
    say("largest_step", step);
    say("peak", peak);
    mixer.RemoveSource(1);
    mixer.RemoveSource(3);
}

void unplug() {
    auto& mixer = DesktopAudioMixer::Instance();
    g_threaded = true;
    Tone tone(1000, 0.1);
    mixer.AddSource(1, &tone);
    mixer.Start();
    service(50);
    uint32_t first = position().device;
    say("playing", g_open == 1 && g_warnings == 0);

    g_good = false;
    g_default = "";
    g_changed();
    say("left", service(2000, [] { return g_open == 0; }));
    say("warnings_without_a_device", g_warnings);
    service(100);
    auto p = position();
    say("clock_changed", p.device != first);
    service(500);
    auto q = position();
    say("timer_rate", (q.frame - p.frame) * 1e9 / (double)(q.ns - p.ns));

    g_good = true;
    g_default = "2";
    g_changed();
    long long since = GetMonotonicTimeMS();
    say("returned", service(12000, [] { return g_open == 1; }));
    say("return_ms", GetMonotonicTimeMS() - since);
    say("warnings_after", g_warnings);
    mixer.RemoveSource(1);
}

// A device that is there but can't be used.
void refuse() {
    auto& mixer = DesktopAudioMixer::Instance();
    g_refuse = true;
    Tone tone(1000, 0.1);
    mixer.AddSource(1, &tone);
    mixer.Start();
    service(3500);
    say("tries", g_tries);
    g_refuse = false;
    say("opened", service(12000, [] { return g_open == 1; }));
    say("warnings_after", g_warnings);
    mixer.RemoveSource(1);
}

void follow() {
    auto& mixer = DesktopAudioMixer::Instance();
    g_threaded = true;
    Tone tone(1000, 0.1);
    mixer.AddSource(1, &tone);
    mixer.Start();
    service(50);
    g_default = "2";
    g_changed();
    say("follows_the_default", service(2000, [] { return g_openId == "2"; }));
    g_chosen = "7";
    g_changed();
    say("follows_the_setting", service(2000, [] { return g_openId == "7"; }));
    g_default = "3";
    g_changed();
    service(200);
    say("keeps_the_chosen", g_openId == "7");
    uint32_t before = position().device;
    g_hung = true;
    say("leaves_a_hung_device", service(8000, [&] { return position().device != before; }));
    g_hung = false;
    mixer.RemoveSource(1);
    say("closed_when_idle", service(2000, [] { return g_open == 0; }));
}

// Streams come and go under the device's callback. The sanitizer sees a
// stream used after its removal returned.
void churn() {
    auto& mixer = DesktopAudioMixer::Instance();
    g_threaded = true;
    Tone tone(1000, 0.1);
    mixer.AddSource(1, &tone);
    mixer.Start();
    int pulled = 0;
    for (int i = 0; i < 4000; i++) {
        auto* s = new Tone(100, 0.1);
        mixer.AddSource(2, s);
        if (i % 3 == 0) {
            std::this_thread::sleep_for(std::chrono::microseconds(150));
        }
        mixer.RemoveSource(2);
        pulled += !s->m_due.empty();
        delete s;
    }
    say("pulled", pulled);
    mixer.RemoveSource(1);
}
}

std::string DesktopSinkDevice() {
    return g_chosen;
}
std::unique_ptr<DesktopAudioDevice> DesktopAudioDevice::Open(const std::string& id, RenderFn render, void* ctx, std::string*) {
    if (g_refuse) {
        g_tries++;
        g_changed();
        return nullptr;
    }
    g_render = render;
    g_ctx = ctx;
    return std::make_unique<SimDevice>(id);
}
std::string DesktopAudioDevice::DefaultId() {
    return g_default;
}
void DesktopAudioDevice::Watch(void (*changed)()) {
    g_changed = changed;
}

int main(int argc, char** argv) {
    std::string what = argc > 1 ? argv[1] : "";
    if (what == "resample" && argc == 4) {
        resample(atoi(argv[2]), atof(argv[3]));
    } else if (what == "mix") {
        mix();
    } else if (what == "unplug") {
        unplug();
    } else if (what == "refuse") {
        refuse();
    } else if (what == "follow") {
        follow();
    } else if (what == "churn") {
        churn();
    } else {
        fprintf(stderr, "resample RATE HZ | mix | unplug | refuse | follow | churn\n");
        return 2;
    }
    DesktopAudioMixer::Instance().Shutdown();
    return 0;
}
