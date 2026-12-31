"""WLED effects on models over 255 pixels wide or high."""

import time

import pytest

from ddp import DdpReceiver
from test_overlays import effect, matrix, setup
from test_wled_matrix_bugs import survives


# 255 always worked. 256 was cut to 0, which made the effect one plain colour;
# 300 and 640 to 44 and 128, which drew the picture in the first few rows.
@pytest.mark.parametrize("width, height", [(255, 32), (256, 32), (300, 32), (640, 32), (32, 255), (32, 256), (32, 300)])
def test_an_effect_fills_a_wide_or_high_matrix(fppd, width, height):
    """WLED - Rainbow on models up to 640 wide and 300 high lights every
    pixel, in many colours.

    Regression: the sizes were kept in 8 bits."""
    channels = width * height * 3
    setup(fppd, [matrix("M", width=width, height=height)], channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        effect(fppd, "M", "WLED - Rainbow")
        since = time.monotonic()
        time.sleep(3)
        fppd.check_alive()
        assert rx.wait_frames(5, since=since), "output stopped"
        f = rx.last()
    px = [f[i:i + 3] for i in range(0, channels, 3)]
    dark = [divmod(i, width) for i, p in enumerate(px) if not any(p)]
    assert not dark, f"{len(dark)} of {len(px)} pixels dark, from (row, column) {dark[0]}"
    assert len(set(px)) > 10, f"only the colours {set(px)}"


@pytest.mark.parametrize("width, height", [(256, 256), (512, 128), (640, 360)])
@pytest.mark.parametrize("name", ["WLED - PS Fire", "WLED - Hiphotic"])
def test_a_matrix_too_big_for_wled_does_not_crash(fppd, name, width, height):
    """65536 pixels, one more than WLED can count, and 640x360: fppd lives.
    The effects draw nothing there.

    Regression: PS Fire on 640x360 was drawn past the end of its memory."""
    survives(fppd, [(width, height)], name, 5)
