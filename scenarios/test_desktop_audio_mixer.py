"""The mixer FPP plays its sound through on a desktop computer
(DesktopAudioMixer), built from the tree under test and run against simulated
sound devices (tools/desktopmixercheck.cpp): there is no such device in
Docker, and fppd only uses it where there is no PipeWire.

Feature: 6c2ffa6f9; several cards at once (Audio Output Groups): cdf6e749a.
"""

import json
import os
import shutil
import subprocess
import tempfile

import pytest

from fppd import sanitizer

pytestmark = pytest.mark.fpp11

TOOLS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools")

# What the mixer uses from the rest of fppd.
STUBS = """#pragma once
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <mutex>
#include <string>
#include <thread>
#include <time.h>
#include <vector>
#define LogWarn(m, ...) (void)0
#define LogInfo(m, ...) (void)0
#define LogDebug(m, ...) (void)0
inline constexpr int AUDIO_CARD_MISSING_WARNING_ID = 58;
inline std::atomic<int> g_warnings{ 0 };
struct WarningHolder {
    static inline std::string text;
    static void AddWarning(int, const std::string& t) { g_warnings++; text = t; }
    static void RemoveWarning(int, const std::string& t) { if (t == text) g_warnings--; }
};
// The time, unless the tool runs the devices on a clock of its own.
inline std::atomic<int64_t> g_now{ 0 };
inline int64_t MonotonicNs() {
    if (int64_t now = g_now.load()) {
        return now;
    }
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}
inline int SimClock(clockid_t, struct timespec* ts) {
    int64_t now = MonotonicNs();
    ts->tv_sec = now / 1000000000LL;
    ts->tv_nsec = now % 1000000000LL;
    return 0;
}
#define clock_gettime(c, t) SimClock(c, t)
inline long long GetMonotonicTimeMS() { return MonotonicNs() / 1000000; }
inline void SetThreadName(const std::string&) {}
inline int getSettingInt(const char*) { return 1; }
struct AudioOutputStream { static void WakeWorker() {} };
#include <sys/socket.h>
inline int OpenSocket(int d, int t, int p) { return socket(d, t, p); }
// ... and what reads the groups files does.
#include <fstream>
#include <functional>
#include "fpp-json.h"
extern std::vector<std::pair<std::string, std::string>> DesktopAudioDevices();
inline std::string g_configDir;
#define FPP_DIR_CONFIG(name) (g_configDir + name)
inline bool startsWith(const std::string& s, const std::string& p) { return s.starts_with(p); }
inline bool FileExists(const std::string& f) { return std::ifstream(f).good(); }
inline bool LoadJsonFromFile(const std::string& f, Json::Value& root) {
    std::ifstream in(f);
    return Json::parseFromStream(Json::CharReaderBuilder(), in, &root, nullptr);
}
struct FileMonitor {
    static FileMonitor INSTANCE;
    void AddFile(const std::string&, const std::string&, const std::function<void()>&) {}
};
inline FileMonitor FileMonitor::INSTANCE;
"""
STUBBED = ["fpp-pch.h", "Warnings.h", "common.h", "common_mini.h", "log.h", "mediaoutput.h",
           "settings.h", "config.h", "AudioOutputStream.h", "FileMonitor.h", "SysSocket.h"]

_tools = {}


