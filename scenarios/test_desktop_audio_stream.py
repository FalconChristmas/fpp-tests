"""A song's place when the sound device of a desktop computer changes or
stalls under it (DesktopOutputStream), with the tree's own code and a
simulated device (tools/desktopstreamcheck.cpp): Docker has no such device.

At 48 kHz: 480 frames are 10 ms.

Regression: 809acfd58. Another device dropped all the sound the stream had in
hand, about 115 ms, and the song went on that much ahead of its place.
"""

import os
import subprocess
import tempfile

import pytest

from fseq import _sanitizer_flags

pytestmark = pytest.mark.fpp11

TOOLS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools")

_tool = None


def tool():
    """tools/desktopstreamcheck.cpp with the tree's stream, once per run."""
    global _tool
    if _tool is None:
        src = os.path.join(os.environ["FPP_TREE"], "src")
        out = os.path.join(tempfile.mkdtemp(prefix="desktopstreamcheck-"), "desktopstreamcheck")
        gst = subprocess.run(["pkg-config", "--cflags", "--libs", "gstreamer-1.0", "gstreamer-app-1.0"],
                             capture_output=True, text=True, check=True).stdout.split()
        mo = os.path.join(src, "mediaoutput")
        r = subprocess.run(["g++", "-std=gnu++20", "-O1", "-g", "-fno-access-control",
                            *_sanitizer_flags(os.path.join(src, "libfpp.so")), f"-I{src}", f"-I{mo}",
                            "-I/usr/include/jsoncpp", "-include", os.path.join(src, "fpp-pch.h"),
                            os.path.join(TOOLS, "desktopstreamcheck.cpp"),
                            *(f for f in (os.path.join(mo, n) for n in (
                                "DesktopOutputStream.cpp", "DesktopAudioMixer.cpp",
                                "DesktopResampler.cpp", "DesktopPacedDevice.cpp")) if os.path.exists(f)),
                            f"-L{src}", "-lfpp", f"-Wl,-rpath,{src}", *gst, "-pthread", "-o", out],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("building desktopstreamcheck failed:\n" + r.stderr[-4000:])
        _tool = out
    return _tool


def played(queued, *blocks):
    """What the device was given: [("sound", first frame, count) or
    ("silence", count)]."""
    env = dict(os.environ, ASAN_OPTIONS="halt_on_error=1:detect_leaks=0", TSAN_OPTIONS="halt_on_error=1")
    r = subprocess.run([tool(), str(queued), *map(str, blocks)], capture_output=True, text=True, timeout=30, env=env)
    assert r.returncode == 0, f"exit {r.returncode}\n{r.stderr[-3000:]}"
    return [(k, *map(int, v)) for k, *v in (line.split() for line in r.stdout.splitlines())]


def test_sound_is_unbroken_on_a_steady_device():
    """Blocks of any size that follow on, give or take a few ms of jitter in
    when the device says they are heard, are the song and nothing else."""
    assert played(48000, 480, 512, "480:3", "37:-3", "480:-4", "480:4") == [("sound", 0, 2469)]


@pytest.mark.parametrize("ms", [11, 45, 100])
def test_a_new_device_picks_the_song_up_in_its_place(ms):
    """The next block is heard `ms` late: just that much of the song is
    passed over, and what is in hand behind it still plays."""
    lost = ms * 48
    assert played(9600, 480, 480, f"480:{ms}", 480) == [("sound", 0, 960), ("sound", 960 + lost, 960)]


def test_a_device_heard_sooner_waits_for_the_song():
    """The next block is heard 25 ms sooner than it would have been: 25 ms
    of silence, over as many blocks as that takes, then the very next
    frame."""
    assert played(9600, 480, 480, "480:-25", 480, 480, 480) == \
        [("sound", 0, 960), ("silence", 1200), ("sound", 960, 720)]


def test_a_second_change_while_waiting_comes_out_even():
    """25 ms sooner, and 10 ms into waiting that out, 25 ms later again: the
    song is where it would have been without either, and the rest of the
    wait is off.

    Regression: 674a3d6c0. The wait still played out in full."""
    # Heard at 20 ms and for 10 ms: silence; the next is heard at 30 ms, when
    # frame 480 + 480 * 3 of an unbroken song would be.
    out = played(9600, 480, 480, "480:-25", "480:25", 480)
    assert out[:2] == [("sound", 0, 960), ("silence", 480)], out
    assert out[2:] == [("sound", 1440, 960)], out


def test_more_lost_than_there_is_in_hand():
    """A device takes over 200 ms late with 100 ms of the song in hand: it
    can't be made up for, so the song goes on with what comes next, all of
    it."""
    assert played(960 + 4800, 480, 480, "480:200", "+960", 480, 480) == \
        [("sound", 0, 960), ("silence", 480), ("sound", 5760, 960)]
