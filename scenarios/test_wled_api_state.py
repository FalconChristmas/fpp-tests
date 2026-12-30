"""The WLED-compatible API as a light switch, a WLED app and Home Assistant use
it: what a posted state puts on the wire, and what is read back.

/json/state on 127.0.0.1:32327 is what Apache's /ws and the web server's
/json/state both end at. Segments are FPP's overlay models, in name order.

Where the colours matter the effect is "Solid Pattern" at full speed, which is
its lit length: 256 pixels of the first colour, so it fills these models.
"""

import json
import time

import pytest

from ddp import DdpReceiver
from test_overlays import effect, matrix, setup, wait_output
from test_wled_api import WS, _answers, effects, http

NODES = 6                       # in each model
A, B = NODES * 3, NODES * 4     # channels: A is RGB, B is RGBW
CHANNELS = A + B
SOLID = "WLED - Solid Pattern"


def start(fppd):
    setup(fppd, [matrix("A", width=NODES, height=1),
                 matrix("B", start=A + 1, width=NODES, height=1, cpn=4)], channels=CHANNELS)
    fppd.start()
    fppd.wait_for(_answers, timeout=10, what="the WLED API to listen")


def post(state):
    code, _ = http("POST", "/json/state", state)
    assert code == 200, state


def state():
    code, body = http("GET", "/json/state")
    assert code == 200
    return json.loads(body)


def fx(name):
    return effects().index(name)


def filled(a=(0, 0, 0), b=(0, 0, 0, 0)):
    """The frame with model A all `a` and model B all `b`."""
    return bytes(a) * NODES + bytes(b) * NODES


def show(frame):
    return "no frame" if frame is None else f"A {list(frame[:3])}, B {list(frame[A:A + 4])}"


def wait_frame(fppd, rx, expected, what):
    try:
        wait_output(fppd, rx, lambda f: f == expected, what, timeout=5)
    except TimeoutError:
        raise AssertionError(f"{what}: {show(rx.last())}, not {show(expected)}")


def stays(rx, expected, seconds=0.7):
    """Every frame of the next while is `expected`."""
    since = time.monotonic()
    time.sleep(seconds)
    frames = {f for _, f in rx.snapshot(since)}
    assert frames == {expected}, f"{[show(f) for f in frames]}, not {show(expected)}"


def settled(rx):
    """The frame on the wire once an effect just started has faded in from
    WLED's own colour, which takes it 0.75 s."""
    time.sleep(1.5)
    return rx.last()


def solid(rgb=(255, 0, 0), **more):
    return {"fx": fx(SOLID), "sx": 255, "col": [list(rgb), [0, 0, 0], [0, 0, 0]], **more}


def test_segments_switch_on_and_off_and_say_so(fppd):
    """A segment's switch, the switch of the whole, and "t" (the other way
    from now) darken and light the right models, with the effect they had;
    the state read back agrees each time, and its own "on" is whether any
    segment is.

    Coverage, not a red check: taking "t" for on, or a segment for the one
    before it, fails it."""
    red, green = (255, 0, 0), (0, 255, 0, 0)
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        post({"seg": [{"id": 0, **solid(red)}, {"id": 1, **solid(green[:3])}]})
        wait_frame(fppd, rx, filled(red, green), "both segments lit")
        for sent, a, b in (({"seg": [{"id": 1, "on": False}]}, True, False),
                           ({"seg": {"id": 0, "on": "t"}}, False, False),
                           ({"on": "t"}, True, True),
                           ({"on": "t"}, False, False),
                           ({"on": True}, True, True),
                           ({"seg": {"on": False}}, False, True),
                           ({"on": "t"}, False, False),
                           ({"seg": [{"id": 0, "on": 1}, {"id": 1, "on": "t"}]}, True, True),
                           ({"on": False}, False, False)):
            post(sent)
            wait_frame(fppd, rx, filled(red if a else (0, 0, 0), green if b else (0, 0, 0, 0)),
                       f"after {sent}")
            now = state()
            assert (now["on"], [s["on"] for s in now["seg"]]) == (a or b, [a, b]), sent
        assert [s["fx"] for s in state()["seg"]] == [fx(SOLID)] * 2


