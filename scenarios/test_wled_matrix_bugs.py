"""WLED effects that ran out of bounds on small matrices, and ones that stay
black: those are open fppd bugs (strict xfail). Each is next to a control: the
same effect one step away, where it always worked."""

import time

import pytest

from ddp import DdpReceiver
from fppd import FppdDied
from test_overlays import effect, matrix, setup
from test_wled_matrix_sweep import describe, layout, start, value


def bug(why):
    return pytest.mark.xfail(reason=why, raises=AssertionError, strict=True)


def survives(fppd, shapes, name, seconds, **settings):
    """Run the effect on several matrices for a while; fppd has to live. ASan
    stops at the first write out of bounds; without it fppd crashed now and
    then, whenever something needed was there."""
    models, channels, _ = layout([(f"M{i}", w, h) for i, (w, h) in enumerate(shapes)])
    setup(fppd, models, channels=channels)
    fppd.start()
    died = None
    try:
        for m in models:
            effect(fppd, m["Name"], name, **settings)
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            fppd.check_alive()
            time.sleep(0.1)
        fppd.get("/fppd/version")
    except (FppdDied, OSError) as e:
        # A closed connection, or fppd's exit seen first.
        died = e
        fppd.exit_expected = True  # reported here, not again at the end
    assert died is None, f"fppd died running {name} on {shapes}: {died}"


@pytest.mark.parametrize("height", [3, 2])
def test_fire_2012_on_a_matrix_two_pixels_high(fppd, height):
    """Fire 2012 (default settings) on matrices 3 high, and 2 high, where a
    spark for the last column was read and written one byte past the end of the
    effect's memory.

    Regression: 9448aaa44."""
    survives(fppd, [(w, height) for w in (2, 8, 12, 20, 40)], "WLED - Fire 2012", 6)


@pytest.mark.parametrize("name", ["WLED - PS 1D Balance", "WLED - PS Hourglass"])
@pytest.mark.parametrize("particles", ["40", "0"])
def test_no_particles_on_a_small_matrix(fppd, name, particles):
    """PS 1D Balance and PS Hourglass on a 5x5 matrix with Intensity, their
    number of particles, at 40 and at 0. At 0 none were in use, and the
    loop over neighbouring particles ran on through memory, swapping what it
    found, until fppd crashed.

    Regression: bd0430640."""
    survives(fppd, [(5, 5)], name, 4, Intensity=particles)


@pytest.mark.parametrize("width", [6, 3])
def test_big_wrapping_balls_on_a_narrow_matrix(fppd, width):
    """PS Ballpit with Cylinder ticked, so balls wrap round the sides, and
    Size at the top, on matrices 6 wide and 3 wide, where a ball's far edge
    was drawn past the end of the effect's picture.

    Regression: a1e63a74a."""
    survives(fppd, [(width, h) for h in (5, 8, 12, 20, 30, 40)] * 4, "WLED - PS Ballpit", 12,
             Speed="60", Intensity="255", Size="255", Cylinder="1")


@pytest.mark.parametrize("width", [8, 2])
def test_a_big_box_ball_bounces_in_a_narrow_matrix(fppd, width):
    """PS Box with everything at the top on matrices 8 wide and 2 wide, where
    a ball wider than the matrix bounced off one wall to beyond the other and
    was drawn past the end of the effect's picture.

    Regression: a1e63a74a."""
    models, channels, _ = layout([(f"M{i}", width, h) for i, h in enumerate((2, 3, 4, 5, 8) * 4)])
    setup(fppd, models, channels=channels)
    fppd.start()
    args = [value(a, "max") for a in describe(fppd, "WLED - PS Box")]
    for m in models:
        start(fppd, m["Name"], "WLED - PS Box", args)
    end = time.monotonic() + 15
    while time.monotonic() < end:
        fppd.check_alive()
        time.sleep(0.1)


@pytest.mark.parametrize("width, height", [(8, 16), (2, 16), (3, 16), (16, 2), (16, 3)])
def test_a_ball_bigger_than_the_matrix_is_seen(fppd, width, height):
    """PS Box, and PS Ballpit with Walls, with the biggest balls: on a matrix
    2 or 3 wide or high they are lit as on one 8 wide. Balls stuck off the
    edge left it black (when high, before the fix as well).

    Regression: a1e63a74a."""
    models, channels, _ = layout([("Box", width, height), ("Pit", width, height)])
    setup(fppd, models, channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        for m, name, own in (("Box", "WLED - PS Box", {}),
                             ("Pit", "WLED - PS Ballpit", {"Size": "254", "Cylinder": "0"})):
            start(fppd, m, name, [own.get(a["name"], value(a, "max")) for a in describe(fppd, name)])
        time.sleep(4)  # the balls drop in
        since = time.monotonic()
        time.sleep(6)
        fppd.check_alive()
        frames = [f for _, f in rx.snapshot(since)]
    assert len(frames) > 20, "output stopped"
    share = {}
    for m in models:
        at = m["StartChannel"] - 1
        share[m["Name"]] = sum(any(f[at:at + width * height * 3]) for f in frames) / len(frames)
    assert min(share.values()) > 0.8, f"share of frames with any light: {share}"


GAMMA = "colors.cpp: nothing calls calcGammaTable(), so gamma8() is 0 for everything"
PALETTE = "FX.cpp mode_2Dfirenoise: its palette is loaded into itself before it is constructed"


@pytest.mark.parametrize("name, settings", [
    pytest.param("WLED - TV Simulator", {}, marks=bug(GAMMA)),
    pytest.param("WLED - Distortion Waves", {}, marks=bug(GAMMA)),
    pytest.param("WLED - Firenoise", {"Palette": "0"}, marks=bug(PALETTE)),
    ("WLED - Firenoise", {"Palette": "1"}),
], ids=["tv_simulator", "distortion_waves", "firenoise", "firenoise_own_palette"])
def test_an_effect_that_stays_black(fppd, name, settings):
    """TV Simulator, Distortion Waves, and Firenoise with its Palette box
    unticked (as it starts), light a 16x16 matrix. Firenoise with the box
    ticked does."""
    channels = 16 * 16 * 3
    setup(fppd, [matrix("M", width=16, height=16)], channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        effect(fppd, "M", name, **settings)
        since = time.monotonic()
        while time.monotonic() < since + 8 and not any(rx.last() or b""):
            time.sleep(0.1)
        fppd.check_alive()
        assert rx.wait_frames(20, since=since), "output stopped"
        assert any(rx.last()), f"{name} is black after 8 s"
