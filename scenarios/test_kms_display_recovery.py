"""A display that won't light the first time, one whose output is removed or
added while something else is going on: what is on it, and what the player
says about it, afterwards.

Runs anywhere, Docker included: the display is the fake card of fakedrm.c.
"""

import os
import time

import pytest

import fakedrm
import shims
from test_framebuffer_teardown import H, W, matrix
from test_kms_display_changes import (HDMI, draw, modesets, no_display_warnings, picture_of, play_video, send, shows,
                                      start, wait_shows, wait_warned)
from test_video import make_video


def lit(fppd):
    """The colour at the middle of the display, None while it is off."""
    p = fakedrm.picture(fppd)
    return p and p.at(p.mode[0] // 2, p.mode[1] // 2)


def test_a_display_that_refuses_to_light_when_plugged_back_is_tried_again(fppd):
    """The display comes back but the card refuses to switch it on for a
    while (another program is changing it, or its link isn't up yet). Once
    the card allows it, the next pictures sent bring the display back, with
    nothing unplugged again.

    Coverage, not a red check: no fix is behind it."""
    flag = os.path.join(fppd.media, "tmp", "fail-modeset")
    preload, env = fakedrm.start_env(fppd)
    env["FAKEDRM_FAIL_MODESET"] = flag
    start(fppd, env=(preload, env))
    draw(fppd, 1, "the first picture")
    fakedrm.plug(fppd, "disconnected")
    fakedrm.uevent(HDMI)
    wait_warned(fppd)
    open(flag, "w").close()
    fakedrm.plug(fppd)
    fakedrm.uevent(HDMI)
    fppd.wait_for(lambda: "modeset failed" in fppd.log(), timeout=30,
                  what="the card to refuse the display (precondition)")
    os.unlink(flag)
    img = picture_of(2)
    # Sent until it shows: one sent while another is being drawn can be lost
    # (test_a_picture_sent_while_another_is_drawn_is_shown).
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline and not shows(fppd, img):
        send(fppd, img)
        time.sleep(0.5)
    wait_shows(fppd, img, "a picture on the display once the card allows it", timeout=5)


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: PixelOverlayModelFB::doOverlay() clears dirtyBuffer after the copy, not before it")
def test_a_picture_sent_while_another_is_drawn_is_shown(fppd):
    """A still picture is sent to a display model while the one before it is
    being drawn: it shows once that is done, with nothing else sent.

    fppd copies a picture to the display's buffer, then marks the model as
    drawn, one that arrived during the copy included. fb_drawhold.c holds it
    in between; without it, pictures a few milliseconds apart lose the second
    now and then."""
    flag = os.path.join(fppd.media, "tmp", "drawhold")
    preload, env = fakedrm.start_env(fppd)
    env["FB_DRAWHOLD"] = flag
    start(fppd, env=([*preload, shims.build("fb_drawhold.c")], env))
    draw(fppd, 1, "a picture sent on its own (precondition)")
    open(flag, "w").close()
    try:
        first, second = picture_of(2), picture_of(3)
        send(fppd, first)
        fppd.wait_for(lambda: os.path.exists(flag + ".held"), timeout=10, interval=0.02,
                      what="the first picture's draw to be held (precondition)")
        send(fppd, second)
    finally:
        os.unlink(flag)
    wait_shows(fppd, second, "the picture sent during the draw", timeout=5)


def test_the_no_display_warning_goes_with_the_output(fppd):
    """A Virtual Matrix on a port with nothing plugged in warns of it; the
    warning comes down when the output is deleted, and the port still works
    for the next output on it.

    Coverage, not a red check: no fix is behind it."""
    matrix(fppd)
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_ChannelOut="info")
    preload, env = fakedrm.start_env(fppd)
    fakedrm.plug(fppd, "disconnected")
    fppd.start(preload=preload, extra_env=fakedrm.with_screen(env))
    wait_warned(fppd)
    fppd.write("config/co-other.json", {"channelOutputs": []})
    fppd.wait_for(lambda: not no_display_warnings(fppd), timeout=15,
                  what="the warning to go with the output it is about")
    fakedrm.plug(fppd)
    matrix(fppd)
    fppd.command("Test Start", 1000, "RGB Cycle", f"1-{W * H * 3}", "R-G-B")
    fppd.wait_for(lambda: any(lit(fppd) or ()), timeout=15, what="the next output's picture")


@pytest.mark.parametrize("check", ["shows_after", pytest.param("video_stays_on_top", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: a framebuffer output set up while a video holds its display is put over the video"))])
def test_saving_the_outputs_under_a_playing_video_leaves_it_the_display(fppd, audio, check):
    """The channel outputs are saved while a video plays over a Virtual
    Matrix on the same HDMI port, which builds the matrix again. The display
    isn't restarted, the matrix's picture is back once the video stops, and
    until then the video should stay on top of it, which it doesn't.

    Coverage, not a red check: no fix is behind it."""
    make_video(os.path.join(fppd.media, "videos", "Clip.mkv"), seconds=60, audio=False)
    matrix(fppd)
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_ChannelOut="info")
    preload, env = fakedrm.start_env(fppd)
    env["FAKEDRM_LOAD_TRACKER"] = "0"
    fppd.start(preload=preload, extra_env=fakedrm.with_screen(env))
    fppd.command("Test Start", 1000, "RGB Cycle", f"1-{W * H * 3}", "R-G-B")
    fppd.wait_for(lambda: any(lit(fppd) or ()), timeout=15, what="the matrix's picture before the video")
    play_video(fppd)
    before, set_up = modesets(fppd), fppd.log().count(f"KMSFrameBuffer: {HDMI} mode")
    matrix(fppd, width=W * 2)
    fppd.wait_for(lambda: fppd.log().count(f"KMSFrameBuffer: {HDMI} mode") > set_up, timeout=15,
                  what="the matrix to be set up again")
    seen = set()
    for _ in range(30):
        seen.add(lit(fppd))
        time.sleep(0.1)
    if modesets(fppd) != before:
        raise RuntimeError("the display was restarted under the video")
    if check == "video_stays_on_top":
        assert seen == {"video"}, f"on the display while the video played: {seen}"
        return
    fppd.command("Stop All Media")
    fppd.command("Test Start", 1000, "RGB Cycle", f"1-{W * 2 * H * 3}", "R-G-B")
    colours = set()
    fppd.wait_for(lambda: colours.add(lit(fppd)) or len(colours - {"video", None, (0, 0, 0)}) >= 2, timeout=15,
                  what="the matrix's test pattern after the video")