def test_what_is_not_understood_changes_nothing(fppd):
    """A state with unknown fields does what the rest of it says; one with an
    effect or a segment that isn't there, or a value of the wrong kind, leaves
    the light as it was; so does a body that isn't a state at all.

    Coverage, not a red check: taking a bad effect number for effect 0 ("Stop
    Effects") fails it."""
    red = filled((255, 0, 0))
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        post({"seg": [{"id": 0, **solid()}]})
        wait_frame(fppd, rx, red, "red")
        for sent in ({"seg": [{"id": 0, "fx": -1}]}, {"seg": [{"id": 0, "fx": 100000}]},
                     {"seg": [{"id": 0, "fx": "Solid"}]}, {"seg": [{"id": 0, "fx": None}]},
                     {"seg": [{"id": 0, "fx": [1]}]}, {"seg": [{"id": 2, **solid((0, 0, 9))}]},
                     {"seg": [{"id": -1, **solid((0, 0, 9))}]},
                     {"seg": [{"id": "x", **solid((0, 0, 9))}]}, {"seg": [7, None, "x", []]},
                     {"seg": "x"}, {"seg": []}, {"seg": {}}, {"on": "off"}, {"on": None}, {},
                     {"nl": {"on": True, "dur": 1}, "udpn": {"send": True}, "ps": 1, "tt": 0,
                      "lor": 2, "mainseg": 9, "playlist": {"ps": [1]}},
                     b"", b"[]", b"3", b"null", b'{"on":', b"\xff\xfe", b"on=false"):
            post(sent)
        stays(rx, red)
        assert state()["seg"][0]["on"] is True
        post({"v": True, "seg": [{"id": 0, "zz": {"a": [1]}, "cct": 9, "rev": True,
                                  **solid((0, 0, 255))}]})
        wait_frame(fppd, rx, filled((0, 0, 255)), "blue, with fields FPP doesn't know")


def test_brightness_dims_the_segment_and_only_it(fppd):
    """A segment's brightness slider: lower is dimmer all the way down to 0,
    which is dark but still on, the other model isn't touched, and a value
    past either end is the end.

    Coverage, not a red check: ignoring "bri", or applying it to the first
    segment, fails it."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        post({"seg": [{"id": 0, **solid((100, 100, 100))}, {"id": 1, **solid((40, 0, 0))}]})
        wait_output(fppd, rx, lambda f: any(f[:A]) and any(f[A:]), "both segments lit")
        other = settled(rx)[A:]
        grey, levels = [[100, 100, 100], [0, 0, 0], [0, 0, 0]], []
        for bri in (120, 60, 30, 10):
            post({"seg": [{"id": 0, "bri": bri, "sx": 255, "col": grey}]})
            frame = settled(rx)
            assert len(set(frame[:A])) == 1 and frame[A:] == other, show(frame)
            levels.append(frame[0])
        assert levels == sorted(levels, reverse=True) and len(set(levels)) == 4 and levels[-1], levels
        for bri in (0, -5):
            post({"seg": [{"id": 0, "bri": bri, "sx": 255, "col": grey}]})
            wait_output(fppd, rx, lambda f: not any(f[:A]), f"brightness {bri} dark", timeout=5)
            assert state()["seg"][0]["on"] is True
        assert rx.last()[A:] == other


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="full brightness from a WLED app doubles every colour")
def test_full_brightness_shows_the_colour_as_picked(fppd):
    """At full brightness (255, also what a state without "bri" means) a WLED
    light shows the colour that was picked. The control: FPP's own command at
    its default brightness does.

    FPP's effects take 128 for unchanged and 255 for double, and the API hands
    over WLED's 255 as it is: pink comes out white."""
    pink = (255, 140, 160)
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        effect(fppd, "A", SOLID, color1="#FF8CA0", **{"Fg size": "255"})
        fppd.wait_for(lambda: rx.last() == filled(pink), timeout=10, what="FPP's own pink")
        for more in ({}, {"bri": 255}):
            post({"seg": [{"id": 0, **solid(pink, **more)}]})
            got = settled(rx)
            assert got == filled(pink), f"with {more}: {show(got)}, not {pink}"


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="the state always gives brightness 255, white and the first palette")
@pytest.mark.parametrize("field,value", [("bri", 60), ("sx", 200), ("ix", 33), ("pal", 7),
                                         ("col", [[9, 8, 7], [1, 2, 3], [4, 5, 6]])])