def build(name, parts, headers=()):
    """tools/NAME.cpp with the tree's src/mediaoutput/PARTS (and HEADERS), once per run."""
    if isinstance(_tools.get(name), Exception):
        raise _tools[name]  # it won't build the next time either
    if name not in _tools:
        src = os.path.join(os.environ["FPP_TREE"], "src", "mediaoutput")
        d = tempfile.mkdtemp(prefix=name + "-")
        # Copied, so that their includes find the stand-ins and not the tree's.
        # An older tree has fewer of them.
        parts = [f"{p}.cpp" for p in parts if os.path.exists(os.path.join(src, f"{p}.cpp"))]
        for f in [*parts, *(p[:-3] + "h" for p in parts), "DesktopAudioDevice.h", *headers]:
            if os.path.exists(os.path.join(src, f)):
                shutil.copy(os.path.join(src, f), d)
        shutil.copy(os.path.join(src, "..", "fpp-json.h"), d)
        with open(os.path.join(d, "stubs.h"), "w") as f:
            f.write(STUBS)
        for stubbed in STUBBED:
            with open(os.path.join(d, stubbed), "w") as f:
                f.write('#pragma once\n#include "stubs.h"\n')
        with open(os.path.join(d, "StreamSlotManager.h"), "w") as f:
            f.write("#pragma once\nclass StreamSlotManager { public: static constexpr int MAX_SLOTS = 5; };\n")
        flags = {"asan": ["-fsanitize=address,undefined"], "tsan": ["-fsanitize=thread"],
                 "ubsan": ["-fsanitize=undefined"]}.get(sanitizer(), [])
        out = os.path.join(d, name)
        r = subprocess.run(["g++", "-std=gnu++20", "-g", "-O1", *flags, f"-I{d}", os.path.join(TOOLS, name + ".cpp"),
                            *(os.path.join(d, p) for p in parts), "-ljsoncpp", "-pthread", "-o", out],
                           capture_output=True, text=True)
        if r.returncode != 0:
            _tools[name] = RuntimeError(f"building {name} failed:\n" + r.stderr[-4000:])
            raise _tools[name]
        _tools[name] = out
    return _tools[name]


def tool():
    return build("desktopmixercheck", ["DesktopAudioMixer", "DesktopAudioGroups", "DesktopResampler", "DesktopPacedDevice"],
                 ["DesktopLiveAudio.h"])


def run_tool(path, *args, timeout=60):
    """{name: value} as the tool measured them."""
    env = dict(os.environ, ASAN_OPTIONS="halt_on_error=1:detect_leaks=0",
               UBSAN_OPTIONS="halt_on_error=1:print_stacktrace=1", TSAN_OPTIONS="halt_on_error=1")
    r = subprocess.run([path, *map(str, args)], capture_output=True, text=True, timeout=timeout, env=env)
    assert r.returncode == 0, f"{args}: exit {r.returncode}\n{r.stdout}\n{r.stderr[-3000:]}"
    return {k: float(v) for k, v in (line.split() for line in r.stdout.splitlines())}


def measure(*args, timeout=60):
    return run_tool(tool(), *args, timeout=timeout)


@pytest.mark.parametrize("rate", [8000, 11025, 16000, 24000, 32000, 44100, 48000, 96000, 192000])
def test_a_tone_is_itself_on_a_device_at_any_rate(rate):
    """A tone comes out of a device at `rate` as it went into the mixer, each
    piece of it asked for with the time it is really due, and the position
    given for the device is where it is: lights and MultiSync remotes go by
    those two."""
    for hz in (1000, 3000, 15000):
        if hz > rate * 0.42:
            continue
        m = measure("resample", rate, hz)
        assert m["error_db"] < -70, f"{hz} Hz tone: {m}"
        assert m["due_error_us"] < 2, f"{hz} Hz tone: {m}"
        assert m["position_error_frames"] <= 1, f"{hz} Hz tone: {m}"


def test_streams_add_up_and_the_volume_changes_without_a_click():
    """Two streams at once are their sum at FPP's volume, a change of volume
    is a ramp, and streams too loud together stay within full scale."""
    m = measure("mix")
    assert m["sum_error"] < 1e-5, m
    # The two tones move at most 0.11 from one frame to the next.
    assert m["largest_step"] < 0.12, m
    assert 0.99 < m["peak"] <= 1.0, m


def test_the_show_goes_on_without_a_device():
    """The only device is unplugged mid-song: a warning says there is no
    sound, and the song keeps its pace, so the lights do. Plugged in again,
    the sound is back and the warning is gone."""
    m = measure("unplug")
    assert m["playing"] == 1, m
    assert m["left"] == 1, m
    assert m["warnings_without_a_device"] == 1, m
    assert m["clock_changed"] == 1, m
    assert 47500 < m["timer_rate"] < 48500, m
    assert m["returned"] == 1, m
    assert m["warnings_after"] == 0, m


def test_sound_is_back_soon_after_the_device_is():
    """The only device is plugged in again: the sound is back within about a
    second.

    Regression: bc9fee8d3. With no device open, news of one was ignored until
    the next of the tries made every five seconds."""
    m = measure("unplug")
    assert m["returned"] == 1, m
    assert m["return_ms"] < 1500, m


