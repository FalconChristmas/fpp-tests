"""A plugin that sets a playing sequence's position, as a timecode plugin
does through MultiSync::SyncSyncedSequence(), on a player."""

import time

from ddp import DdpReceiver
from fseq import unique_frames
from native_plugin import install as install_plugin
from show import CHANNELS, install, status
from test_playback import start

STEP_MS = 50


def test_a_plugin_moving_the_sequence_ahead_is_followed(fppd):
    """A sequence-only playlist plays; a plugin then moves it to frame 200
    and keeps it running from there for three seconds, one position a
    frame: the lights show those frames, one after another.

    Regression: ec305d3fb. The playlist entry corrected the frames to its
    own clock, counted from when it started: the timecode had moved the
    sequence ahead, the entry's clock said it was far ahead of where it
    should be and held the frame, so the lights stayed on one frame for as
    long as the timecode ran."""
    frames = unique_frames(400, CHANNELS)
    index = {f: i for i, f in enumerate(frames)}
    install_plugin(fppd, features=["NATIVE_TIMECODE"])
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, frames, step_ms=STEP_MS)
        fppd.start()
        start(fppd)
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=10,
                      interval=0.1, what="the sequence to start")
        time.sleep(1)
        assert fppd.command("Native Test Timecode", "Show.fseq", "200", "60", str(STEP_MS)) == "started"
        since = time.monotonic() + 0.5
        time.sleep(3.2)
        shown = [index.get(d) for _, d in rx.snapshot(since=since)]
    driven = sorted({i for i in shown if i is not None and 200 <= i < 260})
    assert len(driven) >= 30, \
        f"only {len(driven)} of the 50 frames the plugin drove were shown: {driven[:10]}..., " \
        f"last shown {shown[-5:]}"
