// Runs fppd's DesktopAudioMixer against simulated sound devices and prints
// what it measured, one "name value" per line, for
// scenarios/test_desktop_audio_mixer.py, which builds it with stand-ins for
// the few things the mixer uses from the rest of fppd.
#if __has_include("DesktopLiveAudio.h")
#include "DesktopLiveAudio.h"
#endif
#include "DesktopAudioGroups.h"
#include "DesktopAudioMixer.h"
#include "stubs.h"

#include <chrono>
#include <cmath>
#include <complex>
#include <functional>
#include <map>
#include <memory>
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
    SimDevice(const std::string& id, RenderFn render, void* ctx) : m_id(id), m_rate(g_rate), m_render(render), m_ctx(ctx) {}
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
                        m_render(m_ctx, block.data(), 512, now, now);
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
    const RenderFn m_render;
    void* const m_ctx;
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

// ---- Several devices at once, each with a clock of its own, on simulated time.

struct Card {
    double rate = 48000;     // what it says
    double ppm = 0;          // how much faster it really goes
    int frames = 512;        // a block
    double latencyMs = 10;   // from asking for a block to hearing its start
    double jitterMs = 0;     // how much its times wobble
    bool there = true;

    // While open.
    DesktopAudioDevice::RenderFn render = nullptr;
    void* ctx = nullptr;
    double due = 0;          // ns: when it asks for its next block
    std::vector<float> block;
    int opened = 0;
};
std::map<std::string, Card> g_cards;

class CardDevice : public DesktopAudioDevice {
public:
    CardDevice(const std::string& id, RenderFn render, void* ctx) : m_id(id), m_card(g_cards[id]) {
        m_card.render = render;
        m_card.ctx = ctx;
    }
    ~CardDevice() override { m_card.due = 0; }
    bool Start(std::string*) override {
        m_card.due = MonotonicNs() + 1e6;
        m_card.opened++;
        return true;
    }
    const std::string& Id() const override { return m_id; }
    const std::string& Name() const override { return m_id; }
    int Rate() const override { return (int)m_card.rate; }
    bool StillGood() override { return m_card.there; }
    uint64_t Overloads() const override { return 0; }
    double LatencyMs() const override { return m_card.latencyMs; }

private:
    const std::string m_id;
    Card& m_card;
};

// Lets `seconds` go by; `heard` gets each block a card played and when (ns)
// its first frame is really heard.
using Heard = std::function<void(const std::string&, Card&, double ns)>;
void runCards(double seconds, const Heard& heard) {
    static unsigned seed = 1;
    double end = g_now + seconds * 1e9, service = g_now + 5e6;
    for (;;) {
        std::string next;
        double at = std::min(end, service);
        for (auto& [id, c] : g_cards) {
            if (c.due && c.there && c.due < at) {
                at = c.due;
                next = id;
            }
        }
        g_now = (int64_t)at;
        if (next.empty()) {
            if (at >= end) {
                return;
            }
            DesktopAudioMixer::Instance().Service();
            service = at + 5e6;
            continue;
        }
        Card& c = g_cards[next];
        c.block.assign(2 * c.frames, 0);
        seed = seed * 1103515245 + 12345;
        double wobble = ((seed >> 16) % 2001 / 1000.0 - 1) * c.jitterMs * 1e6;
        double when = c.due + c.latencyMs * 1e6;
        c.render(c.ctx, c.block.data(), c.frames, (int64_t)(when + wobble), (int64_t)(when + wobble));
        if (heard) {
            heard(next, c, when);
        }
        c.due += c.frames * 1e9 / (c.rate * (1 + c.ppm * 1e-6));
    }
}

using Member = DesktopAudioMixer::Member;
Member member(const std::string& card, double delayMs = 0, double gain = 1) {
    Member m;
    m.card = m.name = m.meter = card;
    m.delayMs = delayMs;
    m.gain = gain;
    return m;
}

// What moment of a 20 Hz tone (sine left, cosine right) a frame is, in us.
constexpr double LINE_HZ = 20;
double moment(const float* f) {
    return atan2(f[0], f[1]) / (TWO_PI * LINE_HZ) * 1e6;
}
double wrap(double us) {
    double cycle = 1e6 / LINE_HZ;
    return us - cycle * std::round(us / cycle);
}

