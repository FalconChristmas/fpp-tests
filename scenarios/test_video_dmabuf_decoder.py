"""A video decoder that can hand out DMABuf frames, played to a pixel overlay
model, whose converter (videoconvertscale to RGB) reads only system memory.

The decoder picks the form of its output once, before decodebin has exposed
its pad and so before anything is linked to it; with no answer from
downstream it takes the first in its template, DMABuf. A Pi 4's V4L2 H.264
decoder does, and asks again only after the converter objects: if its first
frame is out by then, the play fails "not-negotiated" before it starts.
"""

import os
import shutil
import subprocess

import pytest

import shims
from show import status
from test_video import MODEL, W, H, make_video, setup, wait_for_bars
from test_video_hw_decode import holds_decoder, hw_h264_decoder


def test_a_dmabuf_first_decoder_reaches_an_overlay_model(fppd, audio):
    """A video whose decoder (fakedmadec.c) chooses DMABuf output unless
    asked for system memory, as a Pi 4's H.264 decoder does, played to an
    overlay model: the decoder is asked, chooses system memory, and the
    model shows the bars.

    Regression: 896ae8d49. Nothing answered the decoder's question, so it
    chose DMABuf, which the model's converter can't read: every play of a
    hardware-decoded video to a model could fail "not-negotiated". The fake
    never asks again, so here it failed every time; the real decoder's
    second chance is a race (see the Pi 4 test below)."""
    from test_video import fake_kms_env
    make_video(os.path.join(fppd.media, "videos", "Bars.mkv"), seconds=8)
    setup(fppd, [])
    env = fake_kms_env(fppd)
    flags = subprocess.run(["pkg-config", "--cflags", "--libs", "gstreamer-1.0", "gstreamer-video-1.0",
                            "gstreamer-allocators-1.0"], capture_output=True, text=True)
    if flags.returncode:
        pytest.skip("the GStreamer video or allocators development files are not installed")
    so = shims.build("fakedmadec.c", libs=("-ldl", *flags.stdout.split()))
    os.symlink(so, os.path.join(env["GST_PLUGIN_SYSTEM_PATH_1_0"], "libgstfakedmadec.so"))
    choices = os.path.join(fppd.media, "tmp", "fakedmadec.log")
    env["FAKEDMADEC_LOG"] = choices
    fppd.start(extra_env=env)
    fppd.command("Play Media", "Bars.mkv", "1", "0", "1", MODEL)
    fppd.wait_for(lambda: os.path.exists(choices), timeout=10, interval=0.1,
                  what="the fake decoder to choose its output (precondition: decodebin picked it)")
    try:
        wait_for_bars(fppd)
    finally:
        with open(choices) as f:
            chose = f.read().split()
    assert chose == ["system"], f"the decoder chose {chose}, not system memory"
    fppd.command("Stop Media Slot", "1", timeout=10)
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=10, interval=0.1,
                  what="the video to stop")


def make_ffmpeg_h264(path, width=1280, height=720, seconds=3):
    """An H.264 file as ffmpeg makes one. A Pi 4's decoder loses the race
    above on most plays of these (8 in 10 in a bare gst-launch); on
    GStreamer's own x264enc files it hardly ever does."""
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg")
    r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                        f"testsrc2=s={width}x{height}:r=30", "-t", str(seconds), "-c:v", "libx264",
                        "-pix_fmt", "yuv420p", path], capture_output=True, text=True, timeout=120)
    if r.returncode:
        pytest.skip(f"cannot make an H.264 video (ffmpeg libx264): {r.stderr.strip()[-300:]}")


