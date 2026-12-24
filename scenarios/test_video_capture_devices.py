"""USB cameras and capture cards as video input sources (V4L2Device,
VideoInputManager): the mode fppd picks of those the camera offers, the
controls it sets, and what a show does when the camera fails.

The camera is fakev4l2.c, a stand-in for the kernel's driver; GStreamer's own
v4l2src captures from it. test_video's overlay model shows what arrives.
"""

import errno
import os
import subprocess
import time

import pytest

import ddp
import fakev4l2 as cam
import frames as framelib
import fseq
from show import playlist, sequence_entry, status
from test_command_socket import send
from test_video import (H, MODEL, SOURCE, W, input_preview, input_warnings, overlay_consumer, pixels,
                        setup, source, wait_for_bars)

FAILED = "Video input 'Test' failed to start"


def capture(fppd, shown=True, **extra):
    """The source set up on the camera, shown by the overlay model unless
    `shown` is False."""
    setup(fppd, [overlay_consumer(SOURCE)] if shown else [], [source("v4l2src", device=cam.DEVICE, **extra)])


def camera_log(fppd):
    return "\n".join(line for line in fppd.log().splitlines() if "VideoInputManager" in line or "V4L2Device" in line)


WEBCAM = [("YUYV", [cam.size(640, 480, 30, 15), cam.size(1280, 720, 10)]),
          ("UYVY", [cam.size(1280, 720, 60, 30, 15), cam.size(1920, 1080, 30)])]


@pytest.mark.parametrize("offered,asked,captured,said", [
    # Offered as asked, though a smaller or earlier mode would do.
    (WEBCAM, (1280, 720, 30), "UYVY 1280x720 1/30", "capturing UYVY 1280x720@30"),
    # Not offered: the smallest that covers it, at the slowest rate that does.
    (WEBCAM, (800, 600, 12), "UYVY 1280x720 1/15",
     "has no 800x600@12 mode; capturing UYVY 1280x720@15 and converting"),
    # The size matters more than the rate: 10 fps 1280x720 comes first in the list.
    (WEBCAM[:1], (1280, 720, 30), "YUYV 1280x720 1/10",
     "has no 1280x720@30 mode; capturing YUYV 1280x720@10 and converting"),
    # Larger than any: the largest.
    (WEBCAM, (3840, 2160, 30), "UYVY 1920x1080 1/30",
     "has no 3840x2160@30 mode; capturing UYVY 1920x1080@30 and converting"),
    # Faster than any: the fastest.
    (WEBCAM[:1], (640, 480, 60), "YUYV 640x480 1/30",
     "has no 640x480@60 mode; capturing YUYV 640x480@30 and converting"),
    # A capture card's NTSC rate is asked for exactly.
    ([("YUYV", [cam.size(640, 480, (30000, 1001), 15)])], (640, 480, 25), "YUYV 640x480 1001/30000",
     "capturing YUYV 640x480@30"),
    # Ranges: the largest size at the highest rate.
    ([("YUYV", [cam.sizes("stepwise", (160, 120), (640, 480), (16, 8), 5, 30)])], (320, 240, 10),
     "YUYV 640x480 1/30", "has no 320x240@10 mode; capturing YUYV 640x480@30 and converting"),
    ([("YUYV", [cam.sizes("continuous", (160, 120), (800, 600), (1, 1), 5, 25)])], (320, 240, 10),
     "YUYV 800x600 1/25", "has no 320x240@10 mode; capturing YUYV 800x600@25 and converting"),
    # No rates given: the size is still held to, the rate left to the camera.
    ([("YUYV", [cam.size(320, 240), cam.size(640, 480)])], (640, 480, 30), "YUYV 640x480 1/30",
     "has no 640x480@30 mode; capturing YUYV 640x480@0 and converting"),
], ids=["exact", "covering", "size-before-rate", "too-large", "too-fast", "ntsc",
        "stepwise", "continuous", "no-rates"])
def test_a_camera_captures_in_the_offered_mode_nearest_to_the_one_configured(
        fppd, audio, offered, asked, captured, said):
    """A camera whose modes are, and aren't, the size and rate the source is
    configured for: it is started in the mode that needs the least
    converting -- the smallest that covers the size, then the slowest that
    covers the rate, else the nearest below -- the log says what is captured
    instead of what was asked for, and the model shows the picture."""
    camera = cam.Camera(fppd, [cam.fmt(f, *s) for f, s in offered])
    w, h, fps = asked
    capture(fppd, width=w, height=h, framerate=fps)
    fppd.start(**camera.start_args())
    wait_for_bars(fppd, timeout=25)
    assert camera.streams() == [captured], camera_log(fppd)
    assert any(line.endswith(f"{cam.DEVICE} {said}") for line in fppd.log().splitlines()), camera_log(fppd)


