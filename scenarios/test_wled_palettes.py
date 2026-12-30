"""The colours of the WLED effects: FPP's palettes, the three colour slots,
the white channel and the brightness, on the wire.

The effect watched is WLED's own "Palette", which draws the chosen palette
once across the model. Unmoved ("Animate Shift" off, Shift 0) at Size 128 on a
row of 256 pixels, pixel x is palette position x, so every colour of a palette
can be compared.

The colours expected are WLED 0.15.0's (wled00/palettes.h) and FastLED's
(colorpalettes.cpp), written out below rather than read from the source under
test. WLED turns a gradient's stops into 16 colours and blends between those;
sixteen() and blend() do the same sums.
"""

import time

import pytest

from ddp import DdpReceiver
from test_overlays import effect, matrix, setup

N = 256

# Each stop is position, red, green, blue, in hex.
GRADIENTS = {
    "Sunset": "00780000 16b31600 33ff6800 55a71612 87640067 c6100082 ff0000a0",
    "Rivendell": "00010e05 6510240e a538441e f2969c63 ff969c63",
    "Breeze": "00010607 5901636f 9990d1ff ff004952",
    "Red & Blue": (
        "00040146 1f37011e 3fff0407 5f3b021d 7f0b0332 9f27083c bf701328 df4e0b27 ff1d083b"),
    "Yellowout": "00bc8701 ff2e0701",
    "Analogous": "000300ff 3f1700ff 7f4300ff bf8e002d ffff0000",
    "Splash": "007e0bff 7fc50116 afd29dac dd9d0370 ff9d0370",
    "Pastel": (
        "000a3e7b 24388267 5799e155 64c7d944 6bffcf36 73f79839 78ef6b3d 80f79839 b4ffcf36 "
        "dfffe330 fffff82a"),
    "Sunset 2": "006e310b 1d37220a 44161609 44ef7c08 61dc9c1b 7ccbc13d b2213538 ff000134",
    "Beach": (
        "00fffcd6 0cfffcd6 16fffcd6 1abebf73 1c898d34 1c70ffcd 3233f6d6 4711ebe2 5d02c1c7 "
        "78009cae 85016573 88013b47 880783aa d0015a97 ff003885"),
    "Vintage": "00040101 33100001 4c616803 65ff8313 7f430904 99100001 e5040101 ff040101",
    "Departure": (
        "00080300 2a170700 3f4b2606 54a96326 6ad5a977 74ffffff 8a87ff8a 9416ff18 aa00ff00 "
        "bf008800 d4003700 ff003700"),
    "Landscape": (
        "00000000 25021901 4c0f7305 7f4fd501 807ed32f 82bcd1f7 9990b6cd cc3b75fa ff0125c0"),
    "Beech": "00010500 13201701 26a13701 3fe59001 42278e4a ff010401",
    "Sherbet": "00ff2104 2bff4419 56ff0719 7fff5267 aafffff2 d12aff16 ff57ff41",
    "Hult": "00f7b0f7 30ff88ff 59dc1de2 a00752b2 d8017c6d ff017c6d",
    "Hult 64": "00017c6d 42015d4f 68344101 82737f01 96344101 c9015648 ef00372d ff00372d",
    "Drywet": "002f1e02 2ad59318 5467db34 7f03dbcf aa0130d6 d401016f ff010721",
    "Jul": "00c20101 5e011d12 8439831c ff710101",
    "Grintage": "00020101 35120100 68451d01 99a7870a ff2e3804",
    "Rewhi": "00715b93 489d584e 59d05521 6bff1d0b 8d891f27 ff3b2159",
    "Tertiary": "000001ff 3f03442d 7f17ff00 bf644401 ffff0104",
    "Fire": (
        "00000000 2e120000 60710000 6c8e0301 77af1101 92d52c02 aeff5204 bcff7304 caff9c04 "
        "daffcb04 eaffff04 f4ffff47 ffffffff"),
    "Icefire": "00000000 3b00092d 770026ff 950364ff b417c7ff d964ebff ffffffff",
    "Cyane": (
        "000a5505 191d6d12 3c3b8a2a 5d536334 6a6e4240 6d7b3141 718b2342 74c07562 7cffff89 "
        "a864b49b ff1679ae"),
    "Light Pink": (
        "00130227 191a042d 33210634 4c443e7d 6676bbf0 6da3d7f7 72d9f4ff 7a9f95dd 95714ebc "
        "b780399b ff92287b"),
    "Autumn": (
        "001a0101 33430401 54760e01 68899834 70714101 7a85953b 7c899834 87714101 8e8b9a2e "
        "a3710d01 cc370301 f9110101 ff110101"),
    "Magenta": "00000000 2a00002d 540000ff 7f2a00ff aaff00ff d4ff37ff ffffffff",
    "Magred": "00000000 3f2a002d 7fff00ff bfff002d ffff0000",
    "Yelmag": "00000000 2a2a0000 54ff0000 7fff002d aaff00ff d4ff372d ffffff00",
    "Yelblu": "000000ff 3f0037ff 7f00ffff bf2aff2d ffffff00",
    "Orange & Teal": "0000965c 3700965c c8ff4800 ffff4800",
    "Tiamat": (
        "0001020e 21020523 640d875c 782bffc1 8cf707f9 a0c111d0 b427ff9a c804d5ec dc27fc87 "
        "f0c1d5fd fffff9ff"),
    "April Night": (
        "0001052d 0a01052d 1905a9af 2801052d 3d01052d 4c2daf1f 5b01052d 7001052d 7ff99605 "
        "8f01052d a201052d b2ff5c00 c101052d d601052d e5df2d48 f401052d ff01052d"),
    "Orangery": "00ff5f17 1eff5200 3cdf0d08 5a902c02 78ff6e11 96ff4500 b49e0d0b d2f15211 ffd52504",
    "C9": "00b80400 3cb80400 41902c02 7d902c02 82046002 be046002 c3070758 ff070758",
    "Sakura": "00c4130a 41ff452d 82df2d48 c3ff5267 ffdf0d11",
    "Aurora": "0001052d 4000c817 8000ff00 aa00f32d c8008707 ff01052d",
    "Atlantica": "00001c70 322060ff 6400f32d 960c5f52 c819be5f ff28aa50",
    "C9 2": (
        "00067e02 2d067e02 2d041e72 5a041e72 5aff0500 87ff0500 87c43902 b4c43902 b4895502 "
        "ff895502"),
    "C9 New": "00ff0500 3cff0500 3cc43902 78c43902 78067e02 b4067e02 b4041e72 ff041e72",
    "Temperature": (
        "00011b69 0e01287f 1c0146a8 2a015cc5 380177dd 46038297 54179c95 6343b670 7179c934 "
        "7f8ecb0b 8de0df01 9bfcbb02 aaf79301 b8ed5701 c6e52b01 e2ab0202 f0500303 ff500303"),
    "Aurora 2": "0011b10d 4079f205 8019ad79 c0fa4d7f ffab65dd",
    "Retro Clown": "00e36503 75c21213 ff5c08c0",
    "Candy": "00e5e301 0fe36503 8e280150 c611014f ff00002d",
    "Toxy Reaf": "0001dd35 ff4903b2",
    "Fairy Reaf": "00b80180 a001c1b6 db99e3be ffffffff",
    "Semi Blue": (
        "00000000 0c010103 35080116 50040659 770219d8 91070a63 ba0f021f e9020105 ff000000"),
    "Pink Candy": "00ffffff 2d070cff 70e3017f 70e3017f 8cffffff 9be3017f c42d0163 ffffffff",
    "Red Reaf": "00030d2b 684e8df0 bcff0000 ff1c0101",
    "Aqua Flash": "00000000 4239e3e9 60ffff08 7cffffff 99ffff08 bc39e3e9 ff000000",
    "Yelblu Hot": "00040209 3a10002f 7a180010 9e900901 b7b32d01 dbdc7202 ffeaed01",
    "Lite Light": "00000000 09010101 28050506 42050506 650a010c ff000000",
    "Red Flash": "00000000 63e30101 82f9c75f 9be30101 ff000000",
    "Blink Red": "00010101 2b04010b 4c0a0103 6da1041d 7fff567b a57d10a0 cc230ddf ff120212",
    "Red Shift": "001f011b 2d220110 63890509 84d5800a afc71601 c9c70906 ff010001",
    "Red Tide": (
        "00f70500 1cff4301 2bea580b 3aeab033 54e51c01 72710c01 8cffe12c a8710c01 c4f4d158 "
        "d8ff1c01 ff350101"),
    "Candy2": (
        "00272122 1904060f 30311d16 49e0ad01 59b12305 8204060f a3ff7206 bae0ad01 d3272122 "
        "ff010101"),
    "Traffic Light": "00000000 5500ff00 aaffff00 ffff0000",
}

