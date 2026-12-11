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
    """SECONDS of 3840x2160 at FPS H.265 with a tone track."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-y",
                        "-f", "lavfi", "-i", f"testsrc2=size=3840x2160:rate={FPS}:duration={SECONDS}",
                        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={SECONDS}",
                        "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", pix_fmt, "-tag:v", "hvc1",
                        "-x265-params", "log-level=error", "-c:a", "aac", "-shortest", path],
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
