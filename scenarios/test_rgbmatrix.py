"""The RGBMatrix output (HUB75 panels on a Raspberry Pi HAT): what it asks of
the panel library, and what the panels then show. rgbpanels.py runs it
without a Pi; test_pi_outputs.py and test_pi_rgbmatrix_sound.py have what a
real one shows.

Coverage, not red checks: no fix is behind these."""

import random

import pytest

from fseq import write_fseq
from rgbpanels import config, panel, start
from show import ddp_output, playlist, sequence_entry, status

W, H = 32, 16
BLACK = (0, 0, 0)


def picture(width, height, seed=1):
    """Rows of (r, g, b), every pixel its own colour."""
    rnd = random.Random(seed)
    return [[tuple(rnd.randrange(1, 256) for _ in range(3)) for _ in range(width)] for _ in range(height)]


def channels(image):
    return bytes(v for row in image for pixel in row for v in pixel)


def play(fppd, data, first=1):
    """A sequence that holds `data` from channel `first` for a minute."""
    write_fseq(f"{fppd.media}/sequences/Still.fseq", [bytes(first - 1) + data] * 240, step_ms=250)
    fppd.write("playlists/Still.json", playlist("Still", [sequence_entry("Still.fseq")]))
    fppd.command("Start Playlist", "Still", "false", "false")


def turned(image, orientation):
    """What a panel's own rows must be for the part of the picture it covers,
    `image`, to look right with the panel's top edge up (N), down (U), to
    the left (L) or to the right (R)."""
    if orientation == "U":
        return [row[::-1] for row in image[::-1]]
    if orientation == "L":  # the panel's top row is the picture's left column, from the bottom
        return [[row[x] for row in reversed(image)] for x in range(len(image[0]))]
    if orientation == "R":
        return [[row[x] for row in image] for x in reversed(range(len(image[0])))]
    return image


def on_canvas(image, panels, order="RGB"):
    """The canvas that shows `image` on `panels`: a band of rows for each
    output, and in each band the last panel of the longest chain leftmost,
    the first panel at the right-hand end."""
    chain = max(p["panelNumber"] for p in panels) + 1
    outputs = max(p["outputNumber"] for p in panels) + 1
    canvas = [[BLACK] * (W * chain) for _ in range(H * outputs)]
    for p in panels:
        w, h = (H, W) if p["orientation"] in "LR" else (W, H)
        part = [row[p["xOffset"]:p["xOffset"] + w] for row in image[p["yOffset"]:p["yOffset"] + h]]
        wires = ["RGB".index(c) for c in p["colorOrder"] or order]
        left, top = (chain - 1 - p["panelNumber"]) * W, p["outputNumber"] * H
        for y, row in enumerate(turned(part, p["orientation"])):
            for x, pixel in enumerate(row):
                canvas[top + y][left + x] = tuple(pixel[i] for i in wires)
    return canvas


LAYOUTS = {
    "one panel": [panel(0, 0, 0, 0)],
    "three outputs of two": [panel(o, n, n * W, o * H) for o in range(3) for n in range(2)],
    "chains of different lengths": [panel(0, 0, 0, 0), panel(0, 1, W, 0), panel(0, 2, 2 * W, 0),
                                    panel(1, 0, 0, H), panel(1, 1, W, H)],
    "every orientation": [panel(0, 0, 0, 0, "N"), panel(0, 1, W, 0, "U"),
                          panel(1, 0, 0, H, "L"), panel(1, 1, H, H, "R")],
    "a color order each": [panel(0, i, i * W, 0, order=o)
                           for i, o in enumerate(("RGB", "RBG", "GRB", "GBR", "BRG", "BGR"))],
}


@pytest.mark.parametrize("layout, more", [
    *(pytest.param(k, {}, id=k.replace(" ", "-")) for k in LAYOUTS),
    pytest.param("three outputs of two", {"invertedData": 1}, id="bottom-row-first"),
    pytest.param("three outputs of two", {"colorOrder": "BGR"}, id="color-order-of-the-matrix"),
    pytest.param("one panel", {"startChannel": 1001}, id="from-channel-1001"),
])
def test_a_sequence_is_drawn_on_the_panels(fppd, layout, more):
    """A frame of a sequence, a colour of its own in every pixel, is shown on
    the panels where each one hangs: across chains and outputs, turned the
    way the panel is mounted, with its color order's channels on its red,
    green and blue lines. Nothing is drawn outside the canvas, and pixels
    with no panel stay dark."""
    panels = LAYOUTS[layout]
    width = max(p["xOffset"] + (H if p["orientation"] in "LR" else W) for p in panels)
    height = max(p["yOffset"] + (W if p["orientation"] in "LR" else H) for p in panels)
    image = picture(width, height)
    shown = start(fppd, config(panels, **more))
    data = channels(image[::-1] if more.get("invertedData") else image)
    play(fppd, data, more.get("startChannel", 1))
    shown.wait_shows(on_canvas(image, panels, more.get("colorOrder", "RGB")), "the sequence on the panels")
    assert shown.frame().outside == 0, f"{shown.frame().outside} pixels were set off the canvas"


