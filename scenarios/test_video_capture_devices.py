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


def refused(control, name):
    """The webcam's `control`, answering EIO when it is set."""
    lines = {"power_line": (cam.POWER_LINE, cam.MENU, 0, 2, 1, (0, 1, 2), "-"),
             "exposure": (cam.EXPOSURE_AUTO, cam.MENU, 0, 3, 3, (1, 3), "-"),
             "exposure_time": (cam.EXPOSURE_ABSOLUTE, cam.INTEGER, 3, 2047, 250, (), "-"),
             "priority": (cam.AUTO_PRIORITY, cam.BOOLEAN, 0, 1, 1, (), "-")}[control]
    cid, kind, low, high, default, items, needs = lines
    return {control: cam.control(cid, name, kind, low, high, default, items, errno=errno.EIO, needs=needs)}


EIO, EACCES = errno.EIO, errno.EACCES


@pytest.mark.parametrize("has,asked,written,said", [
    # Settings left at the camera's own, or that make no sense: hands off.
    ({}, {}, [], None),
    ({}, {"powerLineFrequency": 7, "exposureMode": "sunny", "exposureTime100us": 0, "dynamicFramerate": 5}, [], None),
    # "Automatic" and "manual" are whichever of their kinds the camera has.
    ({}, {"exposureMode": "auto", "dynamicFramerate": 1, "exposureTime100us": 100},
     [("exposure_dynamic_framerate", 1), ("auto_exposure", 3)], "auto_exposure=3 (auto)"),
    ({"exposure": cam.control(cam.EXPOSURE_AUTO, "auto_exposure", cam.MENU, 0, 1, 0, items=(0, 1))},
     {"exposureMode": "auto"}, [("auto_exposure", 0)], "auto_exposure=0 (auto)"),
    ({"exposure": cam.control(cam.EXPOSURE_AUTO, "auto_exposure", cam.MENU, 0, 2, 0, items=(0, 2))},
     ALL_FOUR, [POWER, HOLD_RATE, ("auto_exposure", 2), SHUTTER], "auto_exposure=2 (manual)"),
    ({"exposure": cam.control(cam.EXPOSURE_AUTO, "auto_exposure", cam.MENU, 0, 3, 3, items=(0, 3))},
     ALL_FOUR, [POWER, HOLD_RATE, SHUTTER + (EACCES,)], "offers no 'manual' exposure mode"),
    # A shutter the camera can't do: the nearest it can.
    ({}, {"exposureMode": "manual", "exposureTime100us": 5000}, [MANUAL, ("exposure_time_absolute", 2047)],
     "clamped exposure_time_absolute 5000 -> 2047 (range 3-2047)"),
    ({}, {"exposureMode": "manual", "exposureTime100us": 1}, [MANUAL, ("exposure_time_absolute", 3)],
     "clamped exposure_time_absolute 1 -> 3 (range 3-2047)"),
    # A 50 Hz only camera; and cameras without some control, or any.
    ({"power_line": cam.control(cam.POWER_LINE, "power_line_frequency", cam.MENU, 0, 1, 1, items=(0, 1))},
     ALL_FOUR, [HOLD_RATE, MANUAL, SHUTTER], "does not support power_line_frequency=2 (range 0-1)"),
    ({"power_line": []}, ALL_FOUR, [HOLD_RATE, MANUAL, SHUTTER], "has no power_line_frequency control"),
    ({"priority": []}, ALL_FOUR, [POWER, MANUAL, SHUTTER], "has no exposure_dynamic_framerate control"),
    ({"exposure": [], "exposure_time": []}, ALL_FOUR, [POWER, HOLD_RATE], "has no auto_exposure control"),
    ({"exposure_time": cam.control(cam.EXPOSURE_ABSOLUTE, "exposure_time_absolute", cam.INTEGER, 3, 2047, 250,
                                   flags=cam.DISABLED)},
     ALL_FOUR, [POWER, HOLD_RATE, MANUAL], "exposure_time_absolute unavailable"),
    # Each refused by the camera: the others are set all the same.
    (refused("power_line", POWER[0]), ALL_FOUR, [POWER + (EIO,), HOLD_RATE, MANUAL, SHUTTER],
     "failed to set power_line_frequency=2: Input/output error"),
    (refused("priority", HOLD_RATE[0]), ALL_FOUR, [POWER, HOLD_RATE + (EIO,), MANUAL, SHUTTER],
     "failed to set exposure_dynamic_framerate: Input/output error"),
    (refused("exposure", MANUAL[0]), ALL_FOUR, [POWER, HOLD_RATE, MANUAL + (EIO,), SHUTTER + (EACCES,)],
     "failed to set auto_exposure=1: Input/output error"),
    (refused("exposure_time", SHUTTER[0]), ALL_FOUR, [POWER, HOLD_RATE, MANUAL, SHUTTER + (EIO,)],
     "failed to set exposure_time_absolute=100: Input/output error"),
], ids=["untouched", "nonsense", "auto", "auto-only-full", "shutter-priority", "no-manual", "shutter-too-long",
        "shutter-too-short", "50hz-only", "no-power-line", "no-priority", "no-exposure", "shutter-disabled",
        "power-line-refused", "priority-refused", "exposure-refused", "shutter-refused"])
