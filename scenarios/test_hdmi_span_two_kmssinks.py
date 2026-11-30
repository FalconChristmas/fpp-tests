"""One hardware-decoded video spanning two HDMI outputs of one video group.

A video group whose members are two HDMI connectors -- the left half of the
picture on one, the right half on the other -- tees one decode into two
kmssinks, each on its own DRM lease. kmssink caches the framebuffer it imports
for a DMABuf frame on the decoder's memory under one process-wide key, and it
shows any KMS memory by its framebuffer id whichever sink made it. So the two
sinks used, and replaced, each other's framebuffers: one plane scanned out a
framebuffer the other sink had freed ("drmModeSetPlane failed: No such file
or directory", and fppd cut that branch off), or stopped on a stale one while
the other output kept playing. Which side lost changed from start to start.

Hardware-only: needs a device with two connected HDMI connectors on one card,
a hardware H.264 decoder (v4l2h264dec) that the video is actually decoded on,
ffmpeg with libx264, and the card's DRM master free -- stop the device's own
fppd for the run if it drives a display. Skipped elsewhere, Docker included.
Verified with run-local.sh on a Pi 4 with a display on each HDMI port: fails
at 129f8c287^, passes at 129f8c287.
"""

import fcntl
import glob
import os
import re
import subprocess
import time

import pytest

LEFT, RIGHT = "HDMI-A-1", "HDMI-A-2"
VIDEO = "Span1920x540.mp4"
# Stock failed about half of its starts; 14 makes a pass on it unlikely
# (about 1 in 16000 at that rate).
STARTS = 14
SAMPLES = 16
SAMPLE_INTERVAL = 0.25
BRANCH_FAILURES = ("cut its branch off", "drmModeSetPlane failed")

DRM_IOCTL_SET_MASTER = 0x641E
DRM_IOCTL_DROP_MASTER = 0x641F


def read(path):
    try:
        with open(path, "rb") as f:
            return f.read().replace(b"\0", b" ").decode(errors="replace").strip()
    except OSError:
        return ""


def connector(name):
    """(card name, sysfs directory) of a connected connector, or None."""
    for status in glob.glob(f"/sys/class/drm/card*-{name}/status"):
        if read(status) == "connected":
            d = os.path.dirname(status)
            return os.path.basename(d).split("-")[0], d
    return None


def why_not_device():
    """Why this device can't run the scenario, or None."""
    left, right = connector(LEFT), connector(RIGHT)
    if not left or not right:
        return f"needs displays connected on both {LEFT} and {RIGHT}"
    if left[0] != right[0]:
        return f"{LEFT} and {RIGHT} are on different cards"
    if subprocess.run(["gst-inspect-1.0", "--exists", "v4l2h264dec"]).returncode:
        return "no hardware H.264 decoder (v4l2h264dec)"
    card = "/dev/dri/" + left[0]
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


def drm_state(card):
    """The card's atomic state from debugfs (debugfs is mounted if needed)."""
    minor = card.replace("card", "")
    path = f"/sys/kernel/debug/dri/{minor}/state"
    if not os.path.exists(path):
        subprocess.run(["mount", "-t", "debugfs", "debugfs", "/sys/kernel/debug"], check=False)
    text = read(path)
    if not text:
        pytest.skip(f"cannot read {path}")
    return text


def plane_fb(state, plane):
    """The framebuffer id plane[`plane`] scans out now (0 for none)."""
    m = re.search(r"^plane\[" + str(plane) + r"\]:.*?\n\s*crtc=(\S+)\s*\n\s*fb=(\d+)", state, re.M | re.S)
    if not m or m.group(1) == "(null)":
        return 0
    return int(m.group(2))