# FastLED's palettes: 16 colours each.
SIXTEEN = {
    "Party": "5500ab 84007c b5004b e5001b e81700 b84700 ab7700 abab00 "
             "ab5500 dd2200 f2000e c2003e 8f0071 5f00a1 2f00d0 0007f9",
    "Cloud": "0000ff 00008b 00008b 00008b 00008b 00008b 00008b 00008b "
             "0000ff 00008b 87ceeb 87ceeb add8e6 ffffff add8e6 87ceeb",
    "Lava": "000000 800000 000000 800000 8b0000 8b0000 800000 8b0000 "
            "8b0000 8b0000 ff0000 ffa500 ffffff ffa500 ff0000 8b0000",
    "Ocean": "191970 00008b 191970 000080 00008b 0000cd 2e8b57 008080 "
             "5f9ea0 0000ff 008b8b 6495ed 7fffd4 2e8b57 00ffff 87cefa",
    "Forest": "006400 006400 556b2f 006400 008000 228b22 6b8e23 008000 "
              "2e8b57 66cdaa 32cd32 9acd32 90ee90 7cfc00 66cdaa 228b22",
    "Rainbow": "ff0000 d52a00 ab5500 ab7f00 abab00 56d500 00ff00 00d52a "
               "00ab55 0056aa 0000ff 2a00d5 5500ab 7f0081 ab0055 d5002b",
    "Rainbow Bands": "ff0000 000000 ab5500 000000 abab00 000000 00ff00 000000 "
                     "00ab55 000000 0000ff 000000 5500ab 000000 ab0055 000000",
}

