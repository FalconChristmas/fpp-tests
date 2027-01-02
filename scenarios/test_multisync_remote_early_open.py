"""A MultiSync remote whose master opens the next sequence well before it
starts it. The master does this when the last sequence has already ended
when the next item begins: it sends the open ahead, so remotes read the file
early, and the start follows a fraction of a second later (about 0.2 s on a
real show, with the next item's audio already running).

Until the start, the open sequence has no master position to wait for, so the
remote's output thread goes on at its normal pace."""

import re
import time

from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, status
from test_multisync_remote_sequences import STEP_MS, Master

SLOW = re.compile(r"SLOW Output Thread: Loop: \d+us, Send: (\d+)us")
B_FIRST = 10000  # B's frames are numbered from here (see unique_frames)
# Frame 1 is due one step after the start. Too soon is as wrong as too late:
# a held-up pass sends frame 0 late and frame 1 right behind it, in the same
# instant. The upper bound allows what a loaded test host adds.
FRAME_1_MS = (STEP_MS / 2, 120)


def arrival(rx, since, frame):
    """When frame `frame` of B first reached the receiver, in seconds after
    `since`; None if it didn't. Frames name themselves (unique_frames)."""
    want = B_FIRST + frame + 1
    for t, data in rx.snapshot(since=since):
        if (data[0] << 16 | data[1] << 8 | data[2]) == want:
            return t - since
    return None


def follow(m, seconds):
    """The master plays m's sequence as a real one does: a sync packet with
    every frame."""
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        m.send("sync", m.frame())
        time.sleep(STEP_MS / 1000)


def test_open_ahead_of_the_start_does_not_stall_the_output(fppd):
    """The master ends A, opens B and starts it half a second later. The
    remote's output thread is not held up by it: no pass is logged as slow,
    and frame 1 of B goes out about one step after the start.

    Regression: 5f614bc6e (fpp#3509, for #3508). The open forgets the master's position, and a
    remote's output thread waited up to a second for it on every pass while
    the sequence was open, though it wasn't started and the master couldn't
    send a position yet. The pass running when the open came in took until
    the first sync after the start: SLOW Output Thread, FrameNum 1, 170 to
    300 ms on a real show."""
    for i, n in enumerate(("A.fseq", "B.fseq")):
        write_fseq(f"{fppd.media}/sequences/{n}", unique_frames(600, CHANNELS, first=i * B_FIRST),
                   step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    a, b = Master("A.fseq"), Master("B.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.play(2)
        a.send("stop")
        time.sleep(1)  # the remote has blanked and is idle
        b.send("open")
        time.sleep(0.5)
        b.send("start")
        b.began = time.monotonic()
        follow(b, 2)
        frame_1 = arrival(rx, b.began, 1)
        assert status(fppd)["status_name"] != "idle"
        b.send("stop")
        time.sleep(0.5)
    a.close()
    b.close()
    slow = [int(m.group(1)) / 1000 for m in SLOW.finditer(fppd.log())]
    print(f"slow passes (ms): {slow}")
    print(f"frame 1 of B left {frame_1 and round(frame_1 * 1000)} ms after the start")
    assert frame_1 is not None, "frame 1 of B never went out"
    low, high = FRAME_1_MS
    assert low <= frame_1 * 1000 <= high, (
        f"frame 1 of B went out {frame_1 * 1000:.0f} ms after the start, "
        f"expected about one step ({STEP_MS} ms)")
    assert not slow, f"the output thread was held up: slow passes of {slow} ms"
