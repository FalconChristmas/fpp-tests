"""WLED - Scrolling Text on a matrix, pixel by pixel against the fonts.

Coverage, not a red check, except where a test is marked: no fix is behind
these."""

import os
import re
import time

import pytest

from ddp import DdpReceiver
from test_overlays import effect, matrix, setup, wait_output

FONTS = os.path.join(os.environ.get("FPP_TREE", ""), "src/overlays/wled/font")
# Font size slider: width and height of a character.
SIZES = {"0": (4, 6), "64": (5, 8), "128": (6, 8), "192": (7, 9), "255": (5, 12)}


def glyphs(w, h):
    """Each character's rows of a font, as sets of (x, y): the leftmost pixel
    is the top bit of a byte."""
    with open(os.path.join(FONTS, f"console_font_{w}x{h}.h")) as f:
        text = "\n".join(line for line in f if not line.lstrip().startswith("//"))
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    data = [int(b, 16) for b in re.findall(r"0x([0-9A-Fa-f]{2})\b", text)]
    assert len(data) >= 95 * h, f"{len(data)} bytes in the {w}x{h} font"
    return {chr(32 + c): {(x, y) for y in range(h) for x in range(w)
                          if data[c * h + y] >> (7 - x) & 1} for c in range(95)}


def strip(text, w=4, h=6):
    """The pixels of a line of text, its top left at 0, 0."""
    font = glyphs(w, h)
    return {(i * w + x, y) for i, c in enumerate(text) for x, y in font.get(c, ())}


def shifted(cells, dx, dy, width, height):
    return {(x + dx, y + dy) for x, y in cells if 0 <= x + dx < width and 0 <= y + dy < height}