def test_a_device_that_cannot_be_used_is_not_tried_over_and_over():
    """A device is there but can't be opened, and trying counts as a change
    of the devices, as it does on a Mac that is asleep. It is tried about
    once a second and no more, and used once it can be."""
    m = measure("refuse")
    assert 2 <= m["tries"] <= 5, m
    assert m["opened"] == 1, m
    assert m["warnings_after"] == 0, m


def test_sound_moves_to_the_device_it_should_be_on():
    """Sound follows the computer's default device, or the chosen one
    whatever the default is; a device that stops taking sound is opened
    again; and with nothing playing the device is let go."""
    m = measure("follow")
    assert all(m[k] == 1 for k in ("follows_the_default", "follows_the_setting", "keeps_the_chosen",
                                   "leaves_a_hung_device", "closed_when_idle")), m


def test_a_stream_is_not_used_once_removed():
    """Streams come and go 4000 times while the device's thread takes sound
    from them: none is touched after its removal returned (the sanitizer
    reports it), and many were in use, or this shows nothing."""
    m = measure("churn")
    assert m["pulled"] > 200, m


def test_cards_with_clocks_of_their_own_stay_together():
    """Four cards at three rates, up to 550 ppm apart in speed and up to
    214 ms in latency, all play the same moment of the sound at the same time:
    at once to within a millisecond, and once settled for good, with nothing
    dropped.

    Regression: f20e51a51. The silence before the sound counted as lost."""
    m = measure("drift", 120)
    for card in "bcd":
        assert m[f"early_worst_us_{card}"] < 1000, m
        assert m[f"worst_us_{card}"] < 150, m
        assert abs(m[f"mean_us_{card}"]) < 50, m
        assert m[f"silent_{card}"] == 0, m
        # Nor is anything counted as lost while the cards open, before the
        # sound starts; what is lost later is.
        assert m[f"dropouts_{card}"] == 0, m
        assert m[f"dropouts_late_{card}"] > 0, m
    # The reference runs 40 ppm fast; the others make up the difference.
    assert abs(m["ppm_b"] - (40 - 250)) < 20, m
    assert abs(m["ppm_c"] - (40 + 300)) < 20, m


def test_a_cards_delay_volume_and_sides_change_while_it_plays():
    """A card's delay, volume and channel mapping are what the group says,
    and changing them neither clicks nor reopens a device; one taken out of
    the group is closed and the other plays on."""
    m = measure("members")
    assert abs(m["delay_us"] - 12500) < 60, m
    assert abs(m["delay_changed_us"] - 20000) < 60, m
    assert abs(m["gain"] - 0.25) < 0.001, m
    # The tone itself moves 0.0013 from one frame to the next; the fade from
    # one delay to the other adds a little.
    assert m["largest_step"] < 0.002, m
    assert m["mono_difference"] == 0, m
    assert m["swapped_frames"] > 9000, m
    assert m["opened_once"] == 1 and m["b_closed"] == 1 and m["a_still_open"] == 1, m


@pytest.mark.parametrize("name,kind,freq,q,gain,rate,expect", [
    ("peaking", 0, 1000, 1, 6, 48000, {1000: 6, 50: 0, 12000: 0}),
    ("lowshelf", 1, 500, 0.7071, -12, 44100, {50: -12, 500: -6, 5000: 0}),
    ("highshelf", 2, 2000, 0.7071, 9, 48000, {50: 0, 2000: 4.5, 12000: 9}),
    ("lowpass", 3, 1000, 0.7071, 0, 96000, {50: 0, 1000: -3.01, 5000: -28}),
    ("highpass", 4, 1000, 0.7071, 0, 48000, {200: -28, 1000: -3.01, 12000: 0}),
    ("notch", 5, 1000, 2, 0, 48000, {50: 0, 1000: -60, 12000: 0}),
    ("bandpass", 6, 1000, 1, 0, 48000, {1000: 0, 50: -26, 12000: -23}),
    ("allpass", 7, 1000, 1, 0, 48000, {50: 0, 1000: 0, 12000: 0}),
])
def test_each_equalizer_filter_does_what_it_is_named_for(name, kind, freq, q, gain, rate, expect):
    """The level each filter leaves of a tone, as worked out by hand from what
    the filter is: full gain at a peak or on a shelf, half of it (in dB) at a
    shelf's corner, -3 dB at a cutoff and 12 dB an octave beyond."""
    m = measure("filter", kind, freq, q, gain, rate)
    for hz, db in expect.items():
        got = m[f"db_{hz}"]
        if db <= -60:
            assert got < db, (name, hz, m)
        else:
            assert abs(got - db) < (1.5 if db <= -20 else 0.15), (name, hz, m)


