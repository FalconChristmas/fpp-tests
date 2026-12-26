"""4K H.265 video on a Pi 5's HDMI output, untiled by the Pi 5's ISP.

The Pi 5's H.265 decoder (v4l2slh265dec, rpi-hevc-dec) writes only Broadcom
SAND tiled frames, which the display can't scan out. Untiling them on the CPU
(videoconvert) takes more than a whole core at 3840x2160 and can't keep up
with 60 fps. The PiSP back end (pispconvert, gstreamer1.0-pispconvert) does
it in hardware.

Hardware-only: needs a Pi 5 (the H.265 decoder and the ISP), the
gstreamer1.0-pispconvert package, a display connected on HDMI-A-1 with its
card's DRM master free (stop the device's fppd for the run if it drives the
display), and ffmpeg with libx265 to make the clips. Skipped elsewhere,
Docker included. Verified with run-local.sh on a Pi 5 with a 1080p display:
fails at 2a6266226^ (no ISP, 148 and 1 of 480 frames shown, fppd at a whole
core), passes at 2a6266226 (480 of 480, about a fifth of a core).
"""

import fcntl
import glob
import os
import re
import shutil
import subprocess
import time

import pytest


CONNECTOR = "HDMI-A-1"
SECONDS = 8
FPS = 60

DRM_IOCTL_SET_MASTER = 0x641E
DRM_IOCTL_DROP_MASTER = 0x641F


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return ""


def why_not_device():
    """Why this device can't run the scenario, or None."""
    cards = [os.path.basename(os.path.dirname(s)).split("-")[0]
             for s in glob.glob(f"/sys/class/drm/card*-{CONNECTOR}/status") if read(s) == "connected"]
    if not cards:
        return f"needs a display connected on {CONNECTOR}"
    if not shutil.which("gst-inspect-1.0"):
        return "no gst-inspect-1.0"
    for element, why in (("v4l2slh265dec", "no stateless V4L2 H.265 decoder (a Pi 5's)"),
                         ("pispconvert", "no pispconvert (gstreamer1.0-pispconvert)")):
        if subprocess.run(["gst-inspect-1.0", "--exists", element]).returncode:
            return why
    if not any(read(m).startswith("pispbe") for m in glob.glob("/sys/bus/media/devices/*/model")):
        return "no PiSP back end (a Pi 5's ISP)"
    card = "/dev/dri/" + cards[0]
    try:
        fd = os.open(card, os.O_RDWR)
    except OSError as e:
        return f"cannot open {card}: {e}"
    try:
        fcntl.ioctl(fd, DRM_IOCTL_SET_MASTER)
        fcntl.ioctl(fd, DRM_IOCTL_DROP_MASTER)
    except OSError:
        return f"another process is DRM master on {card} (stop the device's fppd for the run)"
    finally:
        os.close(fd)
    return None


def make_hevc(path, pix_fmt):
    """SECONDS of 3840x2160 at FPS H.265 with a tone track. Made once per
    run and copied after that: an encode takes about a minute."""
    import tempfile
    cached = os.path.join(tempfile.gettempdir(), f"fpp-tests-hevc4k-{pix_fmt}-{SECONDS}s.mp4")
    if not os.path.exists(cached):
        encode_hevc(cached + ".part", pix_fmt)
        os.rename(cached + ".part", cached)
    shutil.copy(cached, path)


def encode_hevc(path, pix_fmt):
    r = subprocess.run(["ffmpeg", "-v", "error", "-y",
                        "-f", "lavfi", "-i", f"testsrc2=size=3840x2160:rate={FPS}:duration={SECONDS}",
                        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={SECONDS}",
                        "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", pix_fmt, "-tag:v", "hvc1",
                        "-x265-params", "log-level=error", "-c:a", "aac", "-shortest", "-f", "mp4", path],
                       capture_output=True, text=True, timeout=600)
    if r.returncode:
        pytest.skip(f"cannot make a 4K H.265 video (ffmpeg, libx265): {r.stderr.strip()[-300:]}")


def open_devices(pid):
    """The names of the V4L2 devices the process has open."""
    names = set()
    for fd in glob.glob(f"/proc/{pid}/fd/*"):
        try:
            dev = os.readlink(fd)
        except OSError:
            continue
        if dev.startswith("/dev/video"):
            names.add(read(f"/sys/class/video4linux/{os.path.basename(dev)}/name"))
    return names


