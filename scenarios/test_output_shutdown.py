"""fppd's shutdown waits for the threads of the UDP output before it unloads
the library their code is in."""

import os

import pytest

import shims
from ddp import DdpReceiver
from fppd import describe_rc
from fseq import unique_frames
from show import CHANNELS, install, status


@pytest.mark.parametrize("thread", [
    "FPP-UDPWork",   # sends a destination's packets; lives as long as the output
    "FPP-UDPStats",  # looks for dropped packets every 1500 frames, then ends
], ids=["send worker", "drop check"])
def test_the_udp_outputs_threads_are_gone_before_its_library_is(fppd, thread):
    """fppd is stopped while a sequence plays to a DDP controller. The UDP
    output's threads have ended when libfpp-co-UDPOutput.so is unloaded, and
    nothing crashes.

    co_holdexit.so holds the thread at its very end, where all that is left is
    to return through that library, until it is joined or the library is
    unloaded, whichever comes first. The drop check ends while the show is on,
    so fppd is stopped once it is held; a 5 ms sequence reaches the check in
    about 8 s.

    The crash is looked for in fppd.log: the crash handler runs on the thread
    that crashed, so the main thread can still exit with 0 meanwhile, and the
    sanitizers report nothing.

    Regression: 49a4a0ec3. The threads were detached, and ~UDPOutput() waited for a
    counter and a flag that each sets just before it returns. The library
    was unloaded a few milliseconds later, so a thread that lost its CPU
    in between returned into unmapped memory: SIGSEGV as fppd stopped or
    restarted.
    """
    log = os.path.join(fppd.media, "tmp", "holdexit.log")

    def noted():
        if not os.path.exists(log):
            return []
        with open(log) as f:
            return f.read().splitlines()

    install(fppd, unique_frames(6000, CHANNELS), step_ms=5)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start(preload=[shims.build("co_holdexit.c")],
                   extra_env={"CO_HOLDEXIT_THREAD": thread, "CO_HOLDEXIT_MS": "60000",
                              "CO_HOLDEXIT_LIB": "libfpp-co-UDPOutput", "CO_HOLDEXIT_LOG": log})
        fppd.command("Start Playlist", "Show", "true", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the sequence to play")
        assert rx.wait_frames(20, timeout=15), "the sequence sent nothing"
        if thread == "FPP-UDPStats":
            fppd.wait_for(lambda: "held" in noted(), timeout=90, interval=0.05,
                          what="the drop check to run")
        rc = fppd.stop(timeout=100)  # longer than the hold
    fppd.exit_expected = True

    crashes = [line for line in fppd.log().splitlines() if "Crash handler called" in line]
    assert not crashes, f"fppd crashed while stopping ({noted()}):\n" + "\n".join(crashes)
    lines = noted()
    assert "held" in lines, f"no {thread} thread was held, so this proves nothing: {lines}"
    assert "expired" not in lines, \
        f"a {thread} thread's hold ran out before it was joined or the library was unloaded, so this proves nothing: {lines}"
    unloads = [line for line in lines if line.startswith("unloaded")]
    assert unloads, f"the library was never unloaded, so this proves nothing: {lines}"
    assert unloads == ["unloaded 0"], f"{thread} threads were left when the library went: {lines}"
    assert rc == 0, f"fppd exited with {describe_rc(rc)} on SIGTERM\n{fppd.tail()}"
    reports = fppd.sanitizer_reports()
    assert not reports, "sanitizer report:\n" + "\n".join(r[:8000] for r in reports)