def lit(frame, w):
    return {(i // 3 % w, i // 3 // w) for i in range(0, len(frame), 3) if any(frame[i:i + 3])}


class Panel:
    """A matrix running Scrolling Text, and its picture."""

    def __init__(self, fppd, rx, width, height):
        self.fppd, self.rx, self.width, self.height = fppd, rx, width, height

    def show(self, text, **settings):
        # Color 2 is the background. With Trail at 0 and Overlay off nothing
        # is left of the last picture.
        effect(self.fppd, "Panel", "WLED - Scrolling Text",
               **{"Text": text, "Trail": "0", "Font size": "0", "Rotate": "16", "color2": "#000000",
                  **settings})
        self.since = time.monotonic() + 0.3

    def wait(self, want, what):
        assert want, "nothing to look for"
        wait_output(self.fppd, self.rx, lambda f: lit(f, self.width) == want, what)

    def pictures(self, seconds):
        """The different pictures sent from now on, in order."""
        time.sleep(max(0, self.since - time.monotonic()) + seconds)
        self.fppd.check_alive()
        out = []
        for _, f in self.rx.snapshot(self.since):
            p = lit(f, self.width)
            if not out or p != out[-1]:
                out.append(p)
        return out


@pytest.fixture
def panel(fppd, request):
    width, height = getattr(request, "param", (32, 16))
    channels = width * height * 3
    setup(fppd, [matrix("Panel", width=width, height=height)], channels=channels)
    with DdpReceiver(channels) as rx:
        yield Panel(fppd, rx, width, height)


def test_text_that_fits_is_centred_in_every_font(fppd, panel):
    """Text no wider than the matrix stands still in the middle of it, in
    each of the five fonts of the Font size slider."""
    fppd.start()
    for slider, (w, h) in SIZES.items():
        panel.show("Hi!", **{"Font size": slider})
        want = shifted(strip("Hi!", w, h), 32 - (32 + 3 * w) // 2, (16 - h) // 2, 32, 16)
        panel.wait(want, f"Hi! in the {w}x{h} font")


def test_text_turned_by_the_rotate_slider(fppd, panel):
    """Rotate turns each letter: upside down at both ends, a quarter turn
    clockwise and one the other way in between, upright in the middle."""
    fppd.start()
    w, h = 4, 6
    font = glyphs(w, h)
    turns = {"0": lambda x, y: (w - 1 - x, h - 1 - y), "31": lambda x, y: (w - 1 - x, h - 1 - y),
             "8": lambda x, y: (h - 1 - y, x), "24": lambda x, y: (y, w - 1 - x),
             "16": lambda x, y: (x, y)}
    for slider, turn in turns.items():
        panel.show("F7", Rotate=slider)
        cw, ch = (h, w) if slider in ("8", "24") else (w, h)
        want = {(16 - cw + i * cw + turn(x, y)[0], (16 - ch) // 2 + turn(x, y)[1])
                for i, c in enumerate("F7") for x, y in font[c]}
        panel.wait(want, f"Rotate at {slider}")


def test_characters_the_font_does_not_have(fppd, panel):
    """Letters outside ASCII and control characters are left out and the rest
    closes up; the last of ASCII, DEL, leaves a gap."""
    fppd.start()
    for text, same in (("Aé€B", "AB"), ("A\tB\n", "AB"), ("A\x7fB", "A B"), ("🎄Joy🎄", "Joy")):
        panel.show(text)
        want = shifted(strip(same), 32 - (32 + 4 * len(same)) // 2, 5, 32, 16)
        panel.wait(want, f"{text!r} as {same!r}")


@pytest.mark.parametrize("panel", [(16, 8)], indirect=True)
@pytest.mark.parametrize("reverse", ["0", "1"], ids=["leftwards", "reverse"])
def test_long_text_scrolls_through_and_starts_again(fppd, panel, reverse):
    """Text wider than the matrix moves one pixel at a time, leftwards or,
    with Reverse, rightwards, every picture a window on the line of text,
    and comes round again after its end."""
    fppd.start()
    text = "WLED FPP"
    line = strip(text)
    around = 4 * len(text) + 16
    where = {}
    for off in range(around):
        where.setdefault(frozenset(shifted(line, 16 - off, 1, 16, 8)), set()).add(off)
    panel.show(text, Speed="255", Reverse=reverse)
    at, moved = None, 0
    # One round is 48 steps of 50 ms; a loaded host may be slower.
    end = time.monotonic() + 30
    while moved < around * 1.5:
        assert time.monotonic() < end, f"only {moved} steps"
        at, moved = None, 0
        for p in panel.pictures(1):
            assert frozenset(p) in where, f"not part of the text: {sorted(p)}"
            offs = where[frozenset(p)]
            if len(offs) != 1:
                continue  # blank between the end and the start
            off = next(iter(offs))
            if at is not None:
                step = (at - off if reverse == "1" else off - at) % around
                # Frames can be missed, a turn back cannot.
                assert step < around / 2, f"from {at} to {off}"
                moved += step
            at = off


@pytest.mark.parametrize("slider, down", [("255", True), ("0", False)], ids=["down", "up"])
def test_short_text_scrolls_up_or_down_at_the_ends_of_y_offset(fppd, panel, slider, down):
    """With Y Offset at an end, text that fits moves down (at the top) or up
    (at the bottom) through the matrix, whole rows at a time, and again."""
    fppd.start()
    line = strip("Hi!")
    left = 32 - (32 + 12) // 2
    where = {frozenset(shifted(line, left, y, 32, 16)): y for y in range(-5, 16)}
    panel.show("Hi!", Speed="255", **{"Y Offset": slider})
    ys = []
    for p in panel.pictures(3):  # once through takes a second
        if p:
            assert frozenset(p) in where, sorted(p)
            ys.append(where[frozenset(p)] if len(p) == len(line) else None)
    ys = [y for y in ys if y is not None]
    ways = [b - a for a, b in zip(ys, ys[1:])]
    forward = [d for d in ways if (d > 0) == down]
    assert len(forward) > 10 and len(ways) - len(forward) in range(1, 5), ys


NOW = "2026-12-05 09:07:30"  # a Saturday
ORDER = "FX.cpp mode_2Dscrollingtext: the shorter token is tested first and takes it"


@pytest.mark.parametrize("panel", [(120, 8)], indirect=True)
def test_date_and_time_text(fppd, panel):
    """Each date and time token the effect knows shows its part of the clock,
    with a 0 in the text padded; text left empty is the date and time."""
    fppd.start(fake_time=NOW)
    for token, want in {"#DATE": "5.12.2026", "#DATE0": "05.12.2026", "#DDMM": "5.12", "#MMDD": "12/5",
                        "#MMDD0": "12/05", "#HH": "9", "#HH0": "09", "#DD": "5", "#DAY": "Sat",
                        "#MO": "12", "#YY": "26", "#date": "5.12.2026"}.items():
        panel.show(token)
        panel.wait(shifted(strip(want), 120 - (120 + 4 * len(want)) // 2, 1, 120, 8), f"{token} as {want}")

    def clock(fmt):
        return {frozenset(shifted(strip(t), 120 - (120 + 4 * len(t)) // 2, 1, 120, 8))
                for t in (fmt % (m, s) for m in range(7, 12) for s in range(60))}
    for text, fmt in (("", "Dec 5, 2026 9:%02d:%02d"), ("#TIME", " 9:%02d:%02d"), ("#TIME0", "09:%02d:%02d")):
        panel.show(text)
        right = clock(fmt)
        wait_output(fppd, panel.rx, lambda f: frozenset(lit(f, 120)) in right, f"{text!r} as {fmt}")


@pytest.mark.parametrize("panel", [(120, 8)], indirect=True)
@pytest.mark.parametrize("token, want", [("#DDDD", "Saturday"), ("#MON", "Dec"), ("#MMMM", "December"),
                                         ("#YYYY", "2026")])
@pytest.mark.xfail(reason=ORDER, raises=AssertionError, strict=True)
def test_long_date_tokens(fppd, panel, token, want):
    """The day's and month's names and the four-digit year: #DDDD, #MON,
    #MMMM and #YYYY. They show what #DD, #MO, #MM and #YY do."""
    fppd.start(fake_time=NOW)
    panel.show(token)
    pics = panel.pictures(2)
    right = shifted(strip(want), 120 - (120 + 4 * len(want)) // 2, 1, 120, 8)
    assert pics and pics[-1] == right, f"{token} is not {want}"