@pytest.mark.parametrize("gamma, used", [("1.0", 1.0), ("2.8", 2.8), (None, 2.2), ("0", 2.2), ("99", 2.2)],
                         ids=["1.0", "2.8", "not-set", "too-low", "too-high"])
def test_the_gamma_curve_is_applied(fppd, gamma, used):
    """Each channel goes through the output's gamma curve, 2.2 when it has
    none or one out of range; off stays off and full stays full."""
    cfg = config([panel(0, 0, 0, 0)])
    if gamma is None:
        del cfg["channelOutputs"][0]["gamma"]
    else:
        cfg["channelOutputs"][0]["gamma"] = gamma
    shown = start(fppd, cfg)
    ramp = [i % 256 for i in range(W * H * 3)]
    play(fppd, bytes(ramp))
    curve = [round(255 * (v / 255) ** used) for v in range(256)]
    out = iter(curve[v] for v in ramp)
    shown.wait_shows([[(next(out), next(out), next(out)) for _ in range(W)] for _ in range(H)],
                     f"a ramp through a gamma of {used}")


def test_each_setting_reaches_the_panel_library(fppd):
    """The settings of the LED Panels page arrive at the library as the
    options they stand for, and the library is told not to become a daemon
    or to drop fppd's privileges."""
    start_with = config([panel(0, 0, 0, 0), panel(0, 1, 64, 0), panel(1, 2, 128, 32)], width=64, height=32,
                        wiringPinout="classic", brightness=35, panelColorDepth=9, gpioSlowdown=4, cpuPWM=True,
                        panelInterleave="3", panelScan=8, panelRowAddressType=2, panelType=1)
    [call] = start(fppd, start_with).calls()
    assert call == {"refused": None, "create": {
        "hardware_mapping": "classic", "rows": 32, "cols": 64, "chain_length": 3, "parallel": 2,
        "pwm_bits": 9, "brightness": 35, "row_address_type": 2, "multiplexing": 3,
        "disable_hardware_pulsing": 1, "panel_type": "FM6126A", "gpio_slowdown": 4, "daemon": 0,
        "drop_privileges": 0, "do_gpio_init": 1}}


@pytest.mark.parametrize("more, want", [
    pytest.param({"panelColorDepth": 11}, {"pwm_bits": 11}, id="deepest-color"),
    pytest.param({"panelColorDepth": 12}, {"pwm_bits": 11}, id="too-deep"),
    pytest.param({"panelColorDepth": 5}, {"pwm_bits": 11}, id="too-shallow"),
    pytest.param({"panelInterleave": "3", "panelScan": 8}, {"multiplexing": 0}, id="half-scan-needs-no-interleave"),
    pytest.param({"panelInterleave": "3", "panelScan": 0}, {"multiplexing": 0}, id="no-scan-is-half"),
    pytest.param({"panelType": 2}, {"panel_type": "FM6127"}, id="FM6127"),
    pytest.param({"panelType": 0}, {"panel_type": None}, id="standard-panel"),
    pytest.param({"wiringPinout": ""}, {"hardware_mapping": "regular"}, id="no-pinout-is-regular"),
    pytest.param({"panelWidth": 0, "panelHeight": 0}, {"cols": 32, "rows": 16}, id="no-size-is-32x16"),
    pytest.param(["brightness", "panelColorDepth", "gpioSlowdown", "cpuPWM"],
                 {"brightness": 100, "pwm_bits": 8, "gpio_slowdown": 1, "disable_hardware_pulsing": 0,
                  "multiplexing": 0, "row_address_type": 0, "panel_type": None}, id="an-old-config"),
])
def test_a_setting_missing_or_out_of_range_has_a_default(fppd, more, want):
    """A setting the library couldn't take, or that an older config doesn't
    have, becomes one it can, and the panels are driven. (A list names
    settings left out.)"""
    cfg = config([panel(0, 0, 0, 0)])
    out = cfg["channelOutputs"][0]
    if isinstance(more, dict):
        out.update(more)
    else:
        for name in more:
            del out[name]
    shown = start(fppd, cfg)
    [call] = shown.calls()
    assert call["refused"] is None
    assert {k: call["create"][k] for k in want} == want
    fppd.request("PUT", "/overlays/range/1-3", {"Value": 255})
    fppd.wait_for(lambda: shown.frame() and shown.frame().rows[0][0] == (255, 255, 255), timeout=10,
                  what="the first pixel to light")


