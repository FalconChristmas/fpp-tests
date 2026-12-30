"""Where a WLED effect lands on a matrix: the buffer mappings, a 1D effect
spread over two dimensions, the model's wiring, and models that share pixels.

FPP offers no mirror, reverse, transpose, grouping or spacing for a WLED
effect, and no effect turns them on for itself.

Coverage, not a red check, except where a test is marked: no fix is behind
these."""

import math
import time

import pytest

from ddp import DdpReceiver
from test_overlay_geometry import LIT, percent
from test_overlays import effect, keeps_sending, matrix, setup, stop_effects, submodel, wait_output


def grid(frame, w, h, first=0):
    """The frame as rows of (r, g, b), wired left to right from the top."""
    return [[tuple(frame[first + (y * w + x) * 3:first + (y * w + x) * 3 + 3]) for x in range(w)]
            for y in range(h)]


def lit(frame, w, h):
    return {(x, y) for y, row in enumerate(grid(frame, w, h)) for x, c in enumerate(row) if any(c)}


@pytest.mark.parametrize("w, h", [(6, 4), (4, 6), (3, 3)])
def test_the_flat_mappings_fill_from_their_own_corner(fppd, w, h):
    """Percent at 25, 50 and 75% on a matrix lights that many pixels: row by
    row from the top (Horizontal) or the bottom (Horizontal Flipped), column
    by column from the left (Vertical) or the right (Vertical Flipped)."""
    order = {
        "Horizontal": [(x, y) for y in range(h) for x in range(w)],
        "Horizontal Flipped": [(x, y) for y in reversed(range(h)) for x in range(w)],
        "Vertical": [(x, y) for x in range(w) for y in range(h)],
        "Vertical Flipped": [(x, y) for x in reversed(range(w)) for y in range(h)],
    }
    channels = w * h * 3
    setup(fppd, [matrix("M", width=w, height=h)], channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        for mapping, cells in order.items():
            for pct in (25, 50, 75):
                percent(fppd, "M", mapping, pct)
                want = set(cells[:math.floor(w * h * pct / 100 + 0.5)])
                wait_output(fppd, rx, lambda f: lit(f, w, h) == want, f"{pct}% through {mapping}")


def wiring(corner, orientation, strings, strands, length):
    """The (x, y) of each node in the order it is wired: `strings` strings
    of `strands` strands `length` long, every other strand running back."""
    lines, cells = strings * strands, []
    for line in range(lines):
        for i in range(length):
            along = length - 1 - i if line % strands % 2 else i
            if orientation == "horizontal":
                x, y = along, line
            else:
                x, y = line, along
            w, h = (length, lines) if orientation == "horizontal" else (lines, length)
            cells.append((x if corner[1] == "L" else w - 1 - x, y if corner[0] == "T" else h - 1 - y))
    return cells, w, h


FOLDED = pytest.mark.xfail(
    reason="PixelOverlayModel.cpp: which strands run back is counted from the top left of the "
           "picture, not from the start corner", raises=AssertionError, strict=True)
CORNERS = ("TL", "TR", "BL", "BR")


@pytest.mark.parametrize("orientation, strands, corners", [
    ("horizontal", 1, CORNERS), ("vertical", 1, CORNERS),
    ("horizontal", 2, ("TL", "TR")), ("vertical", 2, ("TL", "BL")),
    *(pytest.param("horizontal", 2, (c,), marks=FOLDED) for c in ("BL", "BR")),
    *(pytest.param("vertical", 2, (c,), marks=FOLDED) for c in ("TR", "BR")),
], ids=lambda v: "_".join(v) if isinstance(v, tuple) else str(v))
def test_an_effect_is_upright_whatever_corner_the_wiring_starts_in(fppd, orientation, strands, corners):
    """Percent at 40% lights the same top rows of the display on models wired
    from each of the four corners, along rows or columns, with strings of one
    strand or folded into two. A folded string that starts at the bottom (or,
    along columns, at the right) is taken to begin at its strand's far end."""
    strings, length = 4 // strands, 7
    models, size = [], 4 * length * 3
    for i, corner in enumerate(corners):
        models.append({"Name": corner, "Type": "Channel", "StartChannel": i * size + 1,
                       "ChannelCount": size, "ChannelCountPerNode": 3, "StringCount": strings,
                       "StrandsPerString": strands, "Orientation": orientation,
                       "StartCorner": corner})
    setup(fppd, models, channels=size * 4)
    with DdpReceiver(size * 4) as rx:
        fppd.start()
        for i, corner in enumerate(corners):
            cells, w, h = wiring(corner, orientation, strings, strands, length)
            want = set([(x, y) for y in range(h) for x in range(w)][:math.floor(28 * 0.4 + 0.5)])
            percent(fppd, corner, "Horizontal", 40)

            def shown():
                f = rx.last() or b""
                return {cells[n] for n in range(28) if any(f[i * size + n * 3:i * size + n * 3 + 3])}
            end = time.monotonic() + 5
            while shown() != want and time.monotonic() < end:
                fppd.check_alive()
                time.sleep(0.05)
            assert shown() == want, f"wired from {corner}: {sorted(shown())} lit"


N = 12


def expansion_frames(fppd, name, **settings):
    """Frames of a 1D effect on an N x N matrix, once it is under way."""
    channels = N * N * 3
    setup(fppd, [matrix("M", width=N, height=N)], channels=channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        effect(fppd, "M", name, **settings)
        wait_output(fppd, rx, lambda f: len({c for row in grid(f, N, N) for c in row}) > 2,
                    "the effect to draw")
        keeps_sending(rx, 40)
        return [grid(f, N, N) for _, f in rx.snapshot()[-30:]]


def test_a_bar_effect_draws_whole_rows(fppd):
    """Flow, a 1D effect FPP spreads as a bar, on a matrix: every row is one
    colour, and the rows differ."""
    for g in expansion_frames(fppd, "WLED - Flow"):
        assert all(len(set(row)) == 1 for row in g), g
        assert len({row[0] for row in g}) > 1, g


def test_an_arc_effect_draws_rings(fppd):
    """Noisefire, spread as an arc, on a matrix: rings about the top left
    corner. The colours along the top row come back down the left side, and
    each pixel between has the colour of a ring as far from the corner."""
    seen = 0
    for g in expansion_frames(fppd, "WLED♪ - Noisefire"):
        for y in range(N):
            for x in range(N):
                assert g[y][x] == g[x][y], (x, y, g)
                d = math.hypot(x, y)
                if d <= N - 2:
                    rings = {g[0][r] for r in range(max(0, math.floor(d) - 1), math.ceil(d) + 2) if r < N}
                    assert g[y][x] in rings, (x, y, g)
        seen = max(seen, len(set(g[0])))
    assert seen > 2, "every ring was the same"


def test_a_corner_effect_draws_nested_corners(fppd):
    """Freqmatrix, spread from a corner, on a matrix: a pixel's colour
    depends only on the larger of its column and row."""
    seen = 0
    for g in expansion_frames(fppd, "WLED♪ - Freqmatrix"):
        for y in range(N):
            for x in range(N):
                assert g[y][x] == g[0][max(x, y)], (x, y, g)
        seen = max(seen, len(set(g[0])))
    assert seen > 2, "every corner was the same"


def test_an_effect_on_part_of_a_matrix_leaves_the_rest_to_the_other(fppd):
    """Percent on a matrix and, over its middle, on a submodel: each fills
    from its own first pixel, the submodel's black is black, and when its
    effect stops the matrix's shows there again."""
    w, h = 8, 6
    channels = w * h * 3
    setup(fppd, [matrix("Whole", width=w, height=h), submodel("Middle", "Whole", 2, 1, 4, 3)],
          channels=channels)
    whole = {(x, y) for y in range(h) for x in range(w)}
    middle = [(x, y) for y in range(1, 4) for x in range(2, 6)]
    with DdpReceiver(channels) as rx:
        fppd.start()
        percent(fppd, "Whole", "Horizontal", 100)
        wait_output(fppd, rx, lambda f: lit(f, w, h) == whole, "the matrix filled")
        percent(fppd, "Middle", "Horizontal", 50)
        want = whole - set(middle[6:])
        wait_output(fppd, rx, lambda f: lit(f, w, h) == want, "the middle half filled")
        keeps_sending(rx)
        assert lit(rx.last(), w, h) == want
        percent(fppd, "Middle", "Vertical", 50)
        want = whole - {(x, y) for x, y in middle if x > 3}
        wait_output(fppd, rx, lambda f: lit(f, w, h) == want, "the middle filled by columns")
        stop_effects(fppd, "Middle")
        wait_output(fppd, rx, lambda f: lit(f, w, h) == whole, "the matrix's effect to come back")


def test_two_effects_on_models_that_share_pixels(fppd):
    """Two 6x4 models whose channels overlap by two rows, each with Percent:
    the pixels only one model has show its own effect, and TransparentRGB on
    the second leaves the first showing through its black."""
    w = 6
    channels = w * 6 * 3
    setup(fppd, [matrix("First", width=w, height=4),
                 matrix("Second", start=w * 2 * 3 + 1, width=w, height=4)], channels=channels)
    row = lambda y: {(x, y) for x in range(w)}
    with DdpReceiver(channels) as rx:
        fppd.start()
        percent(fppd, "First", "Horizontal", 100)
        wait_output(fppd, rx, lambda f: lit(f, w, 6) == row(0) | row(1) | row(2) | row(3), "the first")
        # The second fills from its bottom row, so its rows in common are black.
        percent(fppd, "Second", "Horizontal Flipped", 50, state="TransparentRGB")
        want = row(0) | row(1) | row(2) | row(3) | row(4) | row(5)
        wait_output(fppd, rx, lambda f: lit(f, w, 6) == want, "both, the first showing through")
        keeps_sending(rx)
        assert {c for r in grid(rx.last(), w, 6) for c in r} == {tuple(LIT)}
        stop_effects(fppd, "First")
        wait_output(fppd, rx, lambda f: lit(f, w, 6) == row(4) | row(5), "the second alone")
