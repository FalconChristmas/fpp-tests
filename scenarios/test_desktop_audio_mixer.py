"""The mixer FPP plays its sound through on a desktop computer
(DesktopAudioMixer), built from the tree under test and run against simulated
sound devices (tools/desktopmixercheck.cpp): there is no such device in
Docker, and fppd only uses it where there is no PipeWire.

Feature: 6c2ffa6f9.
"""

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
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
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
inline int64_t MonotonicNs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}
inline long long GetMonotonicTimeMS() { return MonotonicNs() / 1000000; }
inline void SetThreadName(const std::string&) {}
inline int getSettingInt(const char*) { return 1; }
struct AudioOutputStream { static void WakeWorker() {} };
"""
STUBBED = ["fpp-pch.h", "Warnings.h", "common.h", "common_mini.h", "log.h", "mediaoutput.h",
           "settings.h", "config.h", "AudioOutputStream.h"]

_tool = None


def tool():
    """tools/desktopmixercheck.cpp with the tree's mixer, once per run."""
    global _tool
    if _tool is None:
        src = os.path.join(os.environ["FPP_TREE"], "src", "mediaoutput")
        d = tempfile.mkdtemp(prefix="desktopmixercheck-")
        # Copied, so that their includes find the stand-ins and not the tree's.
        for f in ("DesktopAudioMixer.cpp", "DesktopAudioMixer.h", "DesktopAudioDevice.h"):
            shutil.copy(os.path.join(src, f), d)
        with open(os.path.join(d, "stubs.h"), "w") as f:
            f.write(STUBS)
        for name in STUBBED:
            with open(os.path.join(d, name), "w") as f:
                f.write('#pragma once\n#include "stubs.h"\n')
        with open(os.path.join(d, "StreamSlotManager.h"), "w") as f:
            f.write("#pragma once\nclass StreamSlotManager { public: static constexpr int MAX_SLOTS = 5; };\n")
        flags = {"asan": ["-fsanitize=address,undefined"], "tsan": ["-fsanitize=thread"],
                 "ubsan": ["-fsanitize=undefined"]}.get(sanitizer(), [])
        out = os.path.join(d, "desktopmixercheck")
        r = subprocess.run(["g++", "-std=gnu++20", "-g", "-O1", *flags, f"-I{d}",
                            os.path.join(TOOLS, "desktopmixercheck.cpp"), os.path.join(d, "DesktopAudioMixer.cpp"),
                            "-pthread", "-o", out], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("building desktopmixercheck failed:\n" + r.stderr[-4000:])
        _tool = out
    return _tool


def measure(*args, timeout=60):
    """{name: value} as the tool measured them."""
    env = dict(os.environ, ASAN_OPTIONS="halt_on_error=1:detect_leaks=0",
               UBSAN_OPTIONS="halt_on_error=1:print_stacktrace=1", TSAN_OPTIONS="halt_on_error=1")
    r = subprocess.run([tool(), *map(str, args)], capture_output=True, text=True, timeout=timeout, env=env)
    assert r.returncode == 0, f"{args}: exit {r.returncode}\n{r.stdout}\n{r.stderr[-3000:]}"
    return {k: float(v) for k, v in (line.split() for line in r.stdout.splitlines())}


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
