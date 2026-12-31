"""Two WLED effects whose own 8-bit sums went wrong on ordinary models."""

import time

import pytest

from test_overlays import effect, matrix, setup
from test_wled_matrix_bugs import survives


@pytest.mark.parametrize("width, height", [(100, 50), (40, 40), (600, 40)])
def test_rotozoomer_stays_in_its_picture(fppd, width, height):
    """Rotozoomer on sizes that 128 isn't a multiple of, where it read past
    the end of its picture for a pixel turned to -128.

    Regression: 37ffad901."""
    survives(fppd, [(width, height)] * 3, "WLED - Rotozoomer", 12)


@pytest.mark.parametrize("speed", ["0", "255"])
@pytest.mark.parametrize("width, height", [(200, 100), (255, 255), (300, 200)])
def test_dna_spiral_draws_a_line_128_long(fppd, width, height, speed):
    """DNA Spiral on models over 128 wide, where a line of 128 pixels took 4
    billion steps: the thread that draws the overlays was stuck, and the next
    effect command got no answer.

    Regression: 37ffad901."""
    setup(fppd, [matrix("M", width=width, height=height)], channels=width * height * 3)
    fppd.start()
    effect(fppd, "M", "WLED - DNA Spiral", **{"Scroll speed": speed, "Y frequency": speed})
    for _ in range(4):
        time.sleep(3)
        effect(fppd, "M", "WLED - DNA Spiral", **{"Scroll speed": speed, "Y frequency": speed})