def test_input_groups_go_where_they_are_routed():
    """Two output groups, three streams.  Without input groups both play all
    three.  With them each plays what its routes bring it, at the level of the
    source, the input group and the route together; a stream that is in none
    plays everywhere still."""
    m = measure("routing")

    def hears(what, card, *levels):
        for i, level in enumerate(levels):
            assert abs(m[f"{what}_{card}{i + 1}"] - level) < 0.002, (what, card, i + 1, m)

    hears("all", "a", 1, 1, 1)
    hears("all", "b", 1, 1, 1)
    hears("routed", "a", 1, 0, 1)
    # 0.5 by one input group's route, and 0.25 at half volume by the other.
    hears("routed", "b", 0.5 + 0.125, 0.25, 1)
    # Each side of a tone is a quarter turn from the other: together, half as
    # loud each, they are 0.7071; and 6 dB more.
    hears("changed", "a", 0.7071 * 1.9953, 0, 0)
    hears("changed", "b", 0.7071 * 1.9953 * 0.5, 0, 0)
    hears("again", "a", 1, 1, 1)
    hears("again", "b", 1, 1, 1)
    assert abs(m["level_music"] - 0.1) < 0.002, m
    # The loudest moments of the two tones together, at half volume.
    assert 0.02 < m["level_talk"] <= 0.0376, m


def _stream(slot, **more):
    return {"type": "fppd_stream", "sourceId": f"fppd_stream_{slot}", **more}


def _bus(number, members, outputs, **more):
    return {"id": number, "name": f"Bus {number}", "enabled": True, "channels": 2, "members": members,
            "outputs": outputs, **more}


ALL = [1, 1, 1, 1, 1]
NONE = [0, 0, 0, 0, 0]


@pytest.mark.parametrize("name,buses,slot,a,b", [
    ("no input groups", [], 0, ALL, ALL),
    ("disabled", [_bus(1, [_stream(1)], [2], enabled=False)], 0, ALL, ALL),
    ("only an appliance's sources", [_bus(1, [{"type": "capture", "cardId": "x"}], [2])], 0, ALL, ALL),
    # The rest go where stream 1 goes.
    ("one group", [_bus(1, [_stream(1)], [1])], 0, ALL, NONE),
    ("two groups", [_bus(1, [_stream(1)], [1]), _bus(2, [_stream(2)], [2])], 0, [1, 0, 1, 1, 1], [0, 1, 0, 0, 0]),
    # Without a stream 1 to follow they play everywhere.
    ("stream 1 is free", [_bus(1, [_stream(2)], [2])], 0, [1, 0, 1, 1, 1], ALL),
    ("sent nowhere", [_bus(1, [_stream(1)], [])], 0, NONE, NONE),
    # A muted source is in the group all the same.
    ("muted source", [_bus(1, [_stream(1), _stream(2, mute=True)], [1, 2])], 0, [1, 0, 1, 1, 1], [1, 0, 1, 1, 1]),
    ("levels", [_bus(1, [_stream(1), _stream(2, volume=50)], [1, 2],
                     routing={"1": {"volume": 40}, "2": {"volume": 80, "mute": True}})], 0,
     [0.4, 0.2, 0.4, 0.4, 0.4], NONE),
    # A group's own volume is cubic, as an output group's is.
    ("group volume", [_bus(1, [_stream(1)], [1, 2], volume=50)], 0, [0.125] * 5, [0.125] * 5),
    ("group mute", [_bus(1, [_stream(1)], [1, 2], mute=True)], 0, NONE, NONE),
    # The calibration sound is heard on every output, wherever stream 5 goes.
    ("calibrating", [_bus(1, [_stream(1)], [1])], 5, ALL, [0, 0, 0, 0, 1]),
])
def test_the_saved_input_groups_say_who_hears_what(tmp_path, name, buses, slot, a, b):
    """The groups files as the web pages save them, and what the cards of two
    output groups then play of the five streams: as an appliance would."""
    (tmp_path / "pipewire-audio-groups.json").write_text(json.dumps({"groups": [
        {"id": 1, "name": "One", "enabled": True, "members": [{"cardId": "a"}]},
        {"id": 2, "name": "Two", "enabled": True, "members": [{"cardId": "b"}]}]}))
    if buses:
        (tmp_path / "pipewire-input-groups.json").write_text(json.dumps({"inputGroups": buses}))
    m = measure("files", tmp_path, slot)
    for card, levels in (("a", a), ("b", b)):
        for i, level in enumerate(levels):
            assert abs(m[f"{card}{i + 1}"] - level) < 0.004, (name, card, i + 1, m)