// How far each card is from the reference card "a", a frame at a time.
struct Lineup {
    double ns = 0, us = 0;   // a moment of the tone, and when "a" plays it
    std::map<std::string, double> worst, sum;
    std::map<std::string, int> count, silent;
    void operator()(const std::string& id, Card& c, double when) {
        for (int i = 0; i < c.frames; i += c.frames - 1) {
            const float* f = &c.block[2 * i];
            double at = when + i * 1e9 / (c.rate * (1 + c.ppm * 1e-6));
            if (std::hypot(f[0], f[1]) < 0.05) {
                silent[id]++;
            } else if (id == "a") {
                ns = at;
                us = moment(f);
            } else if (ns) {
                double off = wrap(moment(f) - us - (at - ns) / 1e3 * (1 + g_cards["a"].ppm * 1e-6));
                worst[id] = std::max(worst[id], fabs(off));
                sum[id] += off;
                count[id]++;
            }
        }
    }
};

void startCards(Tone& tone, std::vector<Member> members) {
    g_now = 1000000000000LL;
    auto& mixer = DesktopAudioMixer::Instance();
    mixer.Configure(std::move(members));
    mixer.Start();
    static Tone silence(LINE_HZ, 0);
    mixer.AddSource(5, &silence);
    runCards(0.1, {});       // how far each reaches ahead shows
    mixer.AddSource(1, &tone);
    mixer.RemoveSource(5);
}

// Cards at other rates and speeds, slower and faster to be heard.
void drift(double seconds) {
    g_cards["a"] = { 48000, 40, 512, 15, 0 };
    g_cards["b"] = { 44100, 250, 441, 25, 0.3 };
    g_cards["c"] = { 48000, -300, 480, 220, 0.3 };
    g_cards["d"] = { 96000, 90, 1024, 6, 0 };
    Tone tone(LINE_HZ, 0.5);
    startCards(tone, { member("a"), member("b"), member("c"), member("d") });
    Lineup first, rest;
    runCards(2, std::ref(first));
    Lineup early;
    runCards(20, std::ref(early));
    runCards(seconds, std::ref(rest));
    for (std::string id : { "b", "c", "d" }) {
        say(("early_worst_us_" + id).c_str(), early.worst[id]);
        say(("worst_us_" + id).c_str(), rest.worst[id]);
        say(("mean_us_" + id).c_str(), rest.sum[id] / rest.count[id]);
        say(("silent_" + id).c_str(), rest.silent[id] + early.silent[id]);
    }
    for (auto& s : DesktopAudioMixer::Instance().Status()) {
        say(("dropouts_" + s.id).c_str(), s.dropouts);
        say(("ppm_" + s.id).c_str(), s.speedPpm);
    }
    // The card the mix is made for stalls for longer than it is made ahead.
    g_cards["a"].due += 300e6;
    runCards(1, {});
    for (auto& s : DesktopAudioMixer::Instance().Status()) {
        say(("dropouts_late_" + s.id).c_str(), s.dropouts);
    }
    DesktopAudioMixer::Instance().RemoveSource(1);
}

// The largest change from one frame to the next, for each card.
struct Steps {
    std::map<std::string, std::array<float, 2>> last;
    std::map<std::string, double> most, peak;
    void operator()(const std::string& id, Card& c, double) {
        for (int i = 0; i < c.frames; i++) {
            for (int side = 0; side < 2; side++) {
                float v = c.block[2 * i + side];
                if (last.count(id)) {
                    most[id] = std::max(most[id], (double)fabs(v - last[id][side]));
                }
                peak[id] = std::max(peak[id], (double)fabs(v));
            }
            last[id] = { c.block[2 * i], c.block[2 * i + 1] };
        }
    }
};

