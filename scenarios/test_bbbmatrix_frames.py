"""BBBMatrix (the LED panel output of the Octoscroller and PocketScroller
capes, "LEDscapeMatrix" in the config) in run.sh's container: what its PRU
program would be given, and what the user is told when it can't run.

The output is the tree's own source, built by bbsim.py, with bbsim.cpp for
the PRU's side and TI's compiler. What the program makes of a frame is
test_am335x_pru.py's, on a board.

Coverage, not red checks: no fix is behind these tests except where a
docstring names one.
"""

import json
import os
import struct

import pytest

import oled
from badoutput import light as set_channels
from bbsim import beagle  # noqa: F401 -- a fixture
from test_am62x_panels import matrix, panels_config

SCRIPT = "compileMatrix.sh"
LANES = ["r1", "g1", "b1", "r2", "g2", "b2"]
# The first two outputs of the tree's PocketScroller
OUTPUTS = [["P2-10", "P2-08", "P2-06", "P2-04", "P2-02", "P2-01"], ["P2-27", "P2-25", "P2-05", "P2-24", "P2-22", "P2-18"]]
PINOUT = {
    "name": "PocketScroller", "longName": "PocketScroller", "pru": 0, "timing": 2,
    "controls": {"gpio": 3, "latch": {"pin": "P1-36", "type": "pruout"}, "oe": {"pin": "P1-29", "type": "pruout"},
                 "clock": {"pin": "P1-33", "type": "gpio"},
                 **{f"sel{n}": {"pin": p, "type": "pruout"}
                    for n, p in enumerate(["P2-32", "P2-30", "P1-31", "P2-34", "P2-28"])}},
    "outputs": [{"pins": dict(zip(LANES, o))} for o in OUTPUTS]}


def panels(outputs=(0,), **over):
    return matrix(1, outputs, subType="LEDscapeMatrix", **over)


def start(beagle, cfg, pinout=PINOUT):
    path = os.path.join(oled.MEDIA, "tmp", "panels")
    os.makedirs(path, exist_ok=True)
    if pinout is not None:
        with open(os.path.join(path, "PocketScroller.json"), "w") as f:
            f.write(pinout if isinstance(pinout, str) else json.dumps(pinout))
    beagle.fppd.write("config/channeloutputs.json", panels_config(cfg))
    beagle.start()


def pixel(fppd, x, y, rgb):
    for c, v in enumerate(rgb):
        if v:
            ch = 1 + (y * 64 + x) * 3 + c
            set_channels(fppd, ch, ch, v)


def frame(beagle, by_row=False, width=64, rows=16):
    """A frame as light: {(output, lane, row, position): on time}, and the on
    time of a pixel that is on in every bit plane. A plane is a word per GPIO
    bank for each position of each row; the program is built with each
    plane's on time, the first shown being BRIGHTNESS<depth>."""
    args = beagle.compiled(SCRIPT)
    bits = int(args["-DBITS"])
    on = [int(args[f"-DBRIGHTNESS{n}"]) for n in range(bits, 0, -1)]
    data, _ = beagle.frame(width * rows * bits * 16, pru=0)
    pins = beagle.pins()
    where = {pins[p]: (o, lane) for o, ps in enumerate(OUTPUTS) for lane, p in enumerate(ps)}
    light = {}
    for i, word in enumerate(struct.unpack(f"<{len(data) // 4}I", data)):
        if not word:
            continue
        pos, bank = divmod(i, 4)
        line, x = divmod(pos, width)
        row, plane = divmod(line, bits) if by_row else divmod(line, rows)[::-1]
        for bit in range(32):
            if word >> bit & 1:
                key = (*where[(bank, bit)], row, x)
                light[key] = light.get(key, 0) + on[plane]
    return light, sum(on)


def lit(beagle, expected, **kw):
    seen = []

    def there():
        seen[:] = frame(beagle, **kw)
        return set(seen[0]) == set(expected)
    try:
        beagle.fppd.wait_for(there, timeout=15, what="the pixels to reach the frame")
    except TimeoutError:
        raise AssertionError(f"lit {sorted(seen[0]) if seen else None}\nnot {sorted(expected)}") from None
    return seen


