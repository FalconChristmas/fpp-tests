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