@pytest.mark.parametrize("panels, more, why", [
    pytest.param([panel(0, 0, 0, 0)], {"wiringPinout": "no-such-hat"},
                 "Unknown LED panel wiring pinout 'no-such-hat'", id="unknown-pinout"),
    pytest.param([panel(0, 0, 0, 0), panel(1, 0, 0, H)], {"wiringPinout": "adafruit-hat"},
                 "The adafruit-hat pinout supports 1 output, but panels are assigned to 2", id="too-many-outputs"),
    pytest.param([panel(0, 0, 0, 0)], {"brightness": 0}, "Unable to create RGBMatrix instance",
                 id="library-refuses"),
])
def test_panels_that_cannot_be_driven_are_refused_with_a_warning(fppd, panels, more, why):
    """An output the library can't drive is refused: the log says why, the
    status page warns that the output didn't start, the panels are never
    touched and fppd runs on. With the config put right the output starts
    without a restart, and the warnings go."""
    shown = start(fppd, config(panels, **more))
    assert why in fppd.log(), fppd.tail()

    def warnings():
        return [w for w in status(fppd).get("warnings", []) if "RGBMatrix" in w or "LED panel" in w]
    assert any("Could not initialize output type RGBMatrix" in w for w in warnings()), status(fppd).get("warnings")
    assert shown.frame() is None
    fppd.write("config/channeloutputs.json", config([panel(0, 0, 0, 0)]))
    fppd.wait_for(lambda: shown.calls() and shown.calls()[-1].get("refused", 1) is None, timeout=15,
                  what="the corrected output to start")
    fppd.request("PUT", "/overlays/range/1-3", {"Value": 255})
    fppd.wait_for(lambda: shown.frame() and shown.frame().rows[0][0] == (255, 255, 255), timeout=10,
                  what="the first pixel to light")
    fppd.wait_for(lambda: not warnings(), timeout=10, what=f"the warnings to go: {warnings()}")


@pytest.mark.parametrize("other_output", [True, pytest.param(False, marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: a sub-matrix's channels are not among those the output says it needs, "
           "so a sequence plays without them"))], ids=["channels-also-sent-elsewhere", "channels-of-its-own"])
def test_a_sub_matrix_is_drawn_over_the_picture(fppd, other_output):
    """A sub-matrix puts a picture from channels of its own over part of the
    matrix. One that is off shows only while the channel that turns it on,
    after the matrix's own, is lit; one that doesn't fit is left out.

    fppd reads from a sequence only the channels its outputs ask for, and
    this output doesn't ask for its sub-matrices': they show only where
    another output (here a DDP one) sends the same channels."""
    size = W * H * 3
    image, small, other = picture(W, H), picture(8, 4, seed=2), picture(4, 4, seed=3)
    sub = {"enabled": 1, "startChannel": 2001, "width": 8, "height": 4, "xOffset": 20, "yOffset": 10}
    off = {"enabled": 0, "startChannel": 3001, "width": 4, "height": 4, "xOffset": 2, "yOffset": 1}
    wide = dict(sub, xOffset=W - 4)
    if other_output:
        fppd.write("config/co-universes.json", ddp_output(3100))
    shown = start(fppd, config([panel(0, 0, 0, 0)], subMatrices=[sub, off, wide]))
    data = bytearray(3100)
    data[:size] = channels(image)
    data[2000:2000 + 8 * 4 * 3] = channels(small)
    data[3000:3000 + 4 * 4 * 3] = channels(other)
    play(fppd, bytes(data))
    want = [row[:] for row in image]
    for y in range(4):
        want[10 + y][20:28] = small[y]
    shown.wait_shows(want, "the picture with the sub-matrix that is on")
    fppd.request("PUT", f"/overlays/range/{size + 2}-{size + 2}", {"Value": 255})
    for y in range(4):
        want[1 + y][2:6] = other[y]
    shown.wait_shows(want, "the second sub-matrix as well, once its channel is lit")
    assert "Ignoring sub-matrix 8x4+28+10" in fppd.log()