def test_a_microphone_and_a_network_stream_play_where_an_input_group_sends_them(tmp_path):
    """Live inputs are heard in the output groups of the input group they are
    in, at its level, and nowhere else: not in a group it isn't sent to, and
    not everywhere, as a media stream in no input group is.  One there is no
    such thing as is silent, and leaves the rest alone."""
    (tmp_path / "pipewire-audio-groups.json").write_text(json.dumps({"groups": [
        {"id": 1, "name": "One", "enabled": True, "members": [{"cardId": "a"}]},
        {"id": 2, "name": "Two", "enabled": True, "members": [{"cardId": "b"}]}]}))

    def hears(buses):
        (tmp_path / "pipewire-input-groups.json").write_text(json.dumps({"inputGroups": buses}))
        m = measure("files", tmp_path, 0)
        return [round(m[k], 2) for k in ("a_mic", "b_mic", "a_stream", "b_stream", "a1", "b1")]

    mic = {"type": "capture", "cardId": "mic", "volume": 50}
    stream = {"type": "vban_receive", "instanceId": 3}
    assert hears([]) == [0, 0, 0, 0, 1, 1]
    half = hears([_bus(1, [mic], [2])])
    assert half[0] == 0 and 0 < half[1] < 1 and half[2:] == [0, 0, 1, 1], half
    assert hears([_bus(1, [stream], [1]), _bus(2, [stream, _stream(1)], [2])]) == [0, 0, 1, 1, 0, 1]
    assert hears([_bus(1, [dict(mic, mute=True), dict(stream, instanceId=4), {"type": "capture", "cardId": "gone"}],
                       [1, 2])]) == [0, 0, 0, 0, 1, 1]


def test_a_stream_sent_over_the_network_plays_like_a_card():
    """A network stream in an output group plays what the group plays, and the
    show goes by the sound card, even one listed after it.  On its own it plays
    too."""
    m = measure("links")
    assert abs(m["both_link"] - 1) < 0.002 and abs(m["both_card"] - 0.5) < 0.002, m
    assert m["both_goes_by_card"] == 1, m
    assert abs(m["alone_link"] - 1) < 0.002 and m["alone_card"] == 0 and m["alone_goes_by_card"] == 0, m


def test_a_preset_change_in_a_song_does_not_click():
    """Routes made and cut, levels, EQ, mono and whole input groups changed
    while a song plays: every one of them fades, no card stops for it, and it
    ends up as the last one says."""
    m = measure("presets")
    assert m["changes"] == 11, m
    # The tone itself moves 0.0013 from one frame to the next at full level.
    assert m["largest_step"] < 0.006, m
    assert abs(m["a_after"] - 0.5) < 0.001 and abs(m["b_after"] - 0.5) < 0.001, m
    assert m["dropouts"] == 0 and m["opened_once"] == 1, m


def test_the_other_cards_play_on_when_the_one_they_follow_is_unplugged():
    """The card the show goes by is unplugged mid-song: another takes over
    with no break in what it or the third plays, and the mix keeps its pace.
    Plugged in again, the first is back in step with them."""
    m = measure("handover")
    assert m["clock_changed"] == 1 and m["warnings_while_away"] == 1, m
    assert m["largest_step_b"] < 0.0016 and m["largest_step_c"] < 0.0017, m
    assert m["worst_jump_us"] < 1000, m
    assert m["rejoined"] == 1 and m["others_opened_once"] == 1 and m["warnings_after"] == 0, m
    assert m["largest_step_after"] < 0.0017, m
    assert m["worst_us_b"] < 150 and m["worst_us_c"] < 150, m


def test_the_default_output_plays_when_a_groups_cards_are_all_away():
    """A group none of whose cards is connected (one made on another
    computer, say) plays on the default output, with a warning, until one is."""
    m = measure("missing")
    assert m["default_plays"] == 1 and m["warnings"] == 1, m
    assert m["own_plays"] == 1 and m["warnings_after"] == 0, m
