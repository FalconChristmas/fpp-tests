"""An effect started with no sequence playing never sets the output slower than
20 fps, or than the bridging interval (E131BridgingInterval) if that is longer
than 50 ms. Counted on the wire.

Regression: 6fbe8b6fe. StartEffect() set the one shared rate from the
effect: a 4 fps one slowed overlays, bridge input and tests to 4 fps, and they
stayed there after it stopped.
"""

import os
import time

import pytest

from ddp import DdpReceiver
from fseq import solid_frames, write_fseq
from show import CHANNELS, ddp_output
from test_effects import assert_plays_at, outputs_only, play_once, rate_effect
from test_overlays import effect, matrix, put

MODEL = "M"
WIDTH, HEIGHT = 10, 4       # channels 1-120
SHOWS_FX = 130              # a channel (from 0) only the effects light
FX_LEVEL = 0x20
RANGE = 140                 # the overlay range, 140 to the last channel


def setup(fppd, interval=None):
    """A model, a DDP output, a 4 fps and a 20 fps effect file."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        matrix(MODEL, width=WIDTH, height=HEIGHT)]})
    fppd.settings(DisableFakeNetworkBridges="1")
    if interval:
        fppd.settings(E131BridgingInterval=str(interval))
    for name, step in (("Slow", 250), ("Twenty", 50)):
        write_fseq(os.path.join(fppd.media, "sequences", name + ".fseq"),
                   solid_frames(40, CHANNELS, FX_LEVEL), step_ms=step)


def start_idle(fppd, rx):
    """Start fppd and let its startup frames finish. The output takes up the
    bridging interval only on a pass with nothing to send; an overlay or effect
    that got in before the first one would leave it at 50 ms."""
    fppd.start()
    assert rx.wait_frames(1), "no startup frames"
    time.sleep(0.5)


def overlay(fppd):
    """Something that always needs output: a range held at one value."""
    put(fppd, f"range/{RANGE}-{CHANNELS}", {"Value": 9})


def start(fppd, name):
    fppd.command("FSEQ Effect Start", name, "true", "false")
    assert [e["name"] for e in fppd.get("/fppd/effects")["runningEffects"]] == [name]


def stop(fppd, name):
    fppd.command("FSEQ Effect Stop", name)


def fps(rx, seconds=2.0, effect_on=None):
    """Output frames a second. effect_on: whether an effect must show in every
    frame, or in none."""
    time.sleep(0.6)
    since = time.monotonic()
    time.sleep(seconds)
    frames = rx.snapshot(since)
    took = time.monotonic() - since
    assert frames, "no output"
    if effect_on is not None:
        lit = {f[SHOWS_FX] == FX_LEVEL for _, f in frames}
        assert lit == {effect_on}, f"the effect was {'not ' if effect_on else ''}showing"
    return len(frames) / took


def near(rate, want):
    """Within a quarter: a busy host drifts, and the rates told apart here (4,
    10, 20, 40, 100) are at least twice each other."""
    return abs(rate - want) <= want * 0.25


@pytest.mark.parametrize("interval, idle, slowest", [(None, 20, 20), (25, 40, 20), (100, 10, 10)])
def test_a_slow_effect_does_not_slow_the_output(fppd, interval, idle, slowest):
    """With an overlay on, a 4 fps effect takes the output no lower than 20 fps
    (10 at a 100 ms bridging interval), while it plays and after it stops."""
    setup(fppd, interval)
    with DdpReceiver(CHANNELS) as rx:
        start_idle(fppd, rx)
        overlay(fppd)
        before = fps(rx, effect_on=False)
        start(fppd, "Slow")
        during = fps(rx, effect_on=True)
        stop(fppd, "Slow")
        after = fps(rx, effect_on=False)
    assert near(before, idle) and near(during, slowest) and near(after, slowest), \
        f"{before}, {during}, {after} fps before, during and after the effect, not {idle}, {slowest}, {slowest}"


@pytest.mark.parametrize("interval", [10, 100])
def test_a_20_fps_effect_goes_out_at_20(fppd, interval):
    """A lone 20 fps effect goes out at its own rate whatever the bridging
    interval. Not a regression test: it did before the fix too."""
    setup(fppd, interval)
    with DdpReceiver(CHANNELS) as rx:
        start_idle(fppd, rx)
        start(fppd, "Twenty")
        rate = fps(rx, effect_on=True)
    assert near(rate, 20), rate


def test_a_slow_effect_still_plays_at_its_own_speed(fppd):
    """A lone 10 fps effect, sent at 20, takes its own three seconds and shows
    its frames. Not a regression test: it did before the fix too."""
    outputs_only(fppd)
    lookup = rate_effect(fppd, "Ten", 30, 100)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        shown = play_once(fppd, rx, "Ten", lookup)
    assert_plays_at(shown, 30, 100, 28)


def test_a_wled_effect_keeps_its_pace_after_a_slow_effect(fppd):
    """A WLED effect, which paces itself by the output, redraws about as often
    after a 4 fps effect as before it."""
    setup(fppd)

    def redraws(rx, seconds=3.0):
        time.sleep(0.6)
        since = time.monotonic()
        time.sleep(seconds)
        seen = [f[:WIDTH * HEIGHT * 3] for _, f in rx.snapshot(since)]
        return sum(a != b for a, b in zip(seen, seen[1:])) / (time.monotonic() - since)

    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        effect(fppd, MODEL, "WLED - Rainbow", Speed="250")
        before = redraws(rx)
        start(fppd, "Slow")
        time.sleep(1)
        stop(fppd, "Slow")
        after = redraws(rx)
    assert before > 10, f"the WLED effect redrew only {before:.1f} times a second to begin with"
    assert after > before * 0.5, f"{after:.1f} redraws a second after the slow effect, {before:.1f} before"


def test_a_channel_test_keeps_its_pace_after_a_slow_effect(fppd):
    """Test mode goes out at 20 fps while a 4 fps effect runs, and after."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Test Start", "100", "RGB Cycle", f"1-{CHANNELS}", "R-G-B")
        start(fppd, "Slow")
        during = fps(rx)
        stop(fppd, "Slow")
        after = fps(rx)
    assert near(during, 20) and near(after, 20), (during, after)


def test_bridge_input_goes_out_at_20_fps_after_a_slow_effect(fppd):
    """Bridged E1.31 goes out at 20 fps during and after a 4 fps effect."""
    import test_bridge_inputs as bridge
    from packets import E131_PORT, Sender, e131
    bridge.setup(fppd)
    write_fseq(os.path.join(fppd.media, "sequences", "Slow.fseq"),
               solid_frames(40, CHANNELS, FX_LEVEL), step_ms=250)
    data = bytes([0x7F]) * bridge.E131_SIZE

    def rate(out, seconds=2.0):
        time.sleep(0.6)
        since = time.monotonic()
        time.sleep(seconds)
        with out.lock:
            sent = sum(1 for t, d in out.packets if t >= since and len(d) == bridge.CHANNELS)
        return sent / (time.monotonic() - since)

    with bridge.Listener(bridge.OUT_PORT) as out:
        fppd.start()
        with Sender(lambda n: [(e131(10, data, seq=n), E131_PORT)]):
            bridge.wait_output(fppd, out, lambda f: any(f), "the bridged data")
            start(fppd, "Slow")
            during = rate(out)
            stop(fppd, "Slow")
            after = rate(out)
    assert near(during, 20) and near(after, 20), (during, after)