@pytest.mark.parametrize("by_row", [False, True], ids=["by-depth", "by-row"])
def test_the_corner_pixels_go_to_their_own_pins_and_row(beagle, by_row):
    """Two 64x32 panels, one on each of two outputs, with a corner lit in one
    colour each: every one goes to that output's own pin for the colour and
    half, at its row and column, with either Panel Output Order, and the
    program is built for the same order."""
    start(beagle, panels((0, 1), panelOutputOrder=by_row))
    for x, y, rgb in [(0, 0, (255, 0, 0)), (63, 31, (0, 255, 0)), (0, 32, (0, 0, 255)), (63, 63, (255, 255, 255))]:
        pixel(beagle.fppd, x, y, rgb)
    light, full = lit(beagle, [(0, 0, 0, 0), (0, 4, 15, 63), (1, 2, 0, 0),
                               (1, 3, 15, 63), (1, 4, 15, 63), (1, 5, 15, 63)], by_row=by_row)
    assert set(light.values()) == {full}, light
    args = beagle.compiled(SCRIPT)
    assert ("-DOUTPUTBYROW" in args) == by_row and ("-DOUTPUTBYDEPTH" in args) != by_row, args


@pytest.mark.parametrize("depth,bits,by_row", [
    (6, 6, False), (7, 7, True), (8, 8, False), (12, 12, False), (-9, 9, True), (5, 8, False),
], ids=["6", "7-by-row", "8", "12", "9-blanked", "5-is-8"])
def test_a_grey_is_as_bright_at_every_color_depth(beagle, depth, bits, by_row):
    """White and two greys at each colour depth, one of them out of range (8
    bits then): each is lit for its gamma 2.2 share of the time white is, to
    within a step or so of that depth. A negative depth (the old way to ask
    for a blank row) blanks between rows.

    The control for the same test of BBShiftPanel, where 6 and 7 bits are
    wrong: this output had that bug too, and takes the high bits now.
    """
    start(beagle, panels(panelColorDepth=depth, panelOutputOrder=by_row))
    greys = {0: 255, 1: 150, 2: 90}
    for x, v in greys.items():
        pixel(beagle.fppd, x, 0, (v, v, v))
    light, full = lit(beagle, [(0, lane, 0, x) for x in greys for lane in range(3)], by_row=by_row)
    args = beagle.compiled(SCRIPT)
    assert args["-DBITS"] == str(bits) and ("-DOUTPUTBLANKROW" in args) == (depth < 0), args
    for (_, _, _, x), cycles in light.items():
        want = (greys[x] / 255) ** 2.2
        assert abs(cycles / full - want) <= 1.1 / (2 ** bits - 1) + 1e-3, \
            f"{greys[x]} is lit {cycles / full:.4f} of white's time, not {want:.4f}"


@pytest.mark.parametrize("asked,runs", [(3, 3), (0, 10), (11, 10)])
def test_brightness_shortens_every_bit_and_lengthens_the_gap(beagle, asked, runs):
    """The program for brightness 3 has the panel on for 3/10 of the time the
    one for 10 has, and off for the rest, so the refresh rate stays; one out
    of range is 10."""
    start(beagle, panels(brightness=asked))
    args = beagle.compiled(SCRIPT)
    on, off = int(args["-DBRIGHTNESS8"]), int(args["-DDELAY8"])
    assert abs(on / (on + off) - runs / 10) < 0.001, args


@pytest.mark.parametrize("over,pinout,says", [
    ({"panelScan": 8}, PINOUT, "panel interleave '0' is not valid for a 64x32 1/8 scan panel"),
    ({}, None, "no output pin configuration for PocketScroller"),
    ({}, "{ not json", "could not read pin configuration for PocketScroller"),
], ids=["interleave", "no-pinout", "broken-pinout"])
def test_a_matrix_that_cannot_run_says_why(beagle, over, pinout, says):
    """A scan rate with no matching interleave, a cape with no panel pinout
    and one whose pinout can't be read: fppd runs, and the warning says which
    it is."""
    start(beagle, panels(**over), pinout)
    assert any(says in w for w in beagle.warnings()), beagle.warnings()


def test_a_matrix_too_big_for_the_prus_memory_is_reported(beagle):
    """Sixteen 64x64 panels in a chain at 12 bits need 6 MB of the 4 MB the
    PRUs have: the user is told to have fewer panels or bits, and fppd
    runs."""
    big = panels(panelHeight=64, panelScan=32, panelColorDepth=12, panels=[
        {"outputNumber": 0, "panelNumber": n, "colorOrder": "", "xOffset": 64 * n, "yOffset": 0, "orientation": "N"}
        for n in range(16)])
    start(beagle, big)
    assert any("no room in the PRU DDR region - reduce panel count/color depth" in w for w in beagle.warnings()), \
        beagle.warnings()


def test_a_program_that_does_not_build_is_warned_about(beagle):
    """The panel program can't be built for this config: the user is told the
    PRU could not be started."""
    beagle.no_compiler()
    start(beagle, panels())
    assert any("BBBMatrix: Unable to start PRU" in w for w in beagle.warnings()), beagle.warnings()
