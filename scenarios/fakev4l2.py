"""A fake USB camera (or capture card) for fppd (see fakev4l2.c), so a
scenario can say what modes and controls it has, watch what fppd asks of it,
unplug it and plug it back in.

GStreamer's own v4l2src runs against it, and gets a picture of the seven
bars test_video.wait_for_bars() looks for. The device node is one that
doesn't exist, so no real camera is ever opened.
"""

import itertools
import os
import struct
import subprocess

import pytest

import shims
from fppd import sanitizer

DEVICE = "/dev/video190"

INTEGER, BOOLEAN, MENU = 1, 2, 3  # V4L2_CTRL_TYPE_*
DISABLED = 0x0001  # V4L2_CTRL_FLAG_DISABLED
POWER_LINE = 0x00980918  # V4L2_CID_POWER_LINE_FREQUENCY
EXPOSURE_AUTO = 0x009A0901  # V4L2_CID_EXPOSURE_AUTO
EXPOSURE_ABSOLUTE = 0x009A0902  # V4L2_CID_EXPOSURE_ABSOLUTE
AUTO_PRIORITY = 0x009A0903  # V4L2_CID_EXPOSURE_AUTO_PRIORITY


def fmt(fourcc, *sizes, file=""):
    """One pixel format and its sizes (size(), sizes()). A FOURCC's trailing
    space is written "_". file: a compressed format's frame."""
    return [f"format {fourcc} {file}"] + [line for s in sizes for line in s]


def size(w, h, *rates):
    """A discrete size with discrete frame rates: 30, or (30000, 1001). No
    rates: the camera doesn't say which it has."""
    pairs = [r if isinstance(r, tuple) else (r, 1) for r in rates]
    return [f"size {w} {h}"] + [f"interval {den} {num}" for num, den in pairs]


def sizes(kind, smallest, largest, step, slowest, fastest):
    """A "stepwise" or "continuous" range of sizes, (w, h) each, at a range of
    whole frame rates."""
    return [f"sizes {kind} {smallest[0]} {smallest[1]} {largest[0]} {largest[1]} {step[0]} {step[1]}",
            f"intervals {kind} 1 {fastest} 1 {slowest} 1 {fastest * slowest}"]


def control(cid, name, kind, low, high, default, items=(), flags=0, errno=0, needs="-"):
    """One control. items: a menu's. errno: what setting it fails with.
    needs: "ID=V[,V]", inactive unless that control has such a value."""
    return [f"control {cid:x} {kind} {low} {high} 1 {default} {flags} {errno} {needs} {name}"] + \
           [f"item {i}" for i in items]


def webcam_controls(power_line=None, exposure=None, exposure_time=None, priority=None):
    """The four controls fppd sets, as a UVC webcam has them; each can be
    given another way, or [] to leave it out."""
    def pick(given, default):
        return default if given is None else given
    return (pick(power_line, control(POWER_LINE, "power_line_frequency", MENU, 0, 2, 1, items=(0, 1, 2)))
            + pick(exposure, control(EXPOSURE_AUTO, "auto_exposure", MENU, 0, 3, 3, items=(1, 3)))
            + pick(exposure_time, control(EXPOSURE_ABSOLUTE, "exposure_time_absolute", INTEGER, 3, 2047, 250,
                                          needs=f"{EXPOSURE_AUTO:x}=1,2"))
            + pick(priority, control(AUTO_PRIORITY, "exposure_dynamic_framerate", BOOLEAN, 0, 1, 1)))


class Camera:
    """A camera with `formats` (fmt() each) and `controls`, plugged in unless
    told otherwise. start_args() goes to fppd.start()."""

    def __init__(self, fppd, formats, controls=(), plugged=True):
        if struct.calcsize("P") != 8:
            pytest.skip("fakev4l2.c is for 64-bit systems")
        if os.path.exists(DEVICE):
            pytest.skip(f"{DEVICE} is a real device here")
        if subprocess.run(["gst-inspect-1.0", "v4l2src"], capture_output=True).returncode:
            pytest.skip("GStreamer's v4l2src is not installed")
        if sanitizer(fppd.tree) == "tsan":
            pytest.skip("GStreamer's v4l2 plugin trips TSan with a mutex unlock it can't follow")
        self.dir = os.path.join(fppd.media, "tmp", "fakev4l2")
        os.makedirs(self.dir)
        self.plugs = itertools.count(1)
        self.describe(formats, controls)
        if plugged:
            self.plug()

    def describe(self, formats, controls=()):
        """What is plugged in the next time."""
        self._write("camera", "\n".join([line for f in formats for line in f] + list(controls)))

    def _write(self, name, text):
        path = os.path.join(self.dir, name)
        with open(path + ".new", "w") as f:
            f.write(text + "\n")
        os.rename(path + ".new", path)

    def plug(self):
        self._write("plug", str(next(self.plugs)))

    def unplug(self):
        os.unlink(os.path.join(self.dir, "plug"))

    def set(self, what, on=True):
        """busy: another program streams from it. stall: it sends no frames."""
        if on:
            self._write(what, "")
        else:
            os.unlink(os.path.join(self.dir, what))

    def start_args(self):
        return {"preload": [shims.build("fakev4l2.c", libs=("-ldl", "-lpthread"))],
                "extra_env": {"FAKEV4L2_DEVICE": DEVICE, "FAKEV4L2_DIR": self.dir}}

    def log(self):
        """What was asked of the camera, one entry per line of fakev4l2.c's log."""
        try:
            with open(os.path.join(self.dir, "log")) as f:
                return f.read().splitlines()
        except FileNotFoundError:
            return []

    def streams(self):
        """Each mode it was started in: "YUYV 640x480 1/30"."""
        return [line.split(" ", 1)[1] for line in self.log() if line.startswith("streamon ")]

    def controls_set(self):
        """[(name, value)] in the order set, refused ones as (name, value, errno)."""
        out = []
        for line in self.log():
            w = line.split()
            if w[0] == "control":
                out.append((w[1], int(w[2])) + ((int(w[4]),) if len(w) > 3 else ()))
        return out