def make_h264(path):
    """1920x540 H.264 High with a tone track: the double-wide shape a
    two-display span uses, inside the hardware decoder's 1920-pixel width."""
    r = subprocess.run(["ffmpeg", "-v", "error", "-y",
                        "-f", "lavfi", "-i", "testsrc2=size=1920x540:rate=30:duration=8",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
                        "-c:v", "libx264", "-preset", "ultrafast", "-profile:v", "high",
                        "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path],
                       capture_output=True, text=True, timeout=180)
    if r.returncode:
        pytest.skip(f"cannot make a 1920x540 H.264 video (ffmpeg): {r.stderr.strip()[-300:]}")


def member(name, sysfs, half):
    """A video group member as the Video Groups page's Apply generates it."""
    mode = read(os.path.join(sysfs, "modes")).split()
    w, h = (int(v) for v in (mode[0] if mode else "1920x1080").split("x"))
    card = os.path.basename(sysfs).split("-")[0]
    cid = read(os.path.join(sysfs, "connector_id"))
    return {"groupId": 1, "groupName": "Span", "groupNodeName": "fpp_video_group_1_span",
            "type": "hdmi", "pipeWireNodeName": f"fpp_video_group_1_span_m{1 if half == 0 else 2}_hdmi",
            "connector": name, "cardPath": f"/dev/dri/{card}", "connectorId": int(cid) if cid else -1,
            "width": w, "height": h, "scaling": "fit",
            "crop": {"x": 0.5 * half, "y": 0, "width": 0.5, "height": 1}, "name": name}


def hardware_decoding(fppd):
    """Whether fppd has a V4L2 decoder device open."""
    for fd in glob.glob(f"/proc/{fppd.proc.pid}/fd/*"):
        try:
            dev = os.readlink(fd)
        except OSError:
            continue
        if dev.startswith("/dev/video") and "decode" in read(
                f"/sys/class/video4linux/{os.path.basename(dev)}/name"):
            return True
    return False


def test_a_video_spanning_two_hdmi_outputs_plays_on_both(fppd, audio):
    """Start a 1920x540 H.264 video on a two-output group (left half on
    HDMI-A-1, right half on HDMI-A-2) over and over. Every time, both planes
    keep flipping, never show the same framebuffer, and neither branch fails.

    Regression: 129f8c287 (#3224). The two kmssinks shared framebuffers
    through kmssink's process-wide cache on the decoder's DMABuf memory: both
    planes showed the same framebuffer, and on about half the starts one
    sink's framebuffer was freed under the other, whose drmModeSetPlane then
    failed with ENOENT and whose branch fppd cut off (or whose plane froze).
    """
    reason = why_not_device()
    if reason:
        pytest.skip(reason)
    left, right = connector(LEFT), connector(RIGHT)
    card = left[0]
    make_h264(os.path.join(fppd.media, "videos", VIDEO))
    fppd.write("config/pipewire-video-consumers.json",
               [member(LEFT, left[1], 0), member(RIGHT, right[1], 1)])
    fppd.settings(DisableFakeNetworkBridges="1", PipeWireVideoSinkName="fpp_video_bus",
                  VideoOutput=LEFT, LogLevel_MediaOut="debug")
    fppd.start()

    problems = []
    for run in range(1, STARTS + 1):
        before = len(fppd.log())
        fppd.command("Play Media", VIDEO, "0", "0", "1", "--HDMI--")

        # The plane each branch's lease got, as fppd logs it.
        def planes():
            found = dict(re.findall(r"GStreamer: dkms_(\d+) fd=\d+ plane=(\d+)", fppd.log()[before:]))
            return found if len(found) >= 2 else None
        fppd.wait_for(planes, timeout=15, what=f"start {run}: a kmssink on both outputs")
        plane = planes()
        time.sleep(1.5)  # past the first frames, where a branch failed
        if run == 1 and not hardware_decoding(fppd):
            fppd.command("Stop All Media")
            pytest.skip("the video is not decoded in hardware, which is the case that shared memory")

        samples = []
        for _ in range(SAMPLES):
            state = drm_state(card)
            samples.append({c: plane_fb(state, p) for c, p in plane.items()})
            time.sleep(SAMPLE_INTERVAL)
        fppd.command("Stop All Media")
        time.sleep(1)

        log = fppd.log()[before:]
        failed = [line.strip() for line in log.splitlines() if any(f in line for f in BRANCH_FAILURES)]
        shared = [s for s in samples if len(set(s.values())) < len(s) and all(s.values())]
        frozen = [c for c in plane if len({s[c] for s in samples}) < 2]
        if failed or shared or frozen:
            problems.append(
                f"start {run}: planes {plane}; "
                + (f"branch failed: {failed[:2]}; " if failed else "")
                + (f"{len(shared)}/{SAMPLES} samples with both planes on one framebuffer; " if shared else "")
                + (f"connector(s) {frozen} stuck on one framebuffer; " if frozen else "")
                + f"framebuffers {[tuple(s.values()) for s in samples]}")

    assert not problems, (f"{len(problems)}/{STARTS} starts went wrong:\n" + "\n".join(problems)
                          + "\n" + fppd.tail())
