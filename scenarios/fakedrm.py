"""A fake Raspberry Pi 3 display card for fppd (see fakedrm.c), so a scenario
can drive HDMI where there is no display, in Docker included.

fppd sees /dev/dri/card0 with a 1920x1080@60 display on HDMI-A-1, and the
kmssink it plays video into is fakekms.c, putting each frame on its leased
plane of that card. The card refuses a commit over the vc4 display load
limit with ENOSPC, as a Pi 0-3 does.
"""

import os
import socket
import subprocess

import pytest

import shims

CONNECTOR = "HDMI-A-1"


def start_env(fppd, crtc_off=False, mm=None, preferred=None, refuse_planes=False):
    """(preload, extra_env) for fppd.start(): the fake card, and the stand-in
    kmssink committing its frames to it. crtc_off: the CRTC starts off, as
    with nothing on the display at boot. mm, preferred, refuse_planes: see
    FAKEDRM_MM, FAKEDRM_PREFERRED and FAKEDRM_REFUSE_PLANES in fakedrm.c."""
    from test_video import fake_kms_env
    flags = subprocess.run(["pkg-config", "--cflags", "libdrm"], capture_output=True, text=True)
    if flags.returncode:
        pytest.skip("the libdrm development files are not installed")
    so = shims.build("fakedrm.c", libs=("-ldl", "-lpthread", *flags.stdout.split()))
    root = os.path.join(fppd.media, "tmp", "fakedrm")
    sysfs = os.path.join(root, "sys", "class", "drm", f"card0-{CONNECTOR}")
    os.makedirs(sysfs)
    for name, text in (("status", "connected"), ("enabled", "enabled"), ("connector_id", "35"),
                       ("modes", f"{preferred or '1920x1080'}\n1280x720")):
        with open(os.path.join(sysfs, name), "w") as f:
            f.write(text + "\n")
    env = fake_kms_env(fppd, FAKEKMS_SETPLANE=1)
    env.update(FAKEDRM_DIR=root, FAKEDRM_LOG=os.path.join(fppd.media, "tmp", "fakedrm.log"))
    if crtc_off:
        env["FAKEDRM_CRTC_OFF"] = "1"
    if mm:
        env["FAKEDRM_MM"] = mm
    if preferred:
        env["FAKEDRM_PREFERRED"] = preferred
    if refuse_planes:
        env["FAKEDRM_REFUSE_PLANES"] = "1"
    return [so], env


def log(fppd):
    """What the fake card did: plane changes and refusals, one per line."""
    try:
        with open(os.path.join(fppd.media, "tmp", "fakedrm.log")) as f:
            return f.read()
    except FileNotFoundError:
        return ""


def panel_env(fppd, connector, mode):
    """(preload, extra_env) for fppd.start(): the fake card with a panel on
    `connector` ("DPI-1" or "DSI-1") in place of the HDMI display, running
    its one mode ("WxH", see fakedrm.c). No display load limit, and no
    GStreamer stand-in."""
    flags = subprocess.run(["pkg-config", "--cflags", "libdrm"], capture_output=True, text=True)
    if flags.returncode:
        pytest.skip("the libdrm development files are not installed")
    so = shims.build("fakedrm.c", libs=("-ldl", "-lpthread", *flags.stdout.split()))
    root = os.path.join(fppd.media, "tmp", "fakedrm")
    sysfs = os.path.join(root, "sys", "class", "drm", f"card0-{connector}")
    os.makedirs(sysfs)
    for name, text in (("status", "connected"), ("enabled", "enabled"), ("connector_id", "35"),
                       ("modes", mode)):
        with open(os.path.join(sysfs, name), "w") as f:
            f.write(text + "\n")
    env = {"FAKEDRM_DIR": root, "FAKEDRM_LOG": os.path.join(fppd.media, "tmp", "fakedrm.log"),
           "FAKEDRM_CONNECTOR": connector, "FAKEDRM_LOAD_TRACKER": "0"}
    return [so], env