// Delay, volume and which side plays what, changed while playing.
void members() {
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"] = { 48000, 120, 480, 30, 0 };
    Tone tone(LINE_HZ, 0.5);
    startCards(tone, { member("a"), member("b", 12.5) });
    runCards(20, {});
    auto& mixer = DesktopAudioMixer::Instance();
    Steps steps;
    auto late = [&](double seconds) {
        Lineup l;
        runCards(seconds, [&](auto& id, Card& c, double ns) { l(id, c, ns); steps(id, c, ns); });
        return -l.sum["b"] / l.count["b"];
    };
    say("delay_us", late(2));
    mixer.Configure({ member("a"), member("b", 20) });
    late(0.5);
    say("delay_changed_us", late(2));
    mixer.Configure({ member("a"), member("b", 20, 0.25) });
    late(0.5);
    steps.peak.clear();
    late(1);
    say("gain", steps.peak["b"] / steps.peak["a"]);
    say("largest_step", std::max(steps.most["a"], steps.most["b"]));
    Member mono = member("b", 0, 1);
    mono.left = mono.right = DesktopAudioMixer::Side::Both;
    Member swapped = member("a");
    swapped.left = DesktopAudioMixer::Side::Right;
    swapped.right = DesktopAudioMixer::Side::Left;
    mixer.Configure({ swapped, mono });
    runCards(1, {});
    double same = 0, turned = 0;
    runCards(0.2, [&](auto& id, Card& c, double) {
        for (int i = 0; i < c.frames; i++) {
            double l = c.block[2 * i], r = c.block[2 * i + 1];
            if (id == "b") {
                same = std::max(same, fabs(l - r));
            } else {
                // Sine and cosine the other way round run backwards.
                static double before = 0;
                double now = atan2(l, r);
                if (i) {
                    turned += std::remainder(now - before, TWO_PI) < 0;
                }
                before = now;
            }
        }
    });
    say("mono_difference", same);
    say("swapped_frames", turned);
    say("opened_once", g_cards["a"].opened == 1 && g_cards["b"].opened == 1);
    mixer.Configure({ swapped });
    runCards(0.5, {});
    say("b_closed", g_cards["b"].due == 0);
    say("a_still_open", g_cards["a"].opened == 1 && g_cards["a"].due != 0);
    mixer.RemoveSource(1);
}

// A filter's gain (dB) at each of the frequencies, as a card at `rate` plays it.
void filter(int type, double freq, double q, double gainDb, int rate) {
    g_cards["a"] = { (double)rate, 0, 512, 10, 0 };
    auto& mixer = DesktopAudioMixer::Instance();
    for (double hz : { 50.0, 200.0, 500.0, 1000.0, 2000.0, 5000.0, 12000.0 }) {
        Tone tone(hz, 0.05);
        Member m = member("a");
        m.eq = { { (DesktopAudioMixer::Filter)type, freq, q, gainDb } };
        startCards(tone, { m });
        runCards(0.5, {});
        std::complex<double> in = 0;
        int64_t n = 0;
        const int64_t frames = rate / 5;  // whole cycles of each of them
        runCards(0.4, [&](auto&, Card& c, double) {
            for (int i = 0; i < c.frames && n < frames; i++, n++) {
                in += (double)c.block[2 * i] * std::polar(1.0, -TWO_PI * hz * n / rate);
            }
        });
        say(("db_" + std::to_string((int)hz)).c_str(), 20 * log10(std::abs(in) * 2 / frames / 0.05 + 1e-9));
        mixer.RemoveSource(1);
        mixer.Service();     // idle: it closes
    }
}

using Routing = DesktopAudioMixer::Routing;
using Bus = DesktopAudioMixer::Bus;

// How much of each tone the left of each card plays, over 0.2 s.
std::map<std::string, std::map<int, double>> heardOf(const std::vector<int>& tones, double amplitude) {
    std::map<std::string, std::map<int, std::complex<double>>> in;
    std::map<std::string, int> n;
    const int frames = 9600;
    runCards(0.4, [&](auto& id, Card& c, double) {
        for (int i = 0; i < c.frames && n[id] < frames; i++, n[id]++) {
            for (int hz : tones) {
                in[id][hz] += (double)c.block[2 * i] * std::polar(1.0, -TWO_PI * hz * n[id] / 48000.0);
            }
        }
    });
    std::map<std::string, std::map<int, double>> out;
    for (auto& [id, sums] : in) {
        for (auto& [hz, sum] : sums) {
            out[id][hz] = std::abs(sum) * 2 / frames / amplitude;
        }
    }
    return out;
}

