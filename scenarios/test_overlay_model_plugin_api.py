"""The methods of PixelOverlayModel that nothing in FPP calls and plugins do:
drawing a picture scaled to the model, and reading its pixels back."""

import pytest

from ddp import DdpReceiver
from native_plugin import install
from test_overlays import matrix, put, raw_data, setup, wait_output

W, H = 4, 2
# A 2 x 4 picture for the 4 x 2 model: columns twice as wide, every other row.
SMALL = [[(10 * y + x + 1, 100 + 10 * y + x, 50, 9) for x in range(2)] for y in range(4)]


def pixels(bpp, pixel):
    return bytes(v for y in range(H) for x in range(W) for v in pixel(x, y)[:bpp])


@pytest.mark.parametrize("cpn", [3, 4], ids=["RGB", "RGBW"])
def test_a_plugin_draws_and_reads_a_model(fppd, cpn):
    """A plugin's picture is scaled to the model, in the channels and in the
    overlay buffer; a pixel reads back as it was drawn, an RGBW one with its
    white added to the colours when asked for as RGB, and one off the model
    leaves nothing changed; and the model's data as JSON is the lights'."""
    install(fppd, features=["NATIVE_MODEL"])
    setup(fppd, [matrix(width=W, height=H, cpn=cpn)])

    def plugin(*args):
        return fppd.command("Native Test Model", "M", *args)

    small = bytes(v for row in SMALL for px in row for v in px[:cpn]).hex()
    scaled = pixels(cpn, lambda x, y: SMALL[y * 2][x // 2])
    r, g, b, w = SMALL[2][1]
    white = w if cpn == 4 else 0
    read = f"{r + white} {g + white} {b + white}, {r} {g} {b} {white}"
    with DdpReceiver(150) as rx:
        fppd.start()
        put(fppd, "model/M/state", {"State": 1})

        def on_the_wire(want, what):
            wait_output(fppd, rx, lambda f: f[:len(want)] == want and not any(f[len(want):]), what)

        assert plugin("scale", 2, 4, small) == "done"
        on_the_wire(scaled, "the scaled picture")
        # getPixelValue() leaves w alone on a model with no white.
        got = plugin("get", 3, 1)
        assert got == (read if cpn == 4 else read[:-1] + "-1"), got
        assert plugin("get", W, 0) == "-1 -1 -1, -1 -1 -1 -1"
        assert plugin("get", 0, -1) == "-1 -1 -1, -1 -1 -1 -1"

        assert plugin("fill", 5, 6, 7) == "done"
        filled = pixels(cpn, lambda x, y: (5, 6, 7, 0))
        on_the_wire(filled, "the fill")
        assert plugin("json") == list(filled)
        assert plugin("rle") == [W * H, *filled[:cpn]]

        assert plugin("oscale", 2, 4, small) == "done"
        on_the_wire(scaled, "the picture scaled into the overlay buffer")
        assert plugin("oget", 3, 1) == read
        assert plugin("oget", W, 0) == "0 0 0, 0 0 0 0"
        assert plugin("oset", 0, 0, 1, 2, 3) == "done"
        assert plugin("oset", 0, H, 200, 200, 200) == "done"  # off the model
        want = bytes([1, 2, 3, 0][:cpn]) + scaled[cpn:]
        on_the_wire(want, "the one pixel drawn")
        assert raw_data() == want
        assert plugin("json") == list(want)
        runs = plugin("rle")
        assert b"".join(bytes(runs[i + 1:i + 1 + cpn]) * runs[i] for i in range(0, len(runs), cpn + 1)) == want
