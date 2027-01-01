"""The blackout at the end of a sequence is final: once the lights are dark,
the sequence's last frame doesn't come back."""

import os
import time

import pytest

import shims
from ddp import DdpReceiver
from frames import analyze
from fseq import unique_frames
from show import CHANNELS, install, status

FORMATS = {
    "v1": dict(version=1),
    "uncompressed": dict(version=2),
    "zstd": dict(version=2, compression="zstd"),
    "zlib": dict(version=2, compression="zlib"),
}


@pytest.mark.parametrize("fmt", list(FORMATS))
def test_the_last_frame_does_not_come_back_after_the_blackout(fppd, fmt):
    """A playlist plays a sequence once, to its end. What a DDP controller
    receives after the first black frame is all black.

    seq_blankgap.so makes the output thread run one pass while the main
    thread is in the blackout, right after it has cleared the channel data.
    Its log says whether that happened; if it didn't, the test fails, as it
    then proves nothing. The one harmless way to miss it is that the output
    thread, which closes the sequence, blanks before the main thread does: the
    show is then played again, with a new fppd.

    Regression: Sequence::BlankSequenceData() cleared the channel data first
    and dropped the stored last frame after that. A pass of the output thread
    in between sent black and then, as the data had been processed before,
    copied the last frame back in, and the next pass sent it: last frame,
    black, last frame, black.
    """
    log = os.path.join(fppd.media, "tmp", "blankgap.log")
    frames = unique_frames(20, CHANNELS)
    install(fppd, frames, **FORMATS[fmt])

    for _ in range(5):
        if os.path.exists(log):
            os.unlink(log)
        with DdpReceiver(CHANNELS) as rx:
            fppd.start(preload=[shims.build("seq_blankgap.c")], extra_env={"SEQ_BLANKGAP_LOG": log})
            fppd.command("Start Playlist", "Show", "false", "false")

            def noted():
                if not os.path.exists(log):
                    return []
                with open(log) as f:
                    return f.read().splitlines()

            # Longer than the two waits of the shim together.
            fppd.wait_for(lambda: {"passed", "expired", "self"} & set(noted()), timeout=60, interval=0.05,
                          what="the blackout at the end of the sequence")
            fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=20,
                          what="the playlist to finish")
            fppd.wait_for(lambda: rx.last() is not None and not any(rx.last()), timeout=20,
                          what="the output to go dark")
            time.sleep(1)  # anything still to come
            received = rx.snapshot()
        lines = noted()
        if "self" not in lines:
            break
        assert fppd.stop() == 0, fppd.tail()
    # The shim moves on a stage before it writes the line, so two lines can swap.
    assert sorted(lines) == ["cleared", "passed", "sent"], \
        f"the output thread made no pass in the middle of the blackout, so this proves nothing: {lines}"

    index = {f: i for i, f in enumerate(frames)}
    order = ["black" if not any(data) else index.get(data, "unknown") for _, data in received]
    r = analyze(frames, received)
    assert r.last_index == len(frames) - 1, f"the sequence did not play to its end: {order}"
    first_dark = order.index("black", order.index(len(frames) - 1))
    after = [f for f in order[first_dark:] if f != "black"]
    assert not after, f"lit again after the blackout, with frame {after} of 0..{len(frames) - 1}: {order[-8:]}"
