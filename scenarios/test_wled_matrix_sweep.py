"""Every WLED effect on matrices of awkward shapes and one of a real size,
under the sanitizers, and what each one lights on an ordinary matrix.

test_wled_effects.py runs them one at a time on a 32x16; here each shape has
several models, and an effect stays on its model while the next ones start on
the others, so it gets seconds to run rather than a fraction of one.

Coverage, not a red check: no fix is behind these."""

import collections
import time
import urllib.parse

import pytest

from ddp import DdpReceiver
from test_overlays import matrix, setup, stop_effects

# What an effect may meet: a single column and row, the smallest matrices, a
# long thin one each way, and a panel.
SHAPES = [(1, 9), (9, 1), (2, 2), (3, 5), (2, 40), (40, 2), (64, 32)]
# How many models of each shape: an effect runs for as many starts.
COPIES = 8
GAP = 6


def wled_effects(fppd):
    names = [n for n in fppd.get("/overlays/effects") if n.startswith("WLED")]
    assert len(names) > 150, names
    return names


def describe(fppd, name):
    return fppd.get("/overlays/effects/" + urllib.parse.quote(name))["args"]


def start(fppd, model, name, args):
    fppd.command("Overlay Model Effect", model, "Enabled", name, *args)


def layout(shapes):
    """Models of the given (name, w, h), GAP unused channels after each, the
    channels in all, and the unused ones."""
    models, unused, ch = [], [], 0
    for name, w, h in shapes:
        models.append(matrix(name, start=ch + 1, width=w, height=h))
        ch += w * h * 3
        unused += range(ch, ch + GAP)
        ch += GAP
    return models, ch, unused


def crashes(name, level, w, h):
    """The effects that run out of bounds here, each in a test of its own in
    test_wled_matrix_bugs.py: only for them is a shape left out."""
    small = w * h < 128
    return {"WLED - Fire 2012": h <= 2,
            "WLED - PS 1D Balance": level == "min" and small,
            "WLED - PS Hourglass": level == "min" and small,
            "WLED - PS Ballpit": level == "max" and w < 6}.get(name, False)


# Black whatever their settings, also in test_wled_matrix_bugs.py.
DARK = {"WLED - Distortion Waves", "WLED - Firenoise", "WLED - TV Simulator"}


def value(arg, level):
    """An argument at the bottom of its range with its box unticked (min),
    or in the middle (mid) or at the top (max) with it ticked."""
    kind = arg.get("type")
    if kind == "range":
        lo, hi = int(arg["min"]), int(arg["max"])
        return str({"min": lo, "mid": (lo + hi) // 2, "max": hi}[level])
    if kind == "bool":
        return "0" if level == "min" else "1"
    if arg["name"] == "Text":
        return "Merry Xmas!"
    return arg.get("default", "")


@pytest.mark.parametrize("part", [0, 1])
@pytest.mark.parametrize("level", ["min", "mid", "max"])
def test_every_effect_on_awkward_matrices(fppd, level, part):
    """Every WLED effect, on seven shapes at once from one column to 64x32,
    with its sliders at the bottom, the middle or the top (its options ticked
    for the last two): fppd stays up and keeps sending, and nothing lights a
    channel between the models."""
    models, channels, unused = layout(
        [(f"M{s}x{c}", w, h) for s, (w, h) in enumerate(SHAPES) for c in range(COPIES)])
    setup(fppd, models, channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        names = wled_effects(fppd)[part::2]
        for i, name in enumerate(names):
            args = [value(a, level) for a in describe(fppd, name)]
            for s, (w, h) in enumerate(SHAPES):
                if not crashes(name, level, w, h):
                    start(fppd, f"M{s}x{i % COPIES}", name, args)
            fppd.check_alive()
            time.sleep(0.05)
        since = time.monotonic()
        assert rx.wait_frames(20, timeout=20, since=since), "output stopped"
        for _, frame in rx.snapshot():
            lit = [c for c in unused if frame[c]]
            assert not lit, f"channels {lit} between the models were lit"
        for m in models:
            stop_effects(fppd, m["Name"])


def test_every_effect_lights_a_matrix(fppd):
    """Every WLED effect but the three in DARK lights something on a 16x16
    matrix within 30 s of starting with the settings its page offers, the
    sound effects too (they make up a sound when there is none)."""
    w, h, slots = 16, 16, 24
    size = w * h * 3
    models, channels, _ = layout([(f"M{i}", w, h) for i in range(slots)])
    setup(fppd, models, channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        waiting = collections.deque(n for n in wled_effects(fppd) if n not in DARK)
        running, dark = {}, []
        while waiting or running:
            last = rx.last() or bytes(channels)
            for i in range(slots):
                at = i * (size + GAP)
                # Only on a black model: an effect that draws nothing would
                # leave the last one's picture there.
                if i not in running and waiting and not any(last[at:at + size]):
                    name = waiting.popleft()
                    start(fppd, f"M{i}", name, [a.get("default", "") for a in describe(fppd, name)])
                    running[i] = (name, time.monotonic())
            time.sleep(0.2)
            now = time.monotonic()
            frames = rx.snapshot()
            for i, (name, since) in list(running.items()):
                at = i * (size + GAP)
                if any(any(f[at:at + size]) for t, f in frames if t >= since):
                    pass
                elif now > since + 30:
                    dark.append(name)
                else:
                    continue
                del running[i]
                stop_effects(fppd, f"M{i}")
        fppd.check_alive()
    assert not dark, f"nothing lit in 30 s: {dark}"