def one_frame(path, encoder):
    """A single 320x240 frame of the bars, compressed."""
    r = subprocess.run(["gst-launch-1.0", "-q", "videotestsrc", "num-buffers=1", "pattern=smpte", "!",
                        "video/x-raw,format=I420,width=320,height=240,framerate=10/1", "!", *encoder, "!",
                        "filesink", f"location={path}"], capture_output=True, text=True, timeout=60)
    if r.returncode:
        pytest.skip(f"cannot make a {encoder[0]} frame: {r.stderr.strip()[-300:]}")
    return path


def shows_grey_bars(fppd):
    """The bars as greys, each darker than the last."""
    row = pixels(fppd)[H // 3]
    greys = [row[int((i + 0.5) * W / 7)] for i in range(7)]
    return (all(max(p) - min(p) < 12 for p in greys)
            and all(a[1] > b[1] + 5 for a, b in zip(greys, greys[1:])))


@pytest.mark.parametrize("fourcc", ["YUYV", "UYVY", "NV12", "YU12", "YV12", "RGB3", "BGR3", "GREY", "MJPG",
                                    "JPEG", "H264", "VP80", "nosizes"])
def test_a_cameras_picture_comes_in_right_in_each_pixel_format(fppd, audio, fourcc):
    """A camera with a single pixel format, for each fppd can ask for by
    name, and two it can't pin (VP8, which it has no name for, and a capture
    card that doesn't list its sizes): the model shows the bars in
    their own colours. A format taken for another shows the wrong ones, or
    nothing: the camera has no other to fall back to."""
    file = ""
    if fourcc in ("MJPG", "JPEG", "H264", "VP80", "nosizes"):
        encoder = {"H264": ["openh264enc"], "VP80": ["vp8enc", "deadline=1"]}.get(fourcc, ["jpegenc"])
        file = one_frame(os.path.join(fppd.media, "tmp", "frame"), encoder)
    formats = [cam.fmt("MJPG" if fourcc == "nosizes" else fourcc, cam.size(320, 240, 10), file=file)]
    if fourcc == "nosizes":
        formats[0].insert(1, "nosizes")
    camera = cam.Camera(fppd, formats)
    capture(fppd)
    fppd.start(**camera.start_args())
    if fourcc == "GREY":
        fppd.wait_for(lambda: shows_grey_bars(fppd), timeout=25, interval=0.2, what="the bars, in grey")
    else:
        wait_for_bars(fppd, timeout=25)
    said = {"VP80": "best mode is VP80 (no caps mapping), letting the device pick its own",
            "nosizes": "enumerated no capture modes, letting the device pick its own"}
    assert f"{cam.DEVICE} {said.get(fourcc, f'capturing {fourcc} 320x240@10')}" in fppd.log(), camera_log(fppd)


ALL_FOUR = {"powerLineFrequency": 2, "exposureMode": "manual", "exposureTime100us": 100, "dynamicFramerate": 0}
POWER, HOLD_RATE = ("power_line_frequency", 2), ("exposure_dynamic_framerate", 0)
MANUAL, SHUTTER = ("auto_exposure", 1), ("exposure_time_absolute", 100)


def test_a_cameras_settings_are_set_before_it_streams_and_again_once_it_does(fppd, audio):
    """A camera set to 60 Hz mains, a manual 10 ms shutter and a steady frame
    rate: all four controls are written before the camera starts, the
    shutter last (the camera refuses one while its exposure is automatic),
    and again once it streams, for a camera that forgets them on starting."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))], cam.webcam_controls())
    capture(fppd, **ALL_FOUR)
    fppd.start(**camera.start_args())
    wait_for_bars(fppd, timeout=25)
    want = [POWER, HOLD_RATE, MANUAL, SHUTTER]
    fppd.wait_for(lambda: len(camera.controls_set()) >= 8, what="the controls to be set a second time")
    assert camera.controls_set() == want * 2
    log = camera.log()
    start = next(i for i, line in enumerate(log) if line.startswith("streamon"))
    assert sum(line.startswith("control") for line in log[:start]) == 4, log
    assert ("Source 'Test' device controls: power_line_frequency=2, exposure_dynamic_framerate=0, "
            "auto_exposure=1 (manual), exposure_time_absolute=100") in fppd.log(), camera_log(fppd)
