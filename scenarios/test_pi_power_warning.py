"""The Raspberry Pi under-voltage warning, from the firmware's get_throttled
word (/dev/vcio), answered by fakevcio.c.

Device only: run-local.sh on a Pi (the check is compiled for the Pi platform).
"""

import os
import time

import pytest

import shims
from test_dpi_pixels import on_pi

pytestmark = pytest.mark.skipif(not on_pi(), reason="the power check is built for a Raspberry Pi")

WARNING = "Raspberry Pi Voltage Too Low"


def warned(fppd):
    return any(WARNING in str(w) for w in fppd.get("/fppd/warnings"))


def supply(fppd, word):
    fppd.write("tmp/throttled", word + "\n")


def test_the_voltage_warning_waits_for_repeated_bad_readings_and_goes_when_they_stop(fppd):
    """An under-voltage reading marks powerBad at once, but the banner
    "Raspberry Pi Voltage Too Low" only goes up after more than five bad
    readings in a row, and comes down after more than five good ones. The
    reading comes from the get_throttled mailbox word on /dev/vcio.

    Regression: afebeef13 (and c30f26f79, which moved the power-bad test from
    the PWR led to this word). The banner went up on the first bad reading, so a
    single dip at power-up left it on screen; (comes down: a later change.)

    Also 6fa534a38, fppd's half of the header bolt: the reading reaches
    /fppd/status as powerBad (shown red on a CM5 with the field taken out).
    """
    supply(fppd, "0x1")
    fppd.start(preload=[shims.build("fakevcio.c")],
               extra_env={"FAKEVCIO_FILE": os.path.join(fppd.media, "tmp", "throttled")})
    fppd.wait_for(lambda: fppd.get("/fppd/status").get("powerBad") is True, timeout=15,
                  what="powerBad from the first bad reading")
    assert not warned(fppd), "the banner went up on the first bad reading"
    fppd.wait_for(lambda: warned(fppd), timeout=30, what="the warning after repeated bad readings")
    supply(fppd, "0x0")
    fppd.wait_for(lambda: not warned(fppd), timeout=40, what="the warning to come down after good readings")
    assert fppd.get("/fppd/status").get("powerBad") is False


def reads(path):
    try:
        with open(path) as f:
            return [int(line) for line in f if line.strip()]
    except FileNotFoundError:
        return []


def test_a_playing_fppd_reads_the_throttled_state_at_most_once_a_second(fppd):
    """While a sequence plays, the main loop wakes every 10 ms and runs the
    API server's periodic work several times a second; the get_throttled
    mailbox read in it happens at most once a second.

    Regression: e38f7d665. Each of those wakes did a synchronous VideoCore
    mailbox round trip on the main loop (about five a second while playing),
    and the "more than five bad readings" before the under-voltage banner
    meant about a second of a busy fppd instead of the six seconds meant.
    """
    from fseq import solid_frames
    from show import CHANNELS, install

    log = os.path.join(fppd.media, "tmp", "vcio-reads")
    install(fppd, solid_frames(20 * 30, CHANNELS, 0x40), step_ms=50)
    fppd.start(preload=[shims.build("fakevcio.c")],
               extra_env={"FAKEVCIO_FILE": os.path.join(fppd.media, "tmp", "throttled"),
                          "FAKEVCIO_LOG": log})
    fppd.wait_for(lambda: reads(log), timeout=15, what="the first throttled read")
    fppd.command("Start Playlist", "Show", "true", "false")
    fppd.wait_for(lambda: fppd.get("/fppd/status").get("status_name") == "playing",
                  timeout=10, what="the sequence to play")
    time.sleep(1)
    start = time.monotonic()
    before = len(reads(log))
    time.sleep(6)
    window = time.monotonic() - start
    assert fppd.get("/fppd/status").get("status_name") == "playing", "the sequence stopped early"
    got = reads(log)
    n = len(got) - before
    # The control: the reads go on while playing.
    assert n >= 3, f"only {n} throttled reads in {window:.1f}s of playing"
    assert n <= window + 1, (f"{n} throttled reads in {window:.1f}s of playing "
                             f"(more than one a second)")
    gaps = [b - a for a, b in zip(got[before:], got[before + 1:])]
    assert min(gaps) >= 990, f"two reads {min(gaps)} ms apart: {gaps}"
