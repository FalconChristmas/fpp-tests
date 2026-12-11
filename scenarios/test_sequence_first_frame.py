"""A sequence's first frame goes out, however the output thread is busy when
the sequence opens."""

import os
import time

import shims
from ddp import DdpReceiver
from frames import analyze
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, playlist, sequence_entry
from test_playback import start, wait_idle

STEP_MS = 50
STARTS = 20


def test_the_first_frame_goes_out_when_output_is_already_running(fppd):
    """With Always Transmit on (the output thread runs a pass every 50 ms
    with no sequence playing), a short sequence is started from a playlist
    twenty times. Each start's first frame takes 45 ms to read
    (seq_slowfirstread.so), and the output thread is slow to run on after a
    lock wait (co_slowlockwake.so), as on a loaded player. Every start puts
    frame 0 on the wire, then the rest in order.

    Regression: fbe19d984. The open reads the first frame into the channel
    data itself, holding the sequence lock while it waits for it. An output
    pass already under way had sent the old data and blocked on that lock
    to read; when the playlist marked the sequence started before the pass
    got the lock, the pass read frame 1 over frame 0, and playback started
    at frame 1. Without the fix, most of these starts lost frame 0
    (a TSan run on CI lost it with neither shim, its read-ahead thread
    refused, and no Always Transmit)."""
    frames = unique_frames(20, CHANNELS)
    write_fseq(os.path.join(fppd.media, "sequences", "Show.fseq"), frames, step_ms=STEP_MS)
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")]))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", alwaysTransmit="1")
    late = []
    with DdpReceiver(CHANNELS) as rx:
        # The open waits up to a frame (49 ms) for the first frame, so a read
        # just short of that keeps it holding the lock for most of each pass.
        fppd.start(preload=[shims.build("seq_slowfirstread.c", libs=()),
                            shims.build("co_slowlockwake.c")],
                   extra_env={"SEQ_FIRSTREAD_MS": "45"})
        for i in range(STARTS):
            since = time.monotonic()
            start(fppd)
            wait_idle(fppd, timeout=len(frames) * STEP_MS / 1000 + 20)
            r = analyze(frames, rx.snapshot(since))
            assert r.unknown == 0 and r.backwards == 0, f"start {i}: {r.summary()}"
            if r.first_index != 0:
                late.append(f"start {i}: {r.summary()}")
            # The reader idle long enough that the next start's first read is slowed.
            time.sleep(0.6)
    assert not late, f"{len(late)} of {STARTS} starts did not begin at frame 0: " + "; ".join(late)
