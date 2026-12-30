"""fpp's RGBMatrix output -- HUB75 panels on a Raspberry Pi HAT -- without a
Pi: the tree's own channeloutput/RGBMatrix.cpp, compiled as the tree's build
compiled its neighbours and linked against fakergbmatrix.cpp in place of the
panel library, in an fppd that finds itself on a Pi 4."""

import fcntl
import hashlib
import json
import os
import shlex
import stat
import subprocess
from collections import namedtuple

import pytest

import shims

HERE = os.path.dirname(os.path.abspath(__file__))
SO = "libfpp-co-matrix-RGBMatrix.so"
NEIGHBOUR = "channeloutput/PanelMatrix.cpp"

Frame = namedtuple("Frame", "width height number outside rows")


def compile_command(tree):
    """How the tree's build compiled a channel output, from its build log:
    the compiler and flags, up to the "-c <source>"."""
    try:
        with open(os.path.join(tree, "build.log")) as f:
            line = next(l for l in f if f"{NEIGHBOUR} -o " in l)
    except (OSError, StopIteration):
        pytest.skip("the RGBMatrix output is built from run.sh's build log")
    cmd = shlex.split(line)
    cmd = cmd[:cmd.index("-c")]
    return cmd[1:] if os.path.basename(cmd[0]) == "ccache" else cmd


def build(tree):
    """The directory holding the output's library, built once per tree. It is
    in the tree, not in its src/, so that no other scenario's fppd finds it
    and scripts/coverage-report.sh finds its counts."""
    src = os.path.join(tree, "src")
    library = os.path.join(tree, "external", "rpi-rgb-led-matrix")
    if not os.path.exists(os.path.join(library, "include", "led-matrix.h")):
        library = os.path.join(HERE, "rpi-rgb-led-matrix")
    output = os.path.join(src, "channeloutput", "RGBMatrix.cpp")
    fake = os.path.join(HERE, "fakergbmatrix.cpp")
    pinouts = os.path.join(library, "lib", "hardware-mapping.c")
    cmd = compile_command(tree)
    tag = hashlib.sha1(" ".join(cmd).encode())
    for path in (output, fake, pinouts, os.path.join(library, "include", "led-matrix.h")):
        with open(path, "rb") as f:
            tag.update(f.read())
    out = os.path.join(tree, ".fpp-tests-objs", "rgbmatrix-" + tag.hexdigest()[:12])
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)  # other runs share the tree
        if os.path.exists(os.path.join(out, SO)):
            return out
        include = "-I" + os.path.join(library, "include")
        plain = [a for a in cmd if a != "--coverage"]
        c = [a.replace("g++", "gcc") if i == 0 else a for i, a in enumerate(plain) if not a.startswith("-std=")]
        steps = [[*cmd, include, "-c", output, "-o", os.path.join(out, "RGBMatrix.o")],
                 [*plain, include, "-c", fake, "-o", os.path.join(out, "fake.o")],
                 [*c, "-c", pinouts, "-o", os.path.join(out, "pinouts.o")],
                 [*cmd, "-shared", *(os.path.join(out, o) for o in ("RGBMatrix.o", "fake.o", "pinouts.o")),
                  "-L" + src, "-lfpp", "-ljsoncpp", "-o", os.path.join(out, SO + ".new")]]
        for step in steps:
            r = subprocess.run(step, cwd=src, capture_output=True, text=True)
            if r.returncode:
                raise RuntimeError("building the RGBMatrix output failed:\n" + r.stderr[-4000:])
        os.rename(os.path.join(out, SO + ".new"), os.path.join(out, SO))
    return out


def panel(output, number, x, y, orientation="N", order=""):
    return {"outputNumber": output, "panelNumber": number, "xOffset": x, "yOffset": y,
            "orientation": orientation, "colorOrder": order}


def config(panels, start_channel=1, width=32, height=16, **more):
    """config/channeloutputs.json with one RGBMatrix output, as the LED
    Panels page saves it; `more` adds to its settings or replaces them."""
    return {"channelOutputs": [{
        "type": "LEDPanelMatrix", "subType": "RGBMatrix", "enabled": 1, "startChannel": start_channel,
        "channelCount": len(panels) * width * height * 3, "panelWidth": width, "panelHeight": height,
        "panelScan": height // 2, "wiringPinout": "regular", "colorOrder": "RGB", "brightness": 100,
        "panelColorDepth": 8, "invertedData": 0, "gamma": "1.0", "gpioSlowdown": 1, "cpuPWM": False,
        "panels": panels, **more}]}