def test_a_setting_reads_back_as_it_was_set(fppd, field, value):
    """What an app sets, it finds when it asks: brightness, speed, intensity,
    palette and colours, as the effect does (the control). Home Assistant
    asks right after setting, and shows what it gets."""
    start(fppd)
    number = fx("WLED - Colorwaves")
    post({"seg": [{"id": 0, "fx": number, field: value}]})
    fppd.wait_for(lambda: state()["seg"][0]["fx"] == number, timeout=5, what="the effect")
    got = state()["seg"][0][field]
    if field == "col":
        got = [c[:3] for c in got]
    assert got == value, f"{field} is {got}, not {value}"


@pytest.mark.xfail(strict=True, raises=AssertionError, reason="the palette is ignored")
def test_a_palette_picked_in_an_app_is_used(fppd):
    """A palette picked by its number changes the colours. The control: the
    same palette by FPP's own command does."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        still = {"Shift": "0", "Animate Shift": "0", "Animate Rotation": "0"}
        effect(fppd, "A", "WLED - Palette", palette="Forest", **still)
        wait_output(fppd, rx, lambda f: any(f[:A]), "the palette")
        forest = settled(rx)
        effect(fppd, "A", "WLED - Palette", palette="Lava", **still)
        fppd.wait_for(lambda: rx.last() != forest, timeout=5, what="another palette")
        frames = []
        for number in (8, 10):          # Lava and Forest, in WLED's list
            post({"seg": [{"id": 0, "fx": fx("WLED - Palette"), "pal": number, "sx": 0,
                           "o1": False, "o2": False}]})
            frames.append(settled(rx))
        assert frames[0] != frames[1], "both palettes look the same"


@pytest.mark.xfail(strict=True, raises=AssertionError, reason="the fourth colour value is dropped")
def test_the_white_of_an_rgbw_colour_is_used(fppd):
    """A colour with a white part, as Home Assistant sends for an RGBW light,
    lights the white channel of an RGBW model. The control: the same colour
    without it lights the rest."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        post({"seg": [{"id": 1, **solid((200, 0, 0), bri=128)}]})
        fppd.wait_for(lambda: rx.last() == filled(b=(200, 0, 0, 0)), timeout=10, what="red")
        post({"seg": [{"id": 1, "fx": fx(SOLID), "sx": 255, "bri": 128,
                       "col": [[200, 0, 0, 90], [0, 0, 0, 0], [0, 0, 0, 0]]}]})
        got = settled(rx)
        assert got == filled(b=(200, 0, 0, 90)), show(got)


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason='the switch of the whole is ignored beside "seg"')
def test_the_switch_of_the_whole_works_beside_segments(fppd):
    """{"on": false, "seg": [...]} turns the light off, as the same message
    without "seg" does (the control). WLED does the switch and then the
    segments."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        post({"seg": [{"id": 0, **solid()}]})
        fppd.wait_for(lambda: rx.last() == filled((255, 0, 0)), timeout=10, what="red")
        post({"on": False})
        fppd.wait_for(lambda: rx.last() == filled(), timeout=5, what="off")
        post({"on": True})
        fppd.wait_for(lambda: rx.last() == filled((255, 0, 0)), timeout=5, what="on again")
        post({"on": False, "seg": [{"id": 0, "sx": 100}]})
        got = settled(rx)
        assert got == filled(), show(got)


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="every WLED effect fades in from WLED's own orange")
@pytest.mark.parametrize("how", ["command", "app"])
def test_an_effect_starts_in_its_own_colour(fppd, how):
    """A blue effect is blue from its first frame, started by FPP's command,
    and a brighter blue when a WLED app moves its slider: no red or green on
    the way. The control: a second later it is that blue and nothing else.

    Each start, and each slider or colour change from an app, makes a new WLED
    strip, whose colour is WLED's default (#FFAA00) until the 0.75 s fade to
    the chosen one is over. WLED itself fades from the colour it was showing."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        since = time.monotonic()
        effect(fppd, "A", SOLID, color1="#0000C8", **{"Fg size": "255"})
        fppd.wait_for(lambda: rx.last() == filled((0, 0, 200)), timeout=10, what="the blue")
        if how == "app":
            since = time.monotonic()
            post({"seg": [{"id": 0, "bri": 64, "sx": 255, "col": [[0, 0, 200]]}]})
            fppd.wait_for(lambda: rx.last() == filled((0, 0, 100)), timeout=10, what="half the blue")
        other = [f for _, f in rx.snapshot(since) if any(f[i] for i in range(A) if i % 3 != 2)]
        assert not other, f"{len(other)} frames of another colour, the first {show(other[0])}"


