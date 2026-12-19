"""The size of the frames a playing video publishes on its slot's channel
(fppd_video_stream_<slot>) for the members of its video group.

When only pixel overlay members read the channel, the frames are scaled
down to twice the box that holds their models before they are published
(I420 keeps one colour sample per 2x2 pixels, so each LED still gets its
own colour), keeping the picture's shape; anything else reading it (RTP, RTSP) gets them at the
video's own size, as before. The size is read from GStreamer's own debug
line for the channel's converter (vchconv), which says what it converts
from and to.

Regression: issue 3282 follow-up, fixed by 117fee3f2. The channel was
always converted at the video's full size, which on a Pi 3B+ with a 1080p
video took the CPU the HDMI display needed: it showed 61-71 frames in 600,
and 600/600 with the fix. That frame count is device-only (run-local.sh on
a Pi 3B+ with HDMI connected); this test checks the size, red on df13777a0
and green on the fix in Docker, and on a Pi 4.
"""

import os
import re

from test_video import H, make_video, overlay_consumer, pixels, rtp_consumer, setup, \
    free_udp_port, wait_for_bars

# 16:9, on the 4:3 model: the picture is 32x18 inside it, black above and
# below; the channel carries it at twice that, 64x36.
VW, VH = 640, 360
DEBUG_ENV = {"GST_DEBUG": "videoconvertscale:5", "GST_DEBUG_NO_COLOR": "1"}


def channel_sizes(fppd):
    """[((from w, h), (to w, h))] for each caps the channel's converter set."""
    try:
        with open(os.path.join(fppd.media, "logs", "fppd.stdout"), errors="replace") as f:
            text = f.read()
    except FileNotFoundError:
        return []
    return [((int(a), int(b)), (int(c), int(d)))
            for a, b, c, d in re.findall(r"<vchconv>\s+from=(\d+)x(\d+).*?to=(\d+)x(\d+)", text)]


def play(fppd, consumers):
    make_video(os.path.join(fppd.media, "videos", "Wide.mkv"), width=VW, height=VH)
    setup(fppd, consumers)
    fppd.start(extra_env=DEBUG_ENV)
    fppd.command("Play Media", "Wide.mkv", "1", "0", "1", "HDMI-A-1")
    wait_for_bars(fppd)
    return fppd.wait_for(lambda: channel_sizes(fppd), timeout=10, what="the channel converter's caps")


def test_overlay_members_get_model_sized_frames(fppd, audio):
    """A video group whose only member is a 32x24 overlay: the channel
    carries the 16:9 picture at 64x36, and the model shows what it showed
    when the channel carried 640x360 -- the bars, with three black rows above
    and below."""
    sizes = play(fppd, [overlay_consumer()])
    assert all(to == (64, 36) for _, to in sizes), \
        f"the channel was converted {sizes}, not to 64x36 (twice the 32x18 the model shows)"
    px = pixels(fppd)
    dark = [y for y in range(H) if max(max(p) for p in px[y]) < 40]
    assert dark == [0, 1, 2, H - 3, H - 2, H - 1], f"black rows {dark}, expected three above and below"


def test_an_rtp_member_keeps_the_full_size(fppd, audio):
    """With an RTP member in the group as well, the channel carries the video
    at its own size: an RTP stream's resolution does not follow the overlay
    models. (Passes before the fix too: it guards the full-size path that
    every reader other than a pixel overlay keeps.)"""
    port = free_udp_port()
    sizes = play(fppd, [overlay_consumer(), rtp_consumer(port, "raw", source="", group=1)])
    assert all(to == (VW, VH) for _, to in sizes), \
        f"the channel was converted {sizes}, not kept at {VW}x{VH}"