class Panels:
    """What an fppd started with start() asked of the panel library."""

    def __init__(self, fppd):
        self.dir = os.path.join(fppd.media, "tmp", "panels")
        self.modules = os.path.join(self.dir, "modules")
        self.fppd = fppd

    def calls(self):
        try:
            with open(os.path.join(self.dir, "log")) as f:
                return [json.loads(line) for line in f]
        except FileNotFoundError:
            return []

    def frame(self):
        """What the panels show, as a Frame whose rows are lists of (r, g,
        b), or None before anything was shown."""
        try:
            with open(os.path.join(self.dir, "frame"), "rb") as f:
                w, h, number, outside = map(int, f.readline().split())
                data = f.read()
        except FileNotFoundError:
            return None
        rows = [[tuple(data[(y * w + x) * 3:(y * w + x) * 3 + 3]) for x in range(w)] for y in range(h)]
        return Frame(w, h, number, outside, rows)

    def wait_shows(self, want, what, timeout=10):
        """Wait for the panels to show the rows `want`; say where they
        differ if they never do."""
        try:
            self.fppd.wait_for(lambda: (f := self.frame()) and f.rows == want, timeout=timeout, what=what)
        except TimeoutError:
            f = self.frame()
            assert f, f"nothing was shown on the panels\n{self.fppd.tail()}"
            assert (f.width, f.height) == (len(want[0]), len(want)), f"the canvas is {f.width}x{f.height}"
            wrong = [((x, y), f.rows[y][x], want[y][x]) for y in range(f.height) for x in range(f.width)
                     if f.rows[y][x] != want[y][x]]
            raise AssertionError(f"{what}: {len(wrong)} pixels differ, (x, y) shown wanted: {wrong[:6]}") from None

    def module_commands(self):
        try:
            with open(os.path.join(self.dir, "modules.log")) as f:
                return f.read().splitlines()
        except FileNotFoundError:
            return []


# rmmod and modprobe for the fppd under test: they log, and rmmod takes the
# module out of the list that fppd reads unless $PANELS_MODULE_BUSY is set.
MODULE_COMMAND = """#!/bin/sh
echo "$(basename "$0") $*" >> "{dir}/modules.log"
if [ "$(basename "$0")" = rmmod ] && [ -z "$PANELS_MODULE_BUSY" ]; then
    grep -v "^$1 " "{dir}/modules" > "{dir}/modules.new"
    mv "{dir}/modules.new" "{dir}/modules"
fi
"""


def start(fppd, cfg, modules="", env=None):
    """Start fppd on a "Pi 4" with `cfg` (config()'s) and the kernel modules
    `modules` loaded; returns its Panels. No real module command is run."""
    lib = build(fppd.tree)
    p = Panels(fppd)
    bin_dir, dt = os.path.join(p.dir, "bin"), os.path.join(p.dir, "device-tree")
    os.makedirs(bin_dir)
    os.makedirs(dt)
    with open(os.path.join(dt, "model"), "wb") as f:
        f.write(b"Raspberry Pi 4 Model B Rev 1.4\0")
    with open(p.modules, "w") as f:
        f.write("".join(f"{m} 24576 0 - Live 0x0000000000000000\n" for m in modules.split()))
    for name in ("rmmod", "modprobe"):
        path = os.path.join(bin_dir, name)
        with open(path, "w") as f:
            f.write(MODULE_COMMAND.format(dir=p.dir))
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
    fppd.write("config/channeloutputs.json", cfg)
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start(preload=[shims.build("fakesys.c")], extra_env={
        "FAKESYS": f"/proc/device-tree={dt}:/proc/modules={p.modules}",
        "FAKERGB_DIR": p.dir, "PATH": bin_dir + ":" + os.environ["PATH"],
        "LD_LIBRARY_PATH": f"{lib}:{os.path.join(fppd.tree, 'src')}:" + os.environ.get("LD_LIBRARY_PATH", ""),
        **(env or {})})
    return p