def test_every_app_hears_of_a_change_one_of_them_makes(fppd):
    """Two apps on /ws: a change either makes is told to both, as the whole
    state and info, and is what the next one to connect is told first.

    Coverage, not a red check: telling only the app that made the change
    fails it."""
    start(fppd)
    one, two = WS(), WS()
    try:
        for sender, on in ((one, True), (two, False), (one, True)):
            sender.send({"seg": [{"id": 0, "on": on}]})
            for app in (one, two):
                deadline = time.monotonic() + 5
                while True:
                    opcode, payload = app.recv()
                    told = json.loads(payload)
                    if opcode == 1 and told["state"]["seg"][0]["on"] is on:
                        break
                    assert time.monotonic() < deadline, "not told"
                assert told["state"]["on"] is on and told["info"]["ver"], told
            late = WS()
            assert json.loads(late.first[1])["state"]["seg"][0]["on"] is on
            late.close()
    finally:
        one.close()
        two.close()


def test_a_running_effect_reports_its_settings(fppd):
    """/overlays/running gives a WLED effect's settings as it was started
    with, by name, for each kind of setting; Blink gives its own.

    Coverage, not a red check: giving the brightness for the speed fails
    it."""
    start(fppd)
    asked = {"brightness": "77", "palette": "Forest", "color1": "#010203", "Shift": "11",
             "Size": "22", "Rotation": "33", "Animate Shift": "0", "Animate Rotation": "1"}
    effect(fppd, "A", "WLED - Palette", **asked)
    effect(fppd, "B", "Blink", Brightness="100", Speed="400", Intensity="25",
           Color1="#0000FF", Color2="#000000")

    def running():
        return {m["Name"]: m["effect"] for m in fppd.get("/overlays/running")}
    fppd.wait_for(lambda: {"A", "B"} <= set(running()), timeout=5, what="both effects")
    got = running()
    assert got["A"].items() >= {
        "name": "WLED - Palette", "brightness": 77, "palette": "Forest", "color1": 0x010203,
        "speed": 11, "intensity": 22, "custom1": 33, "check1": 0, "check2": 1}.items(), got["A"]
    assert got["B"] == {"name": "Blink", "brightness": 100, "speed": 400, "intensity": 25,
                        "color1": 255, "color2": 0}


def test_blink_shows_each_colour_for_its_share_of_the_time(fppd):
    """Blink goes between its two colours; Intensity is the share of each
    round the first one is shown for.

    Coverage, not a red check: showing one colour for the other's share fails
    it."""
    with DdpReceiver(CHANNELS) as rx:
        start(fppd)
        effect(fppd, "A", "Blink", Brightness="100", Speed="800", Intensity="25",
               Color1="#0000FF", Color2="#400000")
        blue, red = filled((0, 0, 255)), filled((64, 0, 0))
        wait_output(fppd, rx, lambda f: f == blue, "the first colour")
        since = time.monotonic()
        time.sleep(8)
        frames = [f for _, f in rx.snapshot(since)]
    assert set(frames) == {blue, red}, {show(f) for f in frames}
    changes = sum(1 for a, b in zip(frames, frames[1:]) if a != b)
    assert 14 <= changes <= 21, f"{changes} changes in 8 s, not 20"
    share = frames.count(blue) / len(frames)
    assert 0.17 < share < 0.36, f"the first colour for {share:.0%} of the time, not 25%"


@pytest.mark.parametrize("settings,name", [
    ({"HostName": "porch", "HostDescription": "Front porch"}, "Front porch"),
    ({"HostName": "porch", "HostDescription": "FPP"}, "porch"),
    ({"HostName": "", "HostDescription": ""}, "FPP")], ids=["description", "host", "neither"])
def test_an_app_shows_the_name_the_owner_gave(fppd, settings, name):
    """The name a WLED app lists the player under is its description, or its
    host name where the description was never filled in. What isn't part of
    the API is answered 404.

    Coverage, not a red check: always giving the host name fails it."""
    fppd.settings(**settings)
    start(fppd)
    info = json.loads(http("GET", "/json/info")[1])
    assert info["name"] == name
    assert info["leds"]["count"] == 2 * NODES and info["fxcount"] == len(effects())
    assert http("GET", "/json/nothing")[0] == 404