// Two output groups, and who hears which of three streams.
void routing() {
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"] = { 48000, 0, 480, 30, 0 };
    Member a = member("a"), b = member("b");
    a.mix = "g1";
    b.mix = "g2";
    const std::vector<int> hz = { 1000, 2000, 4000 };
    Tone one(hz[0], 0.1), two(hz[1], 0.1), three(hz[2], 0.1);
    auto& mixer = DesktopAudioMixer::Instance();
    startCards(one, { a, b });
    mixer.AddSource(2, &two);
    mixer.AddSource(3, &three);
    auto tell = [&](const char* what) {
        runCards(0.5, {});
        auto got = heardOf(hz, 0.1);
        for (const char* id : { "a", "b" }) {
            for (int i = 0; i < 3; i++) {
                say((std::string(what) + "_" + id + std::to_string(i + 1)).c_str(), got[id][hz[i]]);
            }
        }
    };
    tell("all");  // no input groups

    Routing r;
    r.direct[1] = r.direct[2] = false;
    Bus music, talk;
    music.key = "1";
    music.meter = "music";
    music.send[1] = 1;
    music.to = { { "g1", 1 }, { "g2", 0.5 } };
    talk.key = "2";
    talk.meter = "talk";
    talk.send[1] = 0.25;
    talk.send[2] = 0.5;
    talk.gain = 0.5;
    talk.to = { { "g2", 1 } };
    r.buses = { music, talk };
    mixer.Configure({ a, b }, r);
    tell("routed");
    mixer.PeakLevels();
    runCards(0.5, {});
    for (auto& [name, peak] : mixer.PeakLevels()) {
        if (name == "music" || name == "talk") {
            say(("level_" + name).c_str(), peak);
        }
    }

    r.buses[0].eq = { { DesktopAudioMixer::Filter::Peaking, 1000, 1, 6 } };
    r.buses[0].mono = true;
    r.buses.pop_back();
    r.direct[3] = false;
    mixer.Configure({ a, b }, r);
    tell("changed");

    mixer.Configure({ a, b });
    tell("again");
    for (int slot : { 1, 2, 3 }) {
        mixer.RemoveSource(slot);
    }
}