def test_a_camera_without_a_setting_or_refusing_it_gets_the_others_and_shows(
        fppd, audio, has, asked, written, said):
    """Cameras that lack a control, offer other choices for it or refuse it:
    the settings the camera does take are written, the log says what became
    of the one it doesn't, no setting is touched that wasn't asked for, and
    the picture comes in regardless."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))], cam.webcam_controls(**has))
    capture(fppd, **asked)
    fppd.start(**camera.start_args())
    wait_for_bars(fppd, timeout=25)
    fppd.wait_for(lambda: len(camera.controls_set()) >= 2 * len(written),
                  what="the settings to be written before and after the camera starts")
    assert camera.controls_set() == written * 2, camera_log(fppd)
    assert said is None or said in fppd.log(), camera_log(fppd)
    assert not input_warnings(fppd)


def running(fppd):
    """The input has a pipeline: its preview answers with a picture."""
    return input_preview(fppd) is not None


class Show:
    """A sequence playing over DDP beside the camera: finish() fails if any
    of its frames was lost, late or out of order."""

    def __init__(self, fppd):
        self.fppd = fppd
        self.frames = fseq.unique_frames(1200, 512)
        fseq.write_fseq(os.path.join(fppd.media, "sequences", "Show.fseq"), self.frames, step_ms=50)
        fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")]))
        from show import ddp_output
        fppd.write("config/co-universes.json", ddp_output(512))
        self.rx = ddp.DdpReceiver(512)

    def start(self):
        self.fppd.command("Start Playlist", "Show", "false", "false")
        assert self.rx.wait_frames(5), "the sequence did not start"

    def wait(self, seconds):
        """Until that much more of the sequence has played."""
        n = self.rx.count() + int(seconds * 20)
        assert self.rx.wait_frames(n, timeout=seconds + 5), "the sequence stopped"

    def finish(self):
        assert status(self.fppd)["status_name"] == "playing"
        got = self.rx.snapshot()
        r = framelib.analyze(self.frames, got)
        assert r.matched > 30, r.summary()
        assert (r.dropped, r.backwards, r.unknown, r.interior_black) == (0, 0, 0, 0), r.summary()
        gap = max(b[0] - a[0] for a, b in zip(got, got[1:]))
        assert gap < 0.5, f"the sequence stood still for {gap:.2f} s"

    def close(self):
        self.rx.close()


@pytest.fixture
def show(fppd):
    s = []

    def make():
        s.append(Show(fppd))
        return s[0]
    yield make
    for x in s:
        x.close()


def test_a_camera_unplugged_in_a_show_comes_back_when_plugged_in(fppd, audio, show):
    """A camera is pulled out while a sequence plays, and plugged in again
    after fppd has tried it in vain: a warning says the input failed while
    it is out, the sequence loses no frame, and when the camera is back so
    is its picture, in the mode it had and with its settings -- which it
    forgot with the power -- and the warning is gone."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(640, 480, 30), cam.size(320, 240, 10))],
                        cam.webcam_controls())
    capture(fppd, shown=False, **ALL_FOUR)
    playing = show()
    fppd.start(**camera.start_args())
    fppd.wait_for(lambda: running(fppd), timeout=20, what="the camera's picture")
    playing.start()
    camera.unplug()
    fppd.wait_for(lambda: FAILED in input_warnings(fppd), timeout=15, what="the warning that the input failed")
    assert not running(fppd)
    before = len(camera.controls_set())
    camera.plug()
    fppd.wait_for(lambda: running(fppd) and not input_warnings(fppd), timeout=20,
                  what="the camera to be back and its warning gone")
    playing.finish()
    assert camera.streams() == ["YUYV 320x240 1/10"] * 2
    assert camera.controls_set()[before:][:4] == [POWER, HOLD_RATE, MANUAL, SHUTTER]


