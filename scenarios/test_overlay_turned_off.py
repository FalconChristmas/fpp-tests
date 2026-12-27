"""Turning an overlay off darkens its channels, also while a playlist is in an
entry that has no sequence."""

import time

import pytest

from ddp import DdpReceiver
from fseq import solid_frames
from show import install, playlist, sequence_entry, status
from test_overlays import CHANNELS, fill, matrix, put, setup, wait_output


@pytest.mark.parametrize("how", ["model", "range"])
@pytest.mark.parametrize("during", ["nothing playing", "a pause entry"])
def test_an_overlay_turned_off_leaves_its_channels_dark(fppd, during, how):
    """An overlay model is filled and then disabled (or a channel range is
    set and then deleted), with nothing playing or during a playlist's pause
    entry: its channels go dark.

    Regression: c43a1da8e2. During a playlist entry without a sequence nothing
    blanked the channel data, so the overlay's last picture stayed lit."""
    setup(fppd, [matrix("M", width=10, height=1)])
    fppd.write("playlists/Wait.json", playlist(
        "Wait", [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        if during == "a pause entry":
            fppd.command("Start Playlist", "Wait", "false", "false")
            fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the pause entry")
        if how == "model":
            fill(fppd, "M", (0, 0, 77))
            wait_output(fppd, rx, lambda f: f[:30] == bytes([0, 0, 77] * 10), "the fill")
            put(fppd, "model/M/state", {"State": 0})
        else:
            put(fppd, "range/1-30", {"Value": 77})
            wait_output(fppd, rx, lambda f: f[:30] == bytes([77] * 30), "the range")
            put(fppd, "range/1-30/delete", None)
        deadline = time.monotonic() + 8
        while any(rx.last()) and time.monotonic() < deadline:
            time.sleep(0.1)
        got = rx.last()
        if during == "a pause entry":
            assert status(fppd).get("status_name") == "playing"
    assert not any(got), f"8 s after it was turned off, channels 1-30 are still {list(got[:6])}..."


def test_the_last_frame_of_a_sequence_is_held_under_an_overlay(fppd):
    """A sequence that isn't blanked ends and a pause entry follows, so its
    last frame is held. An overlay drawn over it and turned off gives that
    frame back."""
    fppd.settings(blankBetweenSequences=0)
    install(fppd, solid_frames(20, CHANNELS, 90))
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [matrix("M", width=10, height=1)]})
    fppd.write("playlists/Wait.json", playlist("Wait", [
        sequence_entry("Show.fseq"), {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    held = bytes([90] * CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Wait", "false", "false")
        wait_output(fppd, rx, lambda f: f == held, "the sequence")
        fppd.wait_for(lambda: status(fppd).get("current_sequence") == "", what="the pause entry")
        assert rx.last() == held, "the last frame was not held"
        fill(fppd, "M", (0, 0, 77))
        wait_output(fppd, rx, lambda f: f == bytes([0, 0, 77] * 10) + held[30:], "the fill")
        put(fppd, "model/M/state", {"State": 0})
        wait_output(fppd, rx, lambda f: f == held, "the held frame again")
