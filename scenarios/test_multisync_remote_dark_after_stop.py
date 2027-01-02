"""How soon a MultiSync remote's lights are off once the master has stopped
its sequence and the next one doesn't light them: this remote has no copy of
it, or it was stopped at once. A remote blanks by itself about a third of a
second after a stop, so that a sequence following straight on leaves no black
in between."""

import time

import pytest

from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, status
from test_multisync_remote_sequences import STEP_MS, Master


def remote(fppd, *names):
    """fppd as a remote that has these sequences, every frame lit."""
    for i, n in enumerate(names):
        write_fseq(f"{fppd.media}/sequences/{n}", unique_frames(600, CHANNELS, first=i * 10000), step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")


def follow(m, wait=0.1):
    """The master goes on with m's sequence: open, then start."""
    m.send("open")
    time.sleep(wait)
    m.send("start")
    m.began = time.monotonic()


def dark_after(rx, since):
    """Seconds from `since` to the first black frame."""
    return min((t - since for t, d in rx.snapshot(since) if not any(d)), default=None)


@pytest.mark.parametrize("then", ["nothing", "a sequence it lacks"])
def test_dark_after_a_stop_whatever_the_next_sequence_is(fppd, then):
    """The master stops A in the middle and goes on with B, which this remote
    has no copy of: A's last frame is off the lights as soon as when nothing
    follows A.

    Regression: 7197a79c0d. The open of B forgot the master's position, and
    with nothing open to be given one the output thread waited a second for
    it before each of the passes it makes ahead of blanking: A's last frame
    stayed lit for 8.6 to 8.8 s."""
    remote(fppd, "A.fseq")
    a, b = Master("A.fseq"), Master("B.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.play(2)
        a.send("stop")
        at = time.monotonic()
        if then != "nothing":
            follow(b)
            b.keep_playing(3)
        else:
            time.sleep(3)
        dark = dark_after(rx, at)
        last = rx.last()
        assert status(fppd)["status_name"] == "idle"
    a.close()
    b.close()
    print(f"then {then}: dark {dark} s after A's stop")
    assert dark is not None and dark < 1.5, f"A's last frame stayed lit: first black after {dark} s"
    assert not any(last)


@pytest.mark.parametrize("synced", [True, False], ids=["synced", "no sync yet"])
def test_dark_after_a_stop_ahead_of_the_first_sync(fppd, synced):
    """The master stops A, starts B and stops it before B's first sync packet
    has reached the remote, with no blank packet after it. The lights go off
    as after any stop.

    Regression: 7197a79c0d. The start forgets the master's position too, and
    the output thread went on waiting for it after B was closed: B's frame
    stayed lit for about 8 s."""
    remote(fppd, "A.fseq", "B.fseq")
    a, b = Master("A.fseq"), Master("B.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.play(2)
        a.send("stop")
        follow(b)
        time.sleep(0.1)
        if synced:
            b.send("sync", b.frame())
        time.sleep(0.2)
        b.send("stop")
        at = time.monotonic()
        time.sleep(3)
        dark = dark_after(rx, at)
        last = rx.last()
    a.close()
    b.close()
    print(f"synced {synced}: dark {dark} s after B's stop")
    assert dark is not None and dark < 1.5, f"B's frame stayed lit: first black after {dark} s"
    assert not any(last)


@pytest.mark.parametrize("gap", [0, 0.15], ids=["opened at once", "opened 0.15 s later"])
def test_no_black_between_two_sequences(fppd, gap):
    """The master goes from A to B, opened well ahead of its start: the
    remote holds B's first frame until the start and then plays, with no
    black frame in between -- nor while nothing is open, when B's open comes
    a few frames after A's stop."""
    remote(fppd, "A.fseq", "B.fseq")
    a, b = Master("A.fseq"), Master("B.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.play(2)
        at = time.monotonic()
        a.send("stop")
        time.sleep(gap)
        follow(b, wait=3)
        started = time.monotonic()
        b.keep_playing(2)
        black = [round(t - at, 2) for t, d in rx.snapshot(at) if not any(d)]
        played = len({d for t, d in rx.snapshot(started)})
        b.send("stop")
    a.close()
    b.close()
    assert not black, f"black frames {black} s after A's stop"
    assert played > 15, f"B played {played} different frames in 2 s"