def dpi_env(fppd, fail_modeset=None):
    """panel_env() with a DPI panel on DPI-1, running the mode FPP's DPI
    overlay sets up, as a Pi whose config.txt loads vc4-kms-dpi-fpp has.
    fail_modeset: a path that, while it exists, makes every modeset fail."""
    preload, env = panel_env(fppd, "DPI-1", "1920x997")
    if fail_modeset:
        env["FAKEDRM_FAIL_MODESET"] = fail_modeset
    return preload, env


def two_display_env(fppd, first="HDMI-A-1", second="HDMI-A-2", phase_us=None):
    """(preload, extra_env) for fppd.start(): the fake card with two displays
    on it, each on its own CRTC, both driven through the one card fd --
    a Pi 4's two HDMI ports (the default), or with first="DPI-1",
    second="HDMI-A-1" a Pi 0-4's DPI panel (20 Hz) beside its HDMI display.
    phase_us: how far the second CRTC's vblanks fall after the first's (see
    FAKEDRM_SECOND_PHASE_US). No display load limit, no GStreamer stand-in."""
    if first == "DPI-1":
        preload, env = dpi_env(fppd)
    else:
        preload, env = panel_env(fppd, first, "1920x1080\n1280x720")
    sysfs = os.path.join(env["FAKEDRM_DIR"], "sys", "class", "drm", f"card0-{second}")
    os.makedirs(sysfs)
    for name, text in (("status", "connected"), ("enabled", "enabled"), ("connector_id", "45"),
                       ("modes", "1920x1080\n1280x720")):
        with open(os.path.join(sysfs, name), "w") as f:
            f.write(text + "\n")
    env["FAKEDRM_SECOND"] = second
    if phase_us is not None:
        env["FAKEDRM_SECOND_PHASE_US"] = str(phase_us)
    return preload, env


def flip_refusals(fppd):
    """Page flips the fake card refused with EBUSY, as "refuse flip <crtc>: EBUSY"
    lines: each is a flip queued while the CRTC's last one was still in flight."""
    return [line for line in log(fppd).splitlines() if line.startswith("refuse flip ")]


def dsi_env(fppd):
    """panel_env() with an 800x480 DSI touchscreen on DSI-1."""
    return panel_env(fppd, "DSI-1", "800x480")


# --- changing the display while fppd runs, and reading the picture back --------

CONNECTOR_IDS = {"HDMI-A-1": 35, "HDMI-A-2": 45}
CRTCS = {"HDMI-A-1": 97, "HDMI-A-2": 131}


def with_screen(env):
    """`env` (from start_env() and the others) with the picture on the fake
    display readable: see picture()."""
    env["FAKEDRM_SCREEN"] = "1"
    return env


def _file(fppd, kind, name):
    d = os.path.join(fppd.media, "tmp", "fakedrm", kind)
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, name)


def _replace(path, text):
    with open(path + ".new", "w") as f:
        f.write(text)
    os.rename(path + ".new", path)


def plug(fppd, state="", connector=CONNECTOR):
    """What is plugged in on `connector` from now on, in fakedrm.c's words:
    "disconnected", "modes=1280x800,1280x720", ... ("": the usual display).
    Sends no event: see uevent()."""
    _replace(_file(fppd, "state", connector), state + "\n")
    sysfs = os.path.join(fppd.media, "tmp", "fakedrm", "sys", "class", "drm", f"card0-{connector}", "status")
    _replace(sysfs, ("disconnected" if "disconnected" in state.split() else "connected") + "\n")


def fault(fppd, name, value=""):
    """Make the card misbehave (fakedrm.c's faults) until mend()."""
    _replace(_file(fppd, "faults", name), f"{value}\n")


def mend(fppd, name):
    os.remove(_file(fppd, "faults", name))