@pytest.mark.skipif(not hw_h264_decoder(), reason="needs a V4L2 H.264 decoder (Pi 4)")
def test_hardware_decoded_h264_reaches_an_overlay_model_every_time(fppd, audio):
    """An ffmpeg-made 1280x720 H.264 file played to an overlay model six
    times, decoded by the Pi 4's hardware decoder: every play lights the
    model.

    Regression: 896ae8d49, on the real decoder. Hardware-only (run-local.sh
    on a Pi 4; a Pi 5 has no H.264 decoder, Docker none at all). Each play
    failed "not-negotiated" about 8 times in 10, so one of six plays failed
    all but never. Verified on a Pi 4: red on the fix's parent, green on
    the fix."""
    from show import ddp_output
    from test_video import model
    make_ffmpeg_h264(os.path.join(fppd.media, "videos", "Clip.mp4"))
    fppd.write("config/co-universes.json", ddp_output(W * H * 3))
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [model()]})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    for play in range(6):
        fppd.command("Play Media", "Clip.mp4", "1", "0", "1", MODEL)
        decoded = []

        def lit():
            decoded.append(holds_decoder(fppd.proc.pid))
            data = fppd.get(f"/overlays/model/{MODEL}/data").get("data") or []
            return sum(1 for v in data if v > 32) > W * H // 4
        try:
            fppd.wait_for(lit, timeout=10, interval=0.1, what=f"play {play + 1} to light the model")
        except TimeoutError:
            failed = [l for l in fppd.log().splitlines() if "not-negotiated" in l or "failed to start" in l]
            raise AssertionError(f"play {play + 1} never lit the model: {failed[:3]}") from None
        assert any(decoded), \
            f"precondition: on play {play + 1} fppd never opened the hardware decoder, so it decoded in software"
        fppd.command("Stop Media Slot", "1", timeout=10)
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=10, interval=0.1,
                      what="the video to stop")
        # The model keeps the last frame: dark again, so the next play must light it.
        fppd.command("Overlay Model Clear", MODEL)


def test_two_displays_each_get_frames_of_their_own_from_a_hardware_decoder(fppd, audio):
    """A video on two HDMI outputs at once from a decoder whose frames are in
    device memory (fakedmadec.c): kmssink keeps its framebuffer with a
    frame's memory, so handed the very memory another display has already
    shown it would use that one's framebuffer, which its own display knows
    nothing of. Both displays get the video, in device memory still, and no
    frame that is already another's. The video ends as it should."""
    from test_video import fake_kms_env, hdmi_consumer, kms_events
    make_video(os.path.join(fppd.media, "videos", "Bars.mkv"), seconds=4)
    setup(fppd, [hdmi_consumer(1, source=None, connector_id=77, card="", group=4),
                 hdmi_consumer(2, source=None, connector_id=78, card="", group=4)])
    env = fake_kms_env(fppd, FAKEKMS_CACHE=1, FAKEDMADEC_PLAIN=1)
    flags = subprocess.run(["pkg-config", "--cflags", "--libs", "gstreamer-1.0", "gstreamer-video-1.0",
                            "gstreamer-allocators-1.0"], capture_output=True, text=True)
    so = shims.build("fakedmadec.c", libs=("-ldl", *flags.stdout.split()))
    os.symlink(so, os.path.join(env["GST_PLUGIN_SYSTEM_PATH_1_0"], "libgstfakedmadec.so"))
    fppd.settings(LogLevel_MediaOut="debug")
    fppd.start(extra_env=env)
    fppd.command("Play Media", "Bars.mkv", "1", "0", "1", "HDMI-A-1")

    def shown(connector, event="frame"):
        return sum(1 for e, _, c, _ in kms_events(fppd) if e == event and c == connector)
    fppd.wait_for(lambda: shown(77) >= 20 and shown(78) >= 20, timeout=20, what="20 frames on each display")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=20, what="the video to end")
    others = {c: shown(c, "othersfb") for c in (77, 78)}
    assert not any(others.values()), f"frames that already were another display's: {others}"
    assert shown(77, "dmabuf") >= 20 and shown(78, "dmabuf") >= 20, "precondition: the frames are in device memory"