COLOURS = ((0x80, 0x40, 0x20), (0x10, 0x90, 0xF0), (0x30, 0xD0, 0x05))


def fill(entries, start, c1, end, c2):
    """FastLED's fill_gradient_RGB: entries start..end from c1 to c2, in
    fixed point with 7 bits of fraction, each step rounded to an even number
    of 1/256ths towards zero."""
    span = max(1, end - start)
    steps = [int((b - a) * 128 / span) * 2 for a, b in zip(c1, c2)]
    for i in range(start, end + 1):
        entries[i] = tuple(((a << 8) + (i - start) * s) >> 8 & 0xFF for a, s in zip(c1, steps))


def sixteen(stops):
    """The 16 colours FastLED makes of a gradient (loadDynamicGradientPalette).
    With fewer than 16 stops, each stretch gets an entry of its own."""
    stops = [tuple(bytes.fromhex(s)) for s in stops.split()]
    entries, last = [(0, 0, 0)] * 16, -1
    for (p1, *c1), (p2, *c2) in zip(stops, stops[1:]):
        start, end = p1 // 16, p2 // 16
        if len(stops) < 16:
            if start <= last < 15:
                start = last + 1
                end = max(end, start)
            last = end
        fill(entries, start, c1, end, c2)
    return entries


def blend(entries, brightness=128):
    """The 256 colours across a palette of 16 entries, the last blending
    back into the first, at `brightness` (128 is unchanged)."""
    out = []
    for i in range(256):
        a, b, f = entries[i >> 4], entries[((i >> 4) + 1) & 15], (i & 15) << 4
        out.append(tuple(min(255, ((x * (256 - f) + y * f) >> 8) * brightness // 128)
                         for x, y in zip(a, b)))
    return out


def wheel():
    """"Default" for the Palette effect: WLED's colour wheel."""
    out = []
    for i in range(256):
        p = 255 - i
        if p < 85:
            out.append((255 - p * 3, 0, p * 3))
        elif p < 170:
            out.append((0, (p - 85) * 3, 255 - (p - 85) * 3))
        else:
            out.append(((p - 170) * 3, 255 - (p - 170) * 3, 0))
    return out


def spread(*colours):
    """The 16 entries of a palette built from four colours (CRGBPalette16):
    three equal stretches."""
    entries = [None] * 16
    for i, (a, b) in enumerate(zip(colours, colours[1:])):
        fill(entries, i * 5, a, i * 5 + 5, b)
    return entries


def from_colours(c1, c2, c3):
    """The four palettes made of the chosen colours."""
    only = [c1] * 5 + [c2] * 5 + [c3] * 5 + [c1] if any(c3) else [c1] * 8 + [c2] * 8
    gradient = [None] * 16
    fill(gradient, 0, c3, 8, c2)
    fill(gradient, 8, c2, 15, c1)
    return {"* Color 1": [c1] * 16, "* Colors 1&2": spread(c1, c1, c2, c2),
            "* Color Gradient": gradient, "* Colors Only": only}


def hexed(c):
    return "#%02X%02X%02X" % tuple(c)


def sweep(fppd, palette, colours=COLOURS, brightness=128, **more):
    """Draw `palette` once across the model, standing still."""
    args = {"brightness": str(brightness), "Shift": "0", "Size": "128", "Rotation": "0",
            "Animate Shift": "0", "Animate Rotation": "0", "palette": palette,
            "color1": hexed(colours[0]), "color2": hexed(colours[1]), "color3": hexed(colours[2])}
    effect(fppd, "M", "WLED - Palette", **{**args, **more})


def pixels(frame, cpn=3):
    return [tuple(frame[i:i + cpn]) for i in range(0, N * cpn, cpn)]


def wrong_pixels(frame, expected, cpn=3):
    """The pixels that show neither their colour nor (the position is worked
    out in floating point, then cut to a whole number) the one before it."""
    if frame is None:
        return ["no frame"]
    got = pixels(frame, cpn)
    return [f"pixel {x} is {got[x]}, not {expected[x]}" for x in range(N)
            if got[x] not in (expected[x], expected[max(0, x - 1)])]


def shows(fppd, rx, expected, cpn=3, timeout=5):
    """What is wrong with the model's colours once they have had time to
    become `expected`; empty when they are right."""
    try:
        fppd.wait_for(lambda: not wrong_pixels(rx.last(), expected, cpn), timeout=timeout,
                      interval=0.03, what="the palette")
        return []
    except TimeoutError:
        return wrong_pixels(rx.last(), expected, cpn)


def offered(fppd):
    """The palettes the effect dialog offers."""
    args = fppd.get("/overlays/effects/WLED%20-%20Palette")["args"]
    return next(a for a in args if a["name"] == "palette")["contents"]


def start(fppd, cpn=3):
    setup(fppd, [matrix("M", width=N, height=1, cpn=cpn)], channels=N * cpn)
    fppd.start()


def test_every_palette_shows_its_own_colours(fppd):
    """Each palette the effect dialog offers, drawn across a row of pixels,
    has the colours WLED gives it: the names and the colours are kept in two
    lists, in the same order, and one entry too many in either shifts every
    palette after it. No two are the same.

    Coverage, not a red check: swapping two palettes in the table, or leaving
    one out, fails it."""
    expected = {"Default": wheel()}
    expected.update((n, blend(e)) for n, e in from_colours(*COLOURS).items())
    expected.update((n, blend([tuple(bytes.fromhex(c)) for c in v.split()]))
                    for n, v in SIXTEEN.items())
    expected.update((n, blend(sixteen(v))) for n, v in GRADIENTS.items())
    assert len({tuple(v) for v in expected.values()}) == len(expected), "the test's own list"
    with DdpReceiver(N * 3) as rx:
        start(fppd)
        names = offered(fppd)
        assert sorted(names) == sorted([*expected, "* Random Cycle"])
        wrong = {}
        for name in names:
            if name in expected:
                sweep(fppd, name)
                bad = shows(fppd, rx, expected[name])
                if bad:
                    wrong[name] = f"{len(bad)} pixels, " + "; ".join(bad[:3])
        assert not wrong, "\n".join(f"{n}: {w}" for n, w in wrong.items())


@pytest.mark.parametrize("third", [(0x30, 0xD0, 0x05), (0, 0, 0)], ids=["three", "two"])
def test_palettes_made_of_the_chosen_colours_follow_them(fppd, third):
    """The four palettes built from the colour boxes use the colour in each
    box, exactly as chosen (no gamma is applied), and change when a box does.
    With the third box black, "* Colors Only" is two halves, not a third of
    it dark.

    Coverage, not a red check: taking the second colour from the first slot
    fails it."""
    with DdpReceiver(N * 3) as rx:
        start(fppd)
        first = (COLOURS[0], COLOURS[1], third)
        wrong = {}
        for colours in (first, (first[1], first[0], third), ((255, 255, 255), (1, 2, 3), third)):
            for name, entries in from_colours(*colours).items():
                sweep(fppd, name, colours)
                bad = shows(fppd, rx, blend(entries))
                if bad:
                    wrong[f"{name} of {colours}"] = "; ".join(bad[:3])
        assert not wrong, "\n".join(f"{n}: {w}" for n, w in wrong.items())


def test_random_cycle_goes_on_changing_smoothly(fppd):
    """"* Random Cycle" is a new palette every second or two, faded into: over
    ten seconds the row is never still for two, never dark, ends far from
    where it began, and no pixel jumps.

    What the colours are is luck. What a step is, is not: WLED moves each
    colour by at most 2 of 255 a frame, and a slow machine can miss a few.

    Coverage, not a red check: never making a new palette, or switching to it
    at once, fails it."""
    with DdpReceiver(N * 3) as rx:
        start(fppd)
        sweep(fppd, "* Random Cycle")
        fppd.wait_for(lambda: rx.last() and any(rx.last()), timeout=10, interval=0.05,
                      what="the palette on the wire")
        since = time.monotonic()
        time.sleep(10)
        frames = rx.snapshot(since)
        assert len(frames) > 50, f"only {len(frames)} frames in 10 s"
        moved, farthest = since, 0
        for (_, a), (t, b) in zip(frames, frames[1:]):
            assert max(b) > 40, "the row went dark"
            if a != b:
                assert t - moved < 2, f"the colours stood still for {t - moved:.1f} s"
                moved = t
                step = max(abs(x - y) for x, y in zip(a, b))
                assert step <= 40, f"a colour jumped by {step} in one frame"
            farthest = max(farthest, max(abs(x - y) for x, y in zip(frames[0][1], b)))
        assert frames[-1][0] - moved < 2, "the colours stopped changing"
        assert farthest > 40, f"in 10 s no colour moved further than {farthest}"


@pytest.mark.parametrize("cpn", [3, 4], ids=["rgb", "rgbw"])
def test_brightness_scales_every_colour_of_a_palette(fppd, cpn):
    """Brightness 128 leaves a palette's colours alone, 64 halves them, 255
    nearly doubles them and stops at full, 0 is dark; on an RGBW model the
    white pixels follow, each the least of its red, green and blue.

    Coverage, not a red check: leaving the white out of the scaling, or
    letting it wrap past 255, fails it."""
    def nodes(brightness):
        entries = [tuple(bytes.fromhex(c)) for c in SIXTEEN["Cloud"].split()]
        full = blend(entries)
        scaled = [c + (min(c),) * (cpn - 3) for c in full]
        return [tuple(min(255, v * brightness // 128) for v in c) for c in scaled]

    with DdpReceiver(N * cpn) as rx:
        start(fppd, cpn)
        wrong = {}
        for brightness in (128, 64, 255, 1, 0, 200):
            sweep(fppd, "Cloud", brightness=brightness)
            bad = shows(fppd, rx, nodes(brightness), cpn)
            if bad:
                wrong[brightness] = "; ".join(bad[:3])
        assert not wrong, "\n".join(f"brightness {n}: {w}" for n, w in wrong.items())


def test_a_palette_that_does_not_exist_is_the_default_one(fppd):
    """An effect started with a palette name FPP doesn't have (a playlist from
    another version, a typing error in a script) draws the default palette;
    the next one, spelled right, is itself.

    Coverage, not a red check: taking the last palette for an unknown name
    fails it."""
    with DdpReceiver(N * 3) as rx:
        start(fppd)
        lava = blend([tuple(bytes.fromhex(c)) for c in SIXTEEN["Lava"].split()])
        for name in ("No Such Palette", "", "lava", "8", "Lava "):
            sweep(fppd, "Lava")
            bad = shows(fppd, rx, lava)
            assert not bad, bad[:3]
            sweep(fppd, name)
            bad = shows(fppd, rx, wheel())
            assert not bad, f"palette {name!r}: {bad[:3]}"