def uevent(connector=None, hotplug=True, subsystem="drm"):
    """The kernel's uevent for a display change on card0, on the network
    namespace's real uevent socket. connector: the one it names (an HPD
    interrupt's event does), or None for a card-wide event."""
    words = ["change@/devices/platform/gpu/drm/card0", "ACTION=change",
             "DEVPATH=/devices/platform/gpu/drm/card0", f"SUBSYSTEM={subsystem}"]
    if hotplug:
        words.append("HOTPLUG=1")
    if connector:
        words.append(f"CONNECTOR={CONNECTOR_IDS[connector]}")
    words += ["DEVNAME=dri/card0", "DEVTYPE=drm_minor", "SEQNUM=1"]
    with socket.socket(socket.AF_NETLINK, socket.SOCK_DGRAM, 15) as s:  # NETLINK_KOBJECT_UEVENT
        try:
            s.sendto(b"".join(w.encode() + b"\0" for w in words), (0, 1))
        except PermissionError:
            pytest.skip("sending a uevent needs CAP_NET_ADMIN")


class Picture:
    """What a CRTC scans out: its mode, and the colour at any point of it
    ("video" where a frame of fakekms.c's is, which has nothing in it)."""

    # Bytes a pixel: B, G, R(, X) in memory, or RGB565 for RG16, which fppd
    # uses only for the blank page it lights a display with in a modeset.
    BYTES = {"RG16": 2, "RG24": 3, "XR24": 4, "AR24": 4}

    def __init__(self, root, mode, planes):
        self.mode = mode
        self.layers = []  # bottom first
        for p in planes:
            if not p["pitch"]:
                self.layers.append((p, None))
                continue
            with open(os.path.join(root, f"dumb-{p['handle']}"), "rb") as f:
                self.layers.append((p, f.read()))

    def at(self, x, y):
        for p, data in reversed(self.layers):
            cx, cy, cw, ch = p["crtc"]
            sx, sy, sw, sh = p["src"]
            if cx <= x < cx + cw and cy <= y < cy + ch:
                if data is None:
                    return "video"
                bpp = self.BYTES[p["format"]]
                off = (sy + (y - cy) * sh // ch) * p["pitch"] + (sx + (x - cx) * sw // cw) * bpp
                if p["format"] == "RG16":
                    v = data[off] | data[off + 1] << 8
                    return (v >> 11) * 255 // 31, (v >> 5 & 63) * 255 // 63, (v & 31) * 255 // 31
                return data[off + 2], data[off + 1], data[off]
        return 0, 0, 0

    def grid(self, w, h):
        """The colour at the middle of each cell of a w x h grid over the
        whole display: rows of (r, g, b)."""
        mw, mh = self.mode[:2]
        return [[self.at((2 * x + 1) * mw // (2 * w), (2 * y + 1) * mh // (2 * h)) for x in range(w)]
                for y in range(h)]


def picture(fppd, connector=CONNECTOR):
    """The Picture on `connector`'s display (started with with_screen()), or
    None while its CRTC is off."""
    root = os.path.join(fppd.media, "tmp", "fakedrm")
    mode, planes = None, []
    for _ in range(20):
        try:
            with open(os.path.join(root, "screen")) as f:
                lines = [line.split() for line in f]
        except FileNotFoundError:
            return None
        mode, planes = None, []
        for w in lines:
            if w[0] == "crtc" and int(w[1]) == CRTCS[connector]:
                mode = tuple(int(v) for v in w[3:6]) if w[2] == "1" else None
            elif w[0] == "plane" and int(w[2]) == CRTCS[connector]:
                n = [int(v) for v in w[5:]]
                planes.append({"id": int(w[1]), "handle": int(w[3]), "format": w[4], "pitch": n[0],
                               "crtc": n[1:5], "src": n[5:9]})
        try:
            return Picture(root, mode, planes) if mode else None
        except FileNotFoundError:
            continue  # a buffer destroyed since: the screen has changed
    raise AssertionError(f"the screen shows a buffer that is gone: {planes}")