def test_a_camera_swapped_for_another_is_captured_in_the_new_ones_mode(fppd, audio):
    """The camera is unplugged and another, without the first one's mode, is
    plugged into its place: the input comes back by itself, in the mode of
    the new camera nearest to the one configured."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))])
    capture(fppd)
    fppd.start(**camera.start_args())
    wait_for_bars(fppd, timeout=25)
    camera.unplug()
    fppd.wait_for(lambda: not running(fppd), what="the input to notice")
    camera.describe([cam.fmt("UYVY", cam.size(640, 360, 25), cam.size(640, 480, 25))])
    camera.plug()
    fppd.command("Overlay Model Clear", MODEL)
    wait_for_bars(fppd, timeout=20)
    assert camera.streams() == ["YUYV 320x240 1/10", "UYVY 640x360 1/25"], camera_log(fppd)


def test_a_camera_that_is_not_there_yet_at_boot_is_picked_up(fppd, audio):
    """fppd starts before the camera is there: it starts all the same and
    says the input failed; the camera plugged in later is captured in the
    mode configured, not whatever it comes up in, and the warning goes."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(1280, 720, 30), cam.size(320, 240, 10))], plugged=False)
    capture(fppd)
    fppd.start(**camera.start_args())
    fppd.wait_for(lambda: FAILED in input_warnings(fppd), timeout=15, what="the warning that the input failed")
    camera.plug()
    wait_for_bars(fppd, timeout=20)
    fppd.wait_for(lambda: not input_warnings(fppd), what="the warning to go")
    assert camera.streams() == ["YUYV 320x240 1/10"], camera_log(fppd)


def test_a_camera_in_use_by_another_program_is_taken_once_it_is_free(fppd, audio):
    """The camera is streaming to another program when fppd starts: the
    input keeps trying, and shows the camera once the other lets go."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))])
    camera.set("busy")
    capture(fppd)
    fppd.start(**camera.start_args())
    fppd.wait_for(lambda: "Restarting source 1 in 4000 ms" in fppd.log(), timeout=20,
                  what="a second try at the camera")
    assert not running(fppd) and not camera.streams()
    assert "is busy" in fppd.log(), camera_log(fppd)
    camera.set("busy", False)
    wait_for_bars(fppd, timeout=20)


def test_a_camera_that_stops_sending_holds_up_neither_show_nor_apply(fppd, audio, show):
    """A camera goes quiet, still plugged in, while a sequence plays: the
    sequence loses no frame, the preview still answers, and the page's Apply
    (which starts the camera afresh) answers at once and brings its picture
    back once it sends again."""
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))])
    capture(fppd, shown=False)
    playing = show()
    fppd.start(**camera.start_args())
    fppd.wait_for(lambda: running(fppd), timeout=20, what="the camera's picture")
    playing.start()
    camera.set("stall")
    playing.wait(1)
    asked = time.monotonic()
    input_preview(fppd)
    assert time.monotonic() - asked < 4, "the preview hung on the camera"
    playing.wait(1)
    camera.set("stall", False)
    asked = time.monotonic()
    send("reloadVideoInputs")
    assert time.monotonic() - asked < 1
    fppd.wait_for(lambda: len(camera.streams()) == 2 and running(fppd), timeout=15,
                  what="the camera to be started afresh")
    playing.finish()


def test_a_camera_whose_pipeline_cannot_be_built_is_tried_again(fppd, audio):
    """GStreamer fails to build the camera's pipeline once (a shim): the
    input is tried again and shows the camera."""
    import shims
    camera = cam.Camera(fppd, [cam.fmt("YUYV", cam.size(320, 240, 10))])
    capture(fppd)
    args = camera.start_args()
    args["preload"].append(shims.build("failparse.c"))
    args["extra_env"]["FAILPARSE_MATCH"] = "v4l2src"
    fppd.start(**args)
    wait_for_bars(fppd, timeout=25)
    assert "Failed to create pipeline for 'Test'" in fppd.log(), camera_log(fppd)
