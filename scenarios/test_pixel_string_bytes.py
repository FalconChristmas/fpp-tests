"""The bytes a pixel string port is sent for each setting on the Pixel
Strings page: brightness and gamma, colour order, null pixels, grouping,
zigzag, direction and smart receivers, for 8 and 16 bit pixels.

The ports are tools/pixelstringdump.cpp's, the PixelString every string
driver takes its frame from, so a wrong byte here is wrong on a cape. One
fppd runs many ports at once. The levels are worked out here with Python's
Decimal, and the pixel orders are written out by hand.

Coverage, not red checks: no fix is behind these tests, except where a
docstring says so.
"""

import os
import re
import time
from decimal import Decimal, getcontext

import pytest

import throw_plugin

getcontext().prec = 40
FPPD_MAX_CHANNELS = 8192 * 1024


def vs(start=0, pixels=4, **over):
    return {"description": "s", "startChannel": start, "pixelCount": pixels, "groupCount": 0, "reverse": 0,
            "colorOrder": "RGB", "nullNodes": 0, "endNulls": 0, "zigZag": 0, "brightness": 100, "gamma": "1.0",
            **over}


def port(*strings, protocol="ws2811", **over):
    return {"protocol": protocol, "virtualStrings": list(strings), **over}


def path(fppd, n, kind):
    return os.path.join(fppd.media, "tmp", f"port{n}.{kind}")


def output(fppd, ports, first=0):
    outs = [{**p, "portNumber": n, "dumpFile": path(fppd, n, "bin"), "infoFile": path(fppd, n, "info")}
            for n, p in enumerate(ports, first)]
    return {"type": "PixelStringDump", "enabled": 1, "startChannel": 1, "channelCount": 1024,
            "outputCount": len(outs), "outputs": outs}


def start(fppd, *outputs, **settings):
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    fppd.write(fppd.strings_config, {"channelOutputs": list(outputs)})
    fppd.settings(DisableFakeNetworkBridges="1", **settings)
    fppd.start()


def light(fppd, values):
    """Channel 1 on is given `values`."""
    for ch, v in enumerate(values, 1):
        fppd.request("PUT", f"/overlays/range/{ch}-{ch}", {"Value": v})