def cpu_seconds(pid):
    """User plus system CPU time the process (all its threads) has used."""
    fields = read(f"/proc/{pid}/stat").rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


NOT_HERE = why_not_device()


@pytest.mark.skipif(NOT_HERE is not None, reason=NOT_HERE or "")
@pytest.mark.parametrize("depth,pix_fmt", [(8, "yuv420p"), (10, "yuv420p10le")])
def test_a_4k60_h265_video_on_a_pi5_is_untiled_by_the_isp(fppd, audio, depth, pix_fmt):
    """Play Media of a 3840x2160 60 fps H.265 video (8- and 10-bit) to the
    HDMI output of a Pi 5: the decoder's tiled frames go through the ISP,
    every frame reaches the display, and fppd stays well under a core.

    Regression: 2a6266226 (#3257). fppd untiled every 4K frame on the CPU
    with videoconvert: more than a whole core, and only about half the
    frames reached the display -- the video played choppy. The fix puts
    pispconvert between the decoder and the display, and has the decoder
    hand it DMABufs, so no frame is copied or untiled on the CPU.
    """
    video = f"Hevc4k{depth}.mp4"
    make_hevc(os.path.join(fppd.media, "videos", video), pix_fmt)
    fppd.settings(DisableFakeNetworkBridges="1", VideoOutput=CONNECTOR, LogLevel_MediaOut="debug")
    fppd.start()
    fppd.command("Play Media", video, "1", "0", "1", CONNECTOR)
    pid = fppd.proc.pid
    fppd.wait_for(lambda: "rpi-hevc-dec" in open_devices(pid), timeout=15,
                  what="fppd to decode the video with the hardware H.265 decoder (precondition)")
    time.sleep(1.5)  # past the start, onto steady playback
    devices = open_devices(pid)
    t0, c0 = time.monotonic(), cpu_seconds(pid)
    time.sleep(4)
    cpu = (cpu_seconds(pid) - c0) / (time.monotonic() - t0)

    def shown():
        m = re.search(rf"VideoDisplay {CONNECTOR}: closing \(\w+\) after (\d+) frames", fppd.log())
        return int(m.group(1)) if m else None
    frames = fppd.wait_for(shown, timeout=SECONDS + 20, interval=0.5, what="the video to play to its end")

    isp = sorted(d for d in devices if d.startswith("pispbe-"))
    summary = (f"ISP devices open: {isp or 'none'}; {frames} of {SECONDS * FPS} frames shown; "
               f"fppd at {cpu:.0%} of a core")
    print(summary)
    problems = []
    if not isp:
        problems.append("the decoder's tiled frames did not go through the ISP")
    if frames < SECONDS * FPS * 0.9:
        problems.append("frames were dropped: the video played choppy")
    if cpu >= 0.6:
        problems.append("fppd's CPU use says the frames were untiled on the CPU")
    assert not problems, "; ".join(problems) + f" ({summary})"


def tracer_env(fppd, name):
    """fppd's environment for one of the GStreamer tracers next to this file
    (<name>.c), and the tracer's log."""
    import shims
    flags = subprocess.run(["pkg-config", "--cflags", "--libs", "gstreamer-1.0"], capture_output=True, text=True)
    if flags.returncode:
        pytest.skip("the GStreamer development files are not installed")
    so = shims.build(f"{name}.c", libs=tuple(flags.stdout.split()))
    plugins = os.path.join(fppd.media, "tmp", f"{name}-plugin")
    os.makedirs(plugins, exist_ok=True)
    os.symlink(so, os.path.join(plugins, f"libgst{name}.so"))
    log = os.path.join(fppd.media, "tmp", f"{name}.log")
    path = ":".join(p for p in (plugins, os.environ.get("GST_PLUGIN_PATH")) if p)
    return log, {"GST_TRACERS": name, "GST_PLUGIN_PATH": path, f"{name.upper()}_LOG": log}