#if __has_include("DesktopLiveAudio.h")
#define LIVE 1
// The one microphone and the one stream there are.
int LiveSlot(const std::string& kind, const std::string& id) {
    return kind == "capture" && id == "mic" ? DesktopAudioMixer::FIRST_LIVE : kind == "vban_receive" && id == "3" ? DesktopAudioMixer::FIRST_LIVE + 1
                                                                                                                 : -1;
}
}
void DesktopLiveAudio::Init() {}
void DesktopLiveAudio::Shutdown() {}
void DesktopLiveAudio::Reload() {}
void DesktopLiveAudio::Service() {}
void DesktopLiveAudio::BeginSlots() {}
void DesktopLiveAudio::EndSlots() {}
int DesktopLiveAudio::SlotFor(const std::string& kind, const std::string& id, const std::string&) {
    return LiveSlot(kind, id);
}
Json::Value DesktopLiveAudio::Status() {
    return {};
}
Json::Value DesktopLiveAudio::Captures() {
    return {};
}
namespace {
// A group that a stream over the network ("link", its first member) and a card
// play, and then the stream alone.
void links() {
    struct Net : DesktopAudioMixer::Links {
        bool Owns(const std::string& id) const override { return id.starts_with("link"); }
        std::string FromSavedId(const std::string& saved) override { return saved + "#1"; }
        std::unique_ptr<DesktopAudioDevice> Open(const std::string& id, DesktopAudioDevice::RenderFn render, void* ctx, std::string*) override {
            return std::make_unique<CardDevice>(id, render, ctx);
        }
    };
    static Net net;
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["link#1"] = { 48000, 0, 256, 0, 0 };
    Tone tone(1000, 0.1);
    auto& mixer = DesktopAudioMixer::Instance();
    mixer.SetLinks(&net);
    startCards(tone, { member("link"), member("a", 0, 0.5) });
    auto tell = [&](const std::string& what) {
        runCards(0.5, {});
        auto got = heardOf({ 1000 }, 0.1);
        say((what + "_link").c_str(), got["link#1"][1000]);
        say((what + "_card").c_str(), got["a"][1000]);
        for (auto& o : mixer.Status()) {
            if (o.reference) {
                say((what + "_goes_by_card").c_str(), o.id == "a");
            }
        }
    };
    tell("both");
    mixer.Configure({ member("link") });
    tell("alone");
    mixer.RemoveSource(1);
}
#endif

// Who hears which of the five streams, each a tone, by the groups files in
// `dir`, and which of a microphone and a stream from the network; then what is left of it while `calibrate` plays, if that is a slot.
void files(const std::string& dir, int calibrate) {
    g_configDir = dir;
    for (const char* id : { "a", "b" }) {
        g_cards[id] = { 48000, 0, 512, 10, 0 };
    }
    const std::vector<int> hz = { 500, 1000, 2000, 4000, 8000, 3000, 6000 };
    std::vector<std::unique_ptr<Tone>> tones;
    auto& mixer = DesktopAudioMixer::Instance();
    startCards(*tones.emplace_back(std::make_unique<Tone>(hz[0], 0.1)), {});
    for (int slot = 2; slot <= 5; slot++) {
        mixer.AddSource(slot, tones.emplace_back(std::make_unique<Tone>(hz[slot - 1], 0.1)).get());
    }
#ifdef LIVE
    for (int i : { 0, 1 }) {
        mixer.AddSource(DesktopAudioMixer::FIRST_LIVE + i, tones.emplace_back(std::make_unique<Tone>(hz[5 + i], 0.1)).get());
    }
#endif
    DesktopAudioGroups::Init();
    if (calibrate) {
        DesktopAudioGroups::Calibrate(calibrate);
    }
    runCards(0.6, {});
    auto got = heardOf(hz, 0.1);
    for (const char* id : { "a", "b" }) {
        for (int i = 0; i < 5; i++) {
            say((id + std::to_string(i + 1)).c_str(), got[id][hz[i]]);
        }
        say((id + std::string("_mic")).c_str(), got[id][hz[5]]);
        say((id + std::string("_stream")).c_str(), got[id][hz[6]]);
    }
    for (int slot = 1; slot <= (int)tones.size(); slot++) {
        mixer.RemoveSource(slot);
    }
}

// One preset after another in the middle of a song.
void presets() {
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"] = { 48000, 120, 480, 30, 0 };
    Member a = member("a"), b = member("b");
    a.mix = "g1";
    b.mix = "g2";
    Tone tone(LINE_HZ, 0.5);
    startCards(tone, { a, b });
    runCards(1, {});
    auto& mixer = DesktopAudioMixer::Instance();
    Routing both, one, eq, mono, none;
    for (auto* r : { &both, &one, &eq, &mono, &none }) {
        r->direct[1] = false;
        Bus bus;
        bus.key = "1";
        bus.send[1] = 1;
        bus.to = { { "g1", 1 }, { "g2", 1 } };
        r->buses = { bus };
    }
    one.buses[0].to = { { "g2", 0.3 } };
    eq.buses[0].eq = { { DesktopAudioMixer::Filter::LowShelf, 500, 0.7, -12 }, { DesktopAudioMixer::Filter::Peaking, 60, 2, 6 } };
    mono.buses[0].mono = true;
    mono.buses[0].gain = 0.5;
    mono.buses[0].key = "2";      // the other goes, this one comes
    none.buses[0].send[1] = 0;
    Steps steps;
    int changes = 0;
    for (auto* r : { &both, &one, &both, &eq, &one, &eq, &mono, &eq, &none, &mono, &both }) {
        mixer.Configure({ a, b }, *r);
        runCards(0.37, std::ref(steps));
        changes++;
    }
    say("changes", changes);
    say("largest_step", std::max(steps.most["a"], steps.most["b"]));
    steps.peak.clear();
    runCards(0.5, std::ref(steps));
    say("a_after", steps.peak["a"]);
    say("b_after", steps.peak["b"]);
    int dropouts = 0;
    for (auto& s : mixer.Status()) {
        dropouts += (int)s.dropouts;
    }
    say("dropouts", dropouts);
    say("opened_once", g_cards["a"].opened == 1 && g_cards["b"].opened == 1);
    mixer.RemoveSource(1);
}

// The card everything goes by is unplugged, and later plugged in again.
void handover() {
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"] = { 48000, 200, 480, 30, 0.2 };
    g_cards["c"] = { 44100, -150, 441, 60, 0.2 };
    Tone tone(LINE_HZ, 0.5);
    auto& mixer = DesktopAudioMixer::Instance();
    startCards(tone, { member("a"), member("b"), member("c") });
    runCards(20, {});
    uint32_t first = position().device;
    Steps steps;
    runCards(2, std::ref(steps));
    g_cards["a"].there = false;
    g_changed();
    runCards(5, std::ref(steps));
    say("clock_changed", position().device != first);
    say("warnings_while_away", g_warnings);
    say("largest_step_b", steps.most["b"]);
    say("largest_step_c", steps.most["c"]);
    double due = 0;
    // Lights and remotes: the mix kept its pace against the clock.
    for (size_t i = 1; i < tone.m_due.size(); i++) {
        due = std::max(due, fabs((tone.m_due[i].second - tone.m_due[i - 1].second) / 1e3 -
                                 (tone.m_due[i].first - tone.m_due[i - 1].first) / 0.048));
    }
    say("worst_jump_us", due);
    g_cards["a"].there = true;
    g_changed();
    runCards(20, std::ref(steps));
    Lineup l;
    runCards(5, std::ref(l));
    say("rejoined", g_cards["a"].opened == 2);
    say("worst_us_b", l.worst["b"]);
    say("worst_us_c", l.worst["c"]);
    say("largest_step_after", std::max(steps.most["b"], steps.most["c"]));
    say("others_opened_once", g_cards["b"].opened == 1 && g_cards["c"].opened == 1);
    say("warnings_after", g_warnings);
    mixer.RemoveSource(1);
}

// None of the group's cards is there: the default output plays instead.
void missing() {
    g_cards["a"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"] = { 48000, 0, 512, 10, 0 };
    g_cards["b"].there = false;
    g_default = "a";
    Tone tone(LINE_HZ, 0.5);
    startCards(tone, { member("b") });
    runCards(1, {});
    say("default_plays", g_cards["a"].due != 0);
    say("warnings", g_warnings);
    g_cards["b"].there = true;
    g_changed();
    runCards(1, {});
    say("own_plays", g_cards["b"].due != 0 && g_cards["a"].due == 0);
    say("warnings_after", g_warnings);
    DesktopAudioMixer::Instance().RemoveSource(1);
}
}

std::string DesktopSinkDevice() {
    return g_chosen;
}
std::string DesktopAudioDevice::FromSavedId(const std::string& saved) {
    auto it = g_cards.find(saved);
    return it != g_cards.end() && it->second.there ? saved : "";
}
std::unique_ptr<DesktopAudioDevice> DesktopAudioDevice::Open(const std::string& id, RenderFn render, void* ctx, std::string*) {
    if (g_cards.count(id)) {
        return std::make_unique<CardDevice>(id, render, ctx);
    }
    if (g_refuse) {
        g_tries++;
        g_changed();
        return nullptr;
    }
    g_render = render;
    g_ctx = ctx;
    return std::make_unique<SimDevice>(id, render, ctx);
}
std::string DesktopAudioDevice::DefaultId() {
    return g_default;
}
std::string DesktopAudioDevice::SavedId(const std::string& id) {
    return id;
}
std::vector<std::pair<std::string, std::string>> DesktopAudioDevices() {
    return {};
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
    } else if (what == "drift" && argc == 3) {
        drift(atof(argv[2]));
    } else if (what == "members") {
        members();
    } else if (what == "filter" && argc == 7) {
        filter(atoi(argv[2]), atof(argv[3]), atof(argv[4]), atof(argv[5]), atoi(argv[6]));
    } else if (what == "routing") {
        routing();
#ifdef LIVE
    } else if (what == "links") {
        links();
#endif
    } else if (what == "files" && argc == 4) {
        files(argv[2], atoi(argv[3]));
    } else if (what == "presets") {
        presets();
    } else if (what == "handover") {
        handover();
    } else if (what == "missing") {
        missing();
    } else {
        fprintf(stderr, "resample RATE HZ | mix | unplug | refuse | follow | churn | drift SECONDS | members | "
                        "filter TYPE FREQ Q DB RATE | routing | links | files DIR SLOT | presets | handover | missing\n");
        return 2;
    }
    DesktopAudioMixer::Instance().Shutdown();
    return 0;
}