def sent(fppd, n):
    try:
        with open(path(fppd, n, "bin"), "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def info(fppd, n, kind):
    with open(path(fppd, n, "info")) as f:
        return [tuple(line.split()[1:]) for line in f if line.startswith(kind + " ")]


def check(fppd, wrong, timeout=15):
    """Wait until wrong() has nothing to say."""
    try:
        fppd.wait_for(lambda: not wrong(), timeout=timeout, what="the bytes on the wire")
    except TimeoutError:
        raise AssertionError("\n".join(wrong()[:8])) from None


def check_bytes(fppd, expected):
    """`expected` is [(name, bytes), ...], one for each port."""
    def wrong():
        out = []
        for n, (name, want) in enumerate(expected):
            got = sent(fppd, n)
            if got != want:
                out.append(f"{name}: sent {got.hex(' ') if got is not None else None}\n  not {want.hex(' ')}")
        return out
    check(fppd, wrong)


# --- brightness and gamma ------------------------------------------------

def levels(brightness, gamma, full, inverted=False):
    """What the inputs 0 to 255 may come out as: the nearest whole level of
    brightness% of `full` along the gamma curve. fppd works in floats, so
    where the exact level is within a hair of half way, either neighbour."""
    out = []
    for x in range(256):
        exact = Decimal(full) * brightness / 100 * (Decimal(x) / 255) ** Decimal(gamma) if x else Decimal(0)
        hair = Decimal("0.02") if full > 255 else Decimal("0.0002")
        near = {int(exact + Decimal("0.5") + d) for d in (-hair, hair)} if x else {0}
        out.append({full - n for n in near} if inverted else near)
    return out


def ramp(protocol="ws2811", brightness=100, gamma="1.0", **over):
    """A port that is sent the inputs 0 to 255, one single channel pixel
    each, once light(range(256)) is done."""
    return port(vs(pixels=256, colorOrder="W", brightness=brightness, gamma=gamma), protocol=protocol, **over)


def check_ramps(fppd, ports):
    curves = []
    for p in ports:
        s = p["virtualStrings"][0]
        size = 2 if p["protocol"].startswith("ucs") else 1
        inverted = p.get("cape", {}).get("inverted", False)
        curves.append((f"{p['protocol']} at {s['brightness']}%, gamma {s['gamma']}{', inverted' if inverted else ''}",
                       size, levels(s["brightness"], s["gamma"], 256 ** size - 1, inverted)))

    def wrong():
        out = []
        for n, (name, size, curve) in enumerate(curves):
            d = sent(fppd, n) or b""
            got = [int.from_bytes(d[i:i + size], "big") for i in range(0, len(d), size)]
            if len(got) != 256:
                out.append(f"{name}: {len(got)} levels, not 256")
            else:
                bad = [f"{x} -> {g}, not {sorted(w)}" for x, (g, w) in enumerate(zip(got, curve)) if g not in w]
                if bad:
                    out.append(f"{name}: {len(bad)} levels wrong: {'; '.join(bad[:4])}")
        return out
    check(fppd, wrong)


def test_every_input_level_lands_on_the_brightness_and_gamma_curve(fppd):
    """All 256 inputs, at the page's dimmest, two middle and full brightness
    and gammas from its least to its most, on 8 bit pixels and on each 16 bit
    protocol, and on a line the cape inverts: every one is the nearest level
    on the curve, over the full 16 bits for a 16 bit part."""
    curves = [(b, g) for b in (5, 35, 50, 100) for g in ("0.1", "1.0", "2.2", "5.0")]
    ports = [ramp(p, b, g) for p in ("ws2811", "ucs8903") for b, g in curves]
    ports += [ramp(p, 80, "2.8") for p in ("ucs8904", "ucs7604")]
    ports += [ramp(p, b, g, cape={"inverted": True}) for p in ("ws2811", "ucs8903")
              for b, g in ((35, "2.2"), (100, "1.0"))]
    start(fppd, output(fppd, ports))
    light(fppd, range(256))
    check_ramps(fppd, ports)


def test_a_changed_brightness_gamma_or_protocol_is_on_the_wire_after_a_save(fppd):
    """Three saves while fppd runs: a 16 bit port's brightness and gamma are
    changed and then put back, while an 8 bit port becomes a 16 bit one and
    then an inverted one. After each, every port is on its new curve, and a
    port whose settings were not touched stays on its own."""
    fixed = ramp("ucs8903", 50, "2.2")
    saves = [
        [ramp("ucs8903", 50, "2.2"), ramp("ws2811", 50, "2.2"), fixed],
        [ramp("ucs8903", 85, "1.6"), ramp("ucs8903", 50, "2.2"), fixed],
        [ramp("ucs8903", 50, "2.2"), ramp("ucs8903", 50, "2.2", cape={"inverted": True}), fixed],
    ]
    start(fppd, output(fppd, saves[0]))
    light(fppd, range(256))
    check_ramps(fppd, saves[0])
    for ports in saves[1:]:
        time.sleep(1.1)  # a save in a later second, as a person makes it
        fppd.write(fppd.strings_config, {"channelOutputs": [output(fppd, ports)]})
        check_ramps(fppd, ports)


@pytest.mark.parametrize("gamma", [
    "1.0",
    pytest.param("", marks=pytest.mark.xfail(strict=True, raises=AssertionError,
                                             reason="a blank gamma is taken as 0.01, not the default")),
])
def test_a_blank_gamma_is_the_default(fppd, gamma):
    """The page saves an emptied Gamma box as "". Nobody chose a curve, so it
    should be the default of 1.0, as "nan" is; it is taken as 0 and raised to
    the least there is, 0.01, which sends every channel that is not off at
    94% or more: a dim scene lights the whole string nearly full."""
    p = ramp(gamma="1.0")
    want = levels(100, "1.0", 255)
    p["virtualStrings"][0]["gamma"] = gamma
    start(fppd, output(fppd, [p]))
    light(fppd, range(256))
    try:
        fppd.wait_for(lambda: len(d := sent(fppd, 0) or b"") == 256 and d[-1] == 255 and all(d[1:]),
                      what="the inputs to reach the port")
    except TimeoutError as e:
        raise RuntimeError(str(e)) from None
    got = sent(fppd, 0)
    assert all(g in w for g, w in zip(got, want)), f"inputs 1 to 8 are sent as {list(got[1:9])}"


def test_hand_edited_settings_past_their_limits_are_held_at_them(fppd):
    """A brightness over 100 or under 0 is full brightness, and a gamma under
    0.01 or over 50 is that. A string saved without end nulls, as before there
    were any, has none."""
    ports, held = [], []
    for protocol in ("ws2811", "ucs8903"):
        for (b, g), (b2, g2) in [((150, "1.0"), (100, "1.0")), ((-5, "1.0"), (100, "1.0")),
                                 ((60, "0.001"), (60, "0.01")), ((60, "99"), (60, "50"))]:
            ports.append(ramp(protocol, b, g))
            held.append(ramp(protocol, b2, g2))
    del ports[0]["virtualStrings"][0]["endNulls"]
    start(fppd, output(fppd, ports))
    light(fppd, range(256))
    check_ramps(fppd, held)


def test_strings_with_the_same_settings_share_a_table_across_saves(fppd):
    """Sixteen 16 bit strings with one brightness and gamma use one table,
    and one more for each setting that differs or is inverted. Saving the
    same config again uses the very same tables: they are kept for as long
    as fppd runs, so each save would otherwise use up memory for good."""
    same = [vs(start=n, pixels=1, brightness=40, gamma="2.2") for n in range(8)]
    other = [vs(brightness=45, gamma="2.2"), vs(brightness=40, gamma="2.21")]
    ports = [port(*same, protocol="ucs8903"), port(*same, protocol="ucs8903"), port(*other, protocol="ucs8903"),
             port(same[0], protocol="ucs8903", cape={"inverted": True})]
    start(fppd, output(fppd, ports))

    def tables():
        try:
            return [info(fppd, n, "tables") for n in range(len(ports))]
        except FileNotFoundError:
            return None
    before = fppd.wait_for(tables, what="the ports to be set up")
    for width in (0, 1):
        used = [[t[width] for t in p] for p in before]
        assert len(used[0]) == len(used[1]) == 8 and len(set(used[0] + used[1])) == 1, used
        assert len({used[0][0], *used[2], *used[3]}) == 4, used
    for n in range(len(ports)):
        os.remove(path(fppd, n, "info"))
    time.sleep(1.1)
    fppd.write(fppd.strings_config, {"channelOutputs": [output(fppd, ports)]})
    after = fppd.wait_for(tables, timeout=15, what="the ports to be set up again")
    assert after == before


# --- colour order --------------------------------------------------------

RGB = ["RGB", "RBG", "GBR", "GRB", "BGR", "BRG"]
ORDERS = RGB + [o + "W" for o in RGB] + ["W" + o for o in RGB] + ["W"]


def test_every_colour_order_is_sent_in_that_order(fppd):
    """Each of the 19 orders on the page, on 8 and on 16 bit pixels: the
    sequence always has red, green, blue (and white) in that order, and the
    port is sent them in the order's. fppd's log gives the string the name
    that was picked."""
    def wire(order, size):
        channels = "W" if order == "W" else "RGBW"[:len(order)]
        out = b""
        for pixel in range(3):
            for colour in order:
                value = pixel * len(order) + channels.index(colour) + 1
                out += bytes([value] * size)  # full brightness: 16 bits is the byte twice
        return out
    ports, expected = [], []
    for size, protocol in ((1, "ws2811"), (2, "ucs8904")):
        for o in ORDERS:
            ports.append(port(vs(pixels=3, colorOrder=o, description=f"order {o}"), protocol=protocol))
            expected.append((f"{o} on {protocol}", wire(o, size)))
    start(fppd, output(fppd, ports), LogLevel_ChannelOut="debug")
    light(fppd, range(1, 13))
    check_bytes(fppd, expected)
    named = re.findall(r"description   : order (\w+)\n(?:.*\n){4}.*color order   : (\w+)", fppd.log())
    assert {a for a, _ in named} == set(ORDERS), named
    assert all(a == b for a, b in named), named


# --- where each pixel goes -----------------------------------------------

N = None  # a null pixel
LAYOUTS = [
    ("nulls at both ends", dict(pixels=4, nullNodes=2, endNulls=1), [N, N, 0, 1, 2, 3, N]),
    ("reversed", dict(pixels=5, reverse=1), [4, 3, 2, 1, 0]),
    ("reversed between nulls", dict(pixels=3, reverse=1, nullNodes=1, endNulls=2), [N, 2, 1, 0, N, N]),
    ("zigzag", dict(pixels=12, zigZag=4), [0, 1, 2, 3, 7, 6, 5, 4, 8, 9, 10, 11]),
    ("zigzag of an odd number", dict(pixels=6, zigZag=3), [0, 1, 2, 5, 4, 3]),
    ("zigzag with a short last run", dict(pixels=10, zigZag=4), [0, 1, 2, 3, 7, 6, 5, 4, 8, 9]),
    ("zigzag after nulls", dict(pixels=4, zigZag=2, nullNodes=1), [N, 0, 1, 3, 2]),
    ("zigzag, reversed", dict(pixels=6, zigZag=3, reverse=1), [3, 4, 5, 2, 1, 0]),
    ("zigzag of the whole string", dict(pixels=4, zigZag=4), [0, 1, 2, 3]),
    ("zigzag of one", dict(pixels=4, zigZag=1), [0, 1, 2, 3]),
    ("groups", dict(pixels=6, groupCount=3), [0, 0, 0, 1, 1, 1]),
    ("groups that don't come out even", dict(pixels=7, groupCount=3), [0, 0, 0, 1, 1, 1, 2]),
    ("groups of one", dict(pixels=3, groupCount=1), [0, 1, 2]),
    ("one group", dict(pixels=3, groupCount=3), [0, 0, 0]),
    ("groups, reversed", dict(pixels=5, groupCount=2, reverse=1), [2, 1, 1, 0, 0]),
    ("groups, zigzag", dict(pixels=8, groupCount=2, zigZag=4), [0, 0, 1, 1, 3, 3, 2, 2]),
]


def pixel(node, width, start=0):
    """The bytes of the string's `node`th pixel in the sequence, where
    channel n (from 1) holds n."""
    return bytes(width) if node is N else bytes(start + node * width + i + 1 for i in range(width))


@pytest.mark.parametrize("order", ["RGB", "RGBW", "W"])
def test_nulls_groups_zigzag_and_direction_put_each_pixel_in_its_place(fppd, order):
    """Null pixels, grouping, zigzag and Reverse, alone and together, on
    three, four and single channel pixels: every pixel of the sequence goes
    to the pixel of the string it should, whole, and the nulls stay dark."""
    start(fppd, output(fppd, [port(vs(colorOrder=order, **settings)) for _, settings, _ in LAYOUTS]))
    light(fppd, range(1, 61))
    check_bytes(fppd, [(name, b"".join(pixel(n, len(order)) for n in nodes)) for name, _, nodes in LAYOUTS])


def test_the_strings_sharing_a_port_each_keep_their_own_settings(fppd):
    """Five virtual strings on one port, each with another colour order,
    layout, brightness and start channel, on 8 and on 16 bit pixels: they are
    sent one after the other in the order listed, each by its own settings
    alone. Zigzag folds are counted from the string's first pixel, not the
    port's."""
    strings = [vs(start=30, pixels=2, colorOrder="GRB", endNulls=1),
               vs(start=0, pixels=4, zigZag=2, brightness=20, nullNodes=1),
               vs(start=0, pixels=0),
               vs(start=12, pixels=3, colorOrder="WRGB", reverse=1),
               vs(start=40, pixels=4, colorOrder="W", groupCount=2)]
    full = [32, 31, 33, 35, 34, 36, 0, 0, 0]
    dim = [0, 0, 0, 1, 2, 3, 4, 5, 6, 10, 11, 12, 7, 8, 9]
    rest = [24, 21, 22, 23, 20, 17, 18, 19, 16, 13, 14, 15, 41, 41, 42, 42]
    # a fifth, to the nearest whole level; at 16 bits full brightness is 257 * n
    narrow = bytes(full) + bytes((2 * v + 5) // 10 for v in dim) + bytes(rest)
    wide = (b"".join(bytes([v, v]) for v in full) + b"".join(((514 * v + 5) // 10).to_bytes(2, "big") for v in dim)
            + b"".join(bytes([v, v]) for v in rest))
    start(fppd, output(fppd, [port(*strings), port(*strings, protocol="ucs8903")]))
    light(fppd, range(1, 61))
    check_bytes(fppd, [("8 bit", narrow), ("16 bit", wide)])


# --- smart receivers -----------------------------------------------------

ON, OFF = b"\xff", b"\0"
KEYS = ["virtualStrings", "virtualStringsB", "virtualStringsC", "virtualStringsD", "virtualStringsE",
        "virtualStringsF"]


def chain(kind, *receivers, **over):
    """A port with a string of 2 pixels on each receiver (0 to 5) in
    `receivers`, reading 6 channels a receiver."""
    p = port(differentialType=kind, **over)
    for r in range(6):
        p[KEYS[r]] = [vs(start=r * 6, pixels=2)] if r in receivers else []
    return p


def data(r):
    return bytes(range(r * 6 + 1, r * 6 + 7))


V1 = [ON * 18 + OFF * 18, OFF * 18 + ON * 36 + OFF * 18, OFF * 18 + ON * 54 + OFF * 18]
GAP = OFF * 10
DARK = bytes(3)  # one pixel, so that the receiver sees something


def test_smart_receiver_chains_are_sent_their_markers_and_strings(fppd):
    """Chains of v1, v2 and Falcon receivers: v1 receivers know their strings
    by the length of the marker ahead of them, v2 ones by a gap, and Falcon
    ones need neither. The line is let go for exactly the dark parts of a
    marker and at the end. A receiver with nothing on it is sent one dark
    pixel, so the ones after it still count right, unless it is the last."""
    cases = [
        ("one v1", chain(1, 0), V1[0] + data(0), [(18, 0), (36, 1), (42, 0)]),
        ("three v1", chain(3, 0, 1, 2), V1[0] + data(0) + V1[1] + data(1) + V1[2] + data(2),
         [(18, 0), (36, 1), (42, 0), (60, 1), (96, 0), (114, 1), (120, 0), (138, 1), (192, 0), (210, 1), (216, 0)]),
        ("v1, first empty", chain(2, 1), V1[0] + DARK + V1[1] + data(1), None),
        ("v1, last empty", chain(2, 0), V1[0] + data(0), [(18, 0), (36, 1), (42, 0)]),
        ("one v2", chain(4, 0), data(0), [(6, 0)]),
        ("six v2", chain(9, *range(6)), GAP.join(data(r) for r in range(6)),
         [(at + d, d // 10) for at in range(6, 86, 16) for d in (0, 10)] + [(86, 0)]),
        ("v2, first empty", chain(5, 1), DARK + GAP + data(1), None),
        ("v2, middle empty", chain(6, 0, 2), data(0) + GAP + DARK + GAP + data(2), None),
        ("v2, last empty", chain(6, 0, 1), data(0) + GAP + data(1), [(6, 0), (16, 1), (22, 0)]),
        ("v2, all empty", chain(6), b"", []),
        ("three Falcon V5", chain(12, 0, 1, 2), data(0) + data(1) + data(2), [(18, 0)]),
        ("two Falcon V4", chain(17, 0, 1), data(0) + data(1), [(12, 0)]),
        ("two Falcon V4, 16 bit", chain(17, 0, 1, protocol="ucs8903"),
         b"".join(bytes([v, v]) for v in data(0) + data(1)), [(24, 0)]),
        ("no receiver", chain(0, 0, 1), data(0), [(6, 0)]),
    ]
    start(fppd, output(fppd, [c[1] for c in cases]))
    light(fppd, range(1, 37))
    check_bytes(fppd, [(c[0], c[2]) for c in cases])
    for n, (name, _, _, gpio) in enumerate(cases):
        if gpio is not None:
            assert [(int(a), int(b)) for a, b in info(fppd, n, "gpio")] == gpio, name


def test_receivers_that_cannot_do_what_is_configured_are_warned_about(fppd):
    """A v2 chain with a 16 bit protocol: the user is told it is not
    supported, and is sent whole 8 bit data with its gaps rather than a mix.
    A Falcon V4 port with a receiver count past the six there are: told as
    well, and all six are sent their strings."""
    start(fppd, output(fppd, [chain(5, 0, 1, protocol="ucs8903"), chain(25, *range(6))]))
    light(fppd, range(1, 37))
    check_bytes(fppd, [("16 bit v2", data(0) + GAP + data(1)), ("ten V4", b"".join(data(r) for r in range(6)))])
    said = fppd.get("/fppd/status").get("warnings", [])
    for what in ("16 bit protocol not supported with v1/v2 smart receivers on port 1",
                 "invalid smart receiver count on port 2, using 6"):
        assert any(what in w for w in said), said


# --- protocols and limits ------------------------------------------------

def test_a_tm1814_port_is_sent_the_drive_current_that_is_set(fppd):
    """TM1814 ports at 10 and 20 mA, below and above what the part can do,
    and on a line the cape inverts: the frame starts with the level for that
    current, two steps a milliamp from 6.5 mA and 63 at most, four times and
    then its complement. The part's line idles high, so all of it is sent
    inverted, unless the cape inverts it as well."""
    cases = [(10, 7, False), (20, 27, False), (1, 0, False), (100, 63, False), (10, 7, True)]
    ports, expected = [], []
    for mA, level, cape in cases:
        ports.append(port(vs(pixels=2, colorOrder="WRGB"), protocol="tm1814", tm1814MilliAmps=mA,
                          cape={"inverted": cape}))
        plain = bytes([level] * 4 + [255 - level] * 4 + [4, 1, 2, 3, 8, 5, 6, 7])
        expected.append((f"{mA} mA{', cape inverts' if cape else ''}",
                         plain if cape else bytes(255 - b for b in plain)))
    start(fppd, output(fppd, ports))
    light(fppd, range(1, 9))
    check_bytes(fppd, expected)


def test_a_string_setting_out_of_range_is_named_and_the_other_outputs_run(fppd):
    """Outputs that each have one string with a setting no string can have:
    the warning names the setting, the output is left out, and the good one
    beside them is sent its pixels."""
    bad = [
        ("vs.pixelCount < 0", vs(pixels=-1)),
        ("vs.pixelCount > MAX_PIXEL_STRING_LENGTH", vs(pixels=1601)),
        ("vs.startChannel < 0", vs(start=-1)),
        ("vs.startChannel > FPPD_MAX_CHANNELS", vs(start=FPPD_MAX_CHANNELS + 1)),
        ("vsEnd > FPPD_MAX_CHANNELS", vs(start=FPPD_MAX_CHANNELS - 11)),
        ("vs.startNulls < 0", vs(nullNodes=-1)),
        ("vs.startNulls > MAX_PIXEL_STRING_LENGTH", vs(nullNodes=1601)),
        ("vs.endNulls < 0", vs(endNulls=-1)),
        ("vs.endNulls > MAX_PIXEL_STRING_LENGTH", vs(endNulls=1601)),
        ("(vs.startNulls + vs.pixelCount + vs.endNulls) > MAX_PIXEL_STRING_LENGTH",
         vs(pixels=1000, nullNodes=300, endNulls=301)),
        ("vs.reverse < 0", vs(reverse=-1)),
        ("vs.reverse > 1", vs(reverse=2)),
        ("vs.groupCount < 0", vs(groupCount=-1)),
        ("vs.groupCount > vs.pixelCount", vs(groupCount=5)),
        ("vs.zigZag > vs.pixelCount", vs(zigZag=5)),
        ("vs.zigZag < 0", vs(zigZag=-1)),
    ]
    # the last 4 pixels there are, and as many pixels and nulls as fit
    good = [port(vs()), port(vs(start=FPPD_MAX_CHANNELS - 12)), port(vs(pixels=1000, nullNodes=300, endNulls=300))]
    ports = [port(s) for _, s in bad]
    # on the second receiver of a chain as well
    ports.append(chain(5, 0))
    ports[-1]["virtualStringsB"] = [vs(reverse=2)]
    start(fppd, output(fppd, good), *(output(fppd, [p], first=10 + n) for n, p in enumerate(ports)))
    light(fppd, range(1, 13))
    lit = bytes(range(1, 13))
    check_bytes(fppd, [("good", lit), ("last channels", bytes(12)), ("full", bytes(900) + lit + bytes(3888))])
    said = fppd.get("/fppd/status").get("warnings", [])
    missing = [what for what, _ in bad if not any(w.endswith("Invalid PixelString Config: " + what) for w in said)]
    assert not missing, f"no warning for {missing} in {said}"
    assert [n for n in range(10, 10 + len(ports)) if sent(fppd, n) is not None] == []


# --- overlay models ------------------------------------------------------

@pytest.mark.parametrize("pixels", [
    9,
    pytest.param(10, marks=pytest.mark.xfail(strict=True, raises=AssertionError,
                                             reason="the last, part group's channels are left out of the model")),
])
def test_an_auto_created_model_reaches_the_last_group(fppd, pixels):
    """A string in groups of 3 gets a model with a pixel for each group. With
    10 pixels there are four, the last lighting one pixel, and the page shows
    the string ending on channel 12; the model is given 10 channels, so the
    last pixel can't be lit through it. With 9 pixels, a control, it's right."""
    groups = -(-pixels // 3)
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    start(fppd, output(fppd, [port(vs(pixels=pixels, groupCount=3, description="Grouped"))]))
    try:
        m = fppd.wait_for(lambda: {m["Name"]: m for m in fppd.get("/overlays/models")}.get("Grouped"),
                          what="the auto-created model")
    except TimeoutError as e:
        raise RuntimeError(str(e)) from None
    assert m["ChannelCount"] == groups * 3, m


def test_model_names_that_only_look_numbered_are_kept_whole(fppd):
    """Strings named "Star-str-" and then something that is not a string
    number (a letter, a huge number, a minus) get a model each under their
    whole name, and fppd lives. One named for a tree is made vertical, as a
    tree's strings hang, and the others horizontal."""
    names = ["Star-str-12x", "Star-str-99999999999999999999", "Star-str--2", "Star-str-200000", "MegaTree"]
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    start(fppd, output(fppd, [port(vs(start=n * 12, description=d)) for n, d in enumerate(names)]))
    fppd.wait_for(lambda: len(fppd.get("/overlays/models")) >= len(names), what="the auto-created models")
    models = {m["Name"]: (m["StartChannel"], m["ChannelCount"], m["Orientation"]) for m in fppd.get("/overlays/models")}
    assert models == {d: (n * 12 + 1, 12, "V" if d == "MegaTree" else "H")
                      for n, d in enumerate(names)}