def test_the_panels_have_an_overlay_model_until_they_are_removed(fppd):
    """The output makes an overlay model of its panels, named as the matrix
    is, that draws on them. Disabling the output in the config blanks the
    panels, gives the library its matrix back and takes the model away;
    stopping fppd with the output running does the first two."""
    cfg = config([panel(0, 0, 0, 0), panel(0, 1, W, 0)], startChannel=101, LEDPanelMatrixName="Porch")
    shown = start(fppd, cfg)

    def model():
        return next((m for m in fppd.get("/overlays/models") or [] if m["Name"] == "Porch"), None)
    fppd.wait_for(model, timeout=10, what="the overlay model")
    assert (model()["width"], model()["height"], model()["StartChannel"]) == (2 * W, H, 101)
    assert fppd.request("PUT", "/overlays/model/Porch/state", {"State": 1})
    fppd.request("PUT", "/overlays/model/Porch/fill", {"RGB": [10, 20, 30]})
    lit = [[(10, 20, 30)] * 2 * W for _ in range(H)]
    dark = [[BLACK] * 2 * W for _ in range(H)]
    shown.wait_shows(lit, "the model's colour on the panels")

    cfg["channelOutputs"][0]["enabled"] = 0
    fppd.write("config/channeloutputs.json", cfg)
    fppd.wait_for(lambda: "delete" in shown.calls()[-1], timeout=15, what="the matrix to be deleted")
    shown.wait_shows(dark, "the panels dark once the output is off")
    fppd.wait_for(lambda: not model(), timeout=10, what="the overlay model to go")

    cfg["channelOutputs"][0]["enabled"] = 1
    fppd.write("config/channeloutputs.json", cfg)
    fppd.wait_for(lambda: "create" in shown.calls()[-1] and model(), timeout=15, what="the output to come back")
    fppd.request("PUT", "/overlays/range/101-103", {"Value": 255})
    fppd.wait_for(lambda: any(p != BLACK for p in shown.frame().rows[0]), timeout=10, what="a pixel to light")
    fppd.exit_expected = True
    assert fppd.stop() == 0, fppd.tail()
    assert "delete" in shown.calls()[-1], "fppd stopped without letting the panel library stop"
    assert shown.frame().rows == dark


def test_the_panel_test_patterns(fppd):
    """The LED Panels page's test: a red fade lights every pixel of every
    panel in red alone, whatever the panel's color order, and the layout
    pattern tells the panels apart. Stopping the test clears them."""
    panels = [panel(0, 0, 0, 0), panel(0, 1, W, 0), panel(1, 0, 0, H, order="BGR")]
    shown = start(fppd, config(panels))
    fppd.command("Test Start", "2000", "Output Specific", "Pi Panels", "4")

    def parts():
        rows = shown.frame().rows
        return [[r[W:] for r in rows[:H]], [r[:W] for r in rows[:H]], [r[W:] for r in rows[H:]]]

    def red():
        first, second, bgr = ({p for r in part for p in r} for part in parts())
        return first == second and len(first) == 1 and min(first)[0] > 100 and min(first)[1:] == (0, 0) and \
            bgr == {(0, 0, min(first)[0])}
    fppd.wait_for(lambda: shown.frame() and red(), timeout=10, interval=0.05, what="every panel lit red")
    fppd.command("Test Start", "2000", "Output Specific", "Pi Panels", "1")

    def numbered():
        first, second, bgr = parts()
        lit = [{(x, y) for y, r in enumerate(p) for x, v in enumerate(r) if v != BLACK} for p in (first, second, bgr)]
        return all(len(x) > W for x in lit) and lit[0] != lit[1] and lit[0] != lit[2] and lit[1] != lit[2]
    fppd.wait_for(numbered, timeout=10, what="a pattern of its own on each panel")
    fppd.command("Test Stop")
    fppd.wait_for(lambda: all(v == BLACK for r in shown.frame().rows for v in r), timeout=10,
                  what="the panels to go dark")


@pytest.mark.parametrize("busy", [False, True], ids=["unloads", "in-use"])
def test_the_onboard_sound_driver_is_unloaded_first(fppd, busy):
    """The panels need the pins the Pi's onboard sound drives. With its
    driver loaded the output unloads it, loads the dummy card in its place
    and starts; when it won't unload the output is refused, with a warning
    that says to reboot. (The module commands are stand-ins.)"""
    shown = start(fppd, config([panel(0, 0, 0, 0)]), modules="snd_bcm2835 i2c_dev",
                  env={"PANELS_MODULE_BUSY": "1"} if busy else {})
    assert shown.module_commands() == ["rmmod snd_bcm2835", "modprobe snd_dummy"]
    warned = [w for w in status(fppd).get("warnings", []) if "cannot run with snd_bcm2835 enabled" in w]
    if busy:
        assert warned and "Please reboot" in warned[0], status(fppd).get("warnings")
        assert not shown.calls(), "the panel library was used with the sound driver loaded"
    else:
        assert not warned, warned
        assert [c["refused"] for c in shown.calls()] == [None]