@pytest.mark.skipif(NOT_HERE is not None, reason=NOT_HERE or "")
def test_the_isp_never_writes_over_a_frame_on_its_way_to_the_display(fppd, audio):
    """Play Media of a 3840x2160 60 fps H.265 video to the HDMI output of a
    Pi 5, with every frame followed from the ISP to the display (the
    heldframes tracer): none changes on the way, or while the display still
    holds it.

    Regression: 3b0f89f0b (#3257, after 2a6266226). pispconvert writes its
    frames round-robin into four buffers of its own, and hands each one
    downstream with nothing to say when it is free. More than four were
    often held between the ISP and the display (a queue, the persistent
    display's hand-off, the frame on screen and the one waiting for the
    flip), so the ISP wrote new frames over held ones: on screen, the
    picture tore in the ISP's tiles. Verified with run-local.sh on a Pi 5
    with a 1080p display: 477 of 480 frames written over at 3b0f89f0b^, none at
    3b0f89f0b. The tracer costs CPU, so this test asserts nothing on the frame
    rate or fppd's CPU use (the test above does).
    """
    make_hevc(os.path.join(fppd.media, "videos", "Hevc4k.mp4"), "yuv420p")
    fppd.settings(DisableFakeNetworkBridges="1", VideoOutput=CONNECTOR, LogLevel_MediaOut="debug")
    log, env = tracer_env(fppd, "heldframes")
    fppd.start(extra_env=env)
    fppd.command("Play Media", "Hevc4k.mp4", "1", "0", "1", CONNECTOR)
    fppd.wait_for(lambda: re.search(rf"VideoDisplay {CONNECTOR}: closing \(\w+\) after \d+ frames", fppd.log()),
                  timeout=SECONDS + 30, interval=0.5, what="the video to play to its end")
    lines = read(log).split("\n")
    torn = lines.count("torn")
    isp = max([int(l.split()[1]) for l in lines if l.startswith("isp ")] or [0])
    checked = max([int(l.split()[1]) for l in lines if l.startswith("checked ")] or [0])
    summary = f"{isp} frames out of the ISP, {checked} checked at the display, {torn} written over"
    print(summary)
    assert isp >= SECONDS * FPS // 2 and checked >= SECONDS * FPS // 2, \
        f"precondition: the frames were not followed from the ISP to the display ({summary})"
    assert not torn, f"the ISP wrote frames over ones on their way to the display or on it: {summary}"


@pytest.mark.skipif(NOT_HERE is not None, reason=NOT_HERE or "")
def test_a_few_late_frames_do_not_freeze_a_4k_h265_video(fppd, audio):
    """Play Media of a 3840x2160 60 fps H.265 video to the HDMI output of a
    Pi 5, with five frames in a row held up by 80 ms each on their way out of
    the ISP (the slowisp tracer): the picture catches up and plays to the end.

    Regression: 11d8a2124. Since 3b0f89f0b fppd holds the ISP back until the
    next of its four buffers is free, and the display keeps its last frame
    until a newer one is shown. The late frames were dropped after the ISP, so
    the ISP waited for the very frame on screen: the picture froze for good,
    and after 5 s the stall watchdog stopped the video. Seen by chance on the
    CI Pi 5 (26 of 480 frames shown). Verified with run-local.sh on a CM5, its
    HDMI port forced on with no display: 59 of 480 frames at 11d8a2124^, 441
    and 444 at 11d8a2124.
    """
    make_hevc(os.path.join(fppd.media, "videos", "Hevc4k.mp4"), "yuv420p10le")
    fppd.settings(DisableFakeNetworkBridges="1", VideoOutput=CONNECTOR, LogLevel_MediaOut="debug")
    log, env = tracer_env(fppd, "slowisp")
    fppd.start(extra_env={**env, "SLOWISP": "60 5 80"})
    fppd.command("Play Media", "Hevc4k.mp4", "1", "0", "1", CONNECTOR)

    def shown():
        m = re.search(rf"VideoDisplay {CONNECTOR}: closing \(\w+\) after (\d+) frames", fppd.log())
        return int(m.group(1)) if m else None
    frames = fppd.wait_for(shown, timeout=SECONDS + 30, interval=0.5, what="the video to end")
    slowed = read(log).count("slow ")
    summary = f"{slowed} frames slowed, {frames} of {SECONDS * FPS} shown"
    print(summary)
    # A picture that froze lets only the first few of the slow frames through.
    assert slowed, f"precondition: no frame out of the ISP was slowed ({summary})"
    assert frames >= SECONDS * FPS * 0.8, f"the picture froze after a few late frames ({summary})"
