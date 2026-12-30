"""WLED effects that run out of bounds on small matrices, and ones that stay
black. Each is an open fppd bug (strict xfail) next to a control: the same
effect one step away, where it works."""

import os
import time

import pytest

from ddp import DdpReceiver
from fppd import FppdDied
from test_overlays import effect, matrix, setup
from test_wled_matrix_sweep import layout



def bug(why):
    return pytest.mark.xfail(reason=why, raises=AssertionError, strict=True)


def overrun(value, why):
    """A case that writes a little past the effect's memory. ASan stops at
    the first such write; without it fppd crashes now and then, whenever
    something needed was there, so other flavors leave the case out."""
    return [pytest.param(value, marks=bug(why))] if os.environ.get("FPP_FLAVOR") == "asan" else []


def survives(fppd, shapes, name, seconds, **settings):
    """Run the effect on several matrices for a while; fppd has to live."""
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


@pytest.mark.parametrize("height", [3, *overrun(
    2, "FX.cpp mode_fire_2012: the ignition area is at least 3 pixels, so a spark lands past a "
    "2-pixel column's heat")])
def test_fire_2012_on_a_matrix_two_pixels_high(fppd, height):
    """Fire 2012 (default settings) on matrices 3 high, and 2 high, where a
    spark for the last column is read and written one byte past the end of the
    effect's memory."""
    survives(fppd, [(w, height) for w in (2, 8, 12, 20, 40)], "WLED - Fire 2012", 6)


@pytest.mark.parametrize("name", ["WLED - PS 1D Balance", "WLED - PS Hourglass"])
@pytest.mark.parametrize("particles", ["40", pytest.param("0", marks=bug(
    "FX.cpp mode_particleBalance and mode_particleHourglass: 'i < usedParticles - 1' with no "
    "particles in use counts to 4 billion"))])
def test_no_particles_on_a_small_matrix(fppd, name, particles):
    """PS 1D Balance and PS Hourglass on a 5x5 matrix with Intensity, their
    number of particles, at 40 and at 0. At 0 none are in use, and the loop
    over neighbouring particles runs on through memory, swapping what it
    finds, until fppd crashes."""
    survives(fppd, [(5, 5)], name, 4, Intensity=particles)


@pytest.mark.parametrize("width", [6, *overrun(
    3, "FXparticleSystem.cpp renderParticle: a big particle wrapped round a matrix under 6 wide "
    "still lands off it")])
def test_big_wrapping_balls_on_a_narrow_matrix(fppd, width):
    """PS Ballpit with Cylinder ticked, so balls wrap round the sides, and
    Size at the top, on matrices 6 wide and 3 wide, where a ball's far edge
    is drawn past the end of the effect's picture."""
    survives(fppd, [(width, h) for h in (5, 8, 12, 20, 30, 40)] * 4, "WLED - PS Ballpit", 12,
             Speed="60", Intensity="255", Size="255", Cylinder="1")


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
