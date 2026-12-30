"""One player's RTP video output, taken in by its own RTP input: both ends of
each encoding the pages offer that this image can both send and show."""

import os
import shutil
import subprocess

import pytest

from test_video import free_udp_port, make_video, overlay_consumer, rtp_consumer, setup, source, wait_for_bars

INPUT = "fpp_video_src_2_rtp"
CASES = [("mjpeg", "JPEG", "26 JPEG/90000", "pattern"), ("h265", "H265", "96 H265/90000", "file"),
         ("h265", "H265", "96 H265/90000", "pattern"), ("raw", "RAW", "96 raw/90000", "file")]
BUGS = {("h265", "pattern"): "fpp bug: the H.265 output sends 4:4:4 for a source that isn't 4:2:0, which few "
                             "receivers decode",
        ("raw", "file"): "fpp bug: a Raw Video RTP input never shows anything, its caps don't say what the "
                         "stream holds"}


def shows_444():
    """FPP's own image has gstreamer1.0-libav, whose H.265 decoder takes 4:4:4
    too, so the bug doesn't show there. The test container doesn't."""
    return bool(shutil.which("gst-inspect-1.0")) and \
        subprocess.run(["gst-inspect-1.0", "--exists", "avdec_h265"]).returncode == 0


def has_bug(output, sent):
    return (output, sent) in BUGS and not (output == "h265" and shows_444())


@pytest.mark.parametrize("output, takes, rtpmap, sent", [
    pytest.param(*c, id=f"{c[0]}-{c[3]}", marks=[
        pytest.mark.xfail(strict=True, raises=AssertionError, reason=BUGS[c[0], c[3]])]
        if has_bug(c[0], c[3]) else []) for c in CASES])
def test_a_picture_sent_over_rtp_is_taken_in_by_an_input(fppd, audio, output, takes, rtpmap, sent):
    """A video file or a test pattern goes out as RTP and comes back through
    an RTP input of the same encoding ("Motion JPEG", "H.265", "Raw Video")
    into an overlay model, which shows it. The SDP file names the encoding.
    (In the test container H.265 is decoded by libde265dec, which takes the
    Main profile only, as a Pi's hardware does.)

    Coverage, not a red check: no fix is behind it."""
    port = free_udp_port()
    sender = rtp_consumer(port, output)
    if sent == "file":
        path = os.path.join(fppd.media, "videos", "Bars.mkv")
        make_video(path, seconds=40, audio=False)
        origin = source("urisrc", uri="file://" + path)
    else:
        origin = source("videotestsrc", pattern="smpte")
    taken = dict(source("rtpsrc", port=port, encoding=takes), id=2, name="Rtp", pipeWireNodeName=INPUT)
    setup(fppd, [sender, overlay_consumer(INPUT)], [origin, taken])
    fppd.start()
    sdp_path = os.path.join(fppd.media, "config", f"rtp_{sender['pipeWireNodeName']}.sdp")
    fppd.wait_for(lambda: os.path.exists(sdp_path), timeout=15, what="the output to start")
    with open(sdp_path) as f:
        sdp = f.read()
    if f"a=rtpmap:{rtpmap}" not in sdp:
        raise RuntimeError(sdp)
    wait_for_bars(fppd, timeout=25)
