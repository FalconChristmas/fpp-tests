"""What a KMS framebuffer output's flip-path health line says, and at which
level.

Runs anywhere, Docker included: the display is the fake Pi 3 card of
fakedrm.c (see fakedrm.py), which paces page flips to a 60 Hz vblank and
stamps each flip event with its vblank's sequence number, as a real one does.

A Virtual Matrix fed 25 frames a second on that 60 Hz display flips every
2.4 vblanks: its flips land alternately 2 and 3 vblanks apart, so nearly
every flip is a vblank cadence break while no sync is slow, no wait times
out and no flip is refused -- the harmless jitter of a healthy display.
"""

import re
import time

import fakedrm

FLIP_PATH = re.compile(r"KMSFrameBuffer (\S+) flip-path event; totals since start: (\d+) syncs >20ms "
                       r"\([^)]*\), (\d+) wait timeouts, (\d+) flip rejects, (\d+) vblank cadence breaks")
FRAME_MS = 40


def run_matrix(fppd, level, seconds):
    """A Virtual Matrix on the fake HDMI display, test mode stepping a colour
    every 40 ms frame for `seconds`; ChannelOut logged at `level`. The
    flip-path lines fppd.log has afterwards, as (slow syncs, wait timeouts,
    flip rejects, cadence breaks)."""
    fppd.write("config/co-other.json", {"channelOutputs": [
        {"enabled": 1, "type": "VirtualMatrix", "startChannel": 1, "channelCount": 64 * 32 * 3,
         "device": fakedrm.CONNECTOR, "width": 64, "height": 32}]})
    fppd.settings(DisableFakeNetworkBridges="1", E131BridgingInterval=str(FRAME_MS),
                  LogLevel_ChannelOut=level)
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.wait_for(lambda: f"KMSFrameBuffer: {fakedrm.CONNECTOR} mode" in fppd.log(), timeout=15,
                  what="the Virtual Matrix on the fake display")
    fppd.command("Test Start", FRAME_MS, "RGB Cycle", f"1-{64 * 32 * 3}", "R-G-B")
    time.sleep(seconds)
    fppd.command("Test Stop")
    return [tuple(int(g) for g in m.groups()[1:]) for m in FLIP_PATH.finditer(fppd.log())]


def test_vblank_cadence_breaks_alone_log_no_warning(fppd):
    """At ChannelOut info, a healthy display whose flips only change cadence
    logs no flip-path line in 25 s.

    Regression: 33acdc6a7. Cadence breaks counted as flip-path events, and
    jitter makes them continuously, so the Warn line repeated every 10 s for
    the whole show (57% of a show night's fppd.log on a Pi 5 at 80 Hz /
    40 fps). Unfixed this logs the line two or three times."""
    lines = run_matrix(fppd, "info", 25)
    assert not lines, f"{len(lines)} flip-path lines at info with no flip-path delay: {lines}"


def test_vblank_cadence_breaks_are_still_logged_at_debug(fppd):
    """At ChannelOut debug the same display logs the flip-path line, counting
    the cadence breaks and no delay, and still no more than once in 10 s.

    Shows the info-level test above ran with cadence breaks to hide (33acdc6a7
    kept them at Debug, with their counters); passes on both sides of it."""
    lines = run_matrix(fppd, "debug", 25)
    assert 1 <= len(lines) <= 3, lines
    slow, timeouts, rejects, breaks = lines[-1]
    assert breaks > 50, lines
    assert (slow, timeouts, rejects) == (0, 0, 0), lines
