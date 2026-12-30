"""BBShiftPanel (the PocketBeagle 2 panel output) in run.sh's container: what
its PRU program would be given, and what the user is told when it can't run.

The output is the tree's own source, built by bbsim.py, with bbsim.cpp for
the PRU's side. The frames are read back as light: which row, lane and output
is lit and for how many PRU cycles. What the firmware makes of them is
test_am62x_panels.py's, on a board.

Coverage, not red checks: no fix is behind these tests except where a
docstring names one.
"""

import struct

import pytest

from badoutput import light as set_channels
from badoutput import save
from bbsim import beagle, panel_cape  # noqa: F401 -- beagle is a fixture
from test_am62x_panels import matrix, panels_config

REL = "config/channeloutputs.json"


def panels(start=1, outputs=(0,), **over):
    return matrix(start, outputs, configName="TestPanels", **over)


def channels(x, y, width=64, start=1):
    """A pixel's first channel."""
    return start + (y * width + x) * 3


def pixel(fppd, x, y, rgb, width=64, start=1):
    for c, v in enumerate(rgb):
        if v:
            ch = channels(x, y, width, start) + c
            set_channels(fppd, ch, ch, v)


def start(beagle, *matrices, cape=None, **kw):
    beagle.cape(panels=cape or panel_cape())
    beagle.fppd.write(REL, panels_config(*matrices))
    beagle.start(**kw)


def lit_frame(beagle, expected, **kw):
    """The first frame that lights exactly the keys `expected`."""
    seen = []

    def there():
        seen[:] = [beagle.panel_frame(**kw)]
        return set(seen[0][0]) == set(expected)
    try:
        beagle.fppd.wait_for(there, timeout=15, what="the pixels to reach the frame")
    except TimeoutError:
        got = set(seen[0][0]) if seen else None
        raise AssertionError(f"lit (output, lane, row, position):\n{sorted(got)}\nnot\n{sorted(expected)}") from None
    return seen[0]


R1, G1, B1, R2, G2, B2 = range(6)
FULL_HEIGHT = {"panelScan": 32, "ledPanelsScan": 32}
# Three corners in one colour each and a white pixel in the last.
CORNERS = [(0, 0, (255, 0, 0)), (63, 0, (0, 255, 0)), (0, 31, (0, 0, 255)), (63, 31, (255, 255, 255))]
SPLIT = [(R1, 0, 0), (G1, 0, 63), (B2, 15, 0), (R2, 15, 63), (G2, 15, 63), (B2, 15, 63)]


@pytest.mark.parametrize("over,expected", [
    ({}, SPLIT),
    ({"panelOutputOrder": True}, SPLIT),
    # 1: the right half on the first lanes; 2: the left half
    ({**FULL_HEIGHT, "panelDataLayout": 1},
     [(R2, 0, 0), (G1, 0, 31), (B2, 31, 0), (R1, 31, 31), (G1, 31, 31), (B1, 31, 31)]),
    ({**FULL_HEIGHT, "panelDataLayout": 2, "panelInterleave": "8"},
     [(R1, 0, 0), (G2, 0, 31), (B1, 31, 0), (R2, 31, 31), (G2, 31, 31), (B2, 31, 31)]),
], ids=["half-scan", "by-row", "full-height-1", "full-height-2-stale-interleave"])
def test_the_corner_pixels_go_to_their_own_lane_and_row(beagle, over, expected):
    """A 64x32 panel on output 3 with its four corners lit: each goes to the
    data lane, row address and column of its own, on output 3 alone.

    In the usual layout the two sets of RGB lanes carry the panel's top and
    bottom halves. A panel with an address for every row (scan = height) has
    them carry the left and right halves of one row, whichever way round Data
    Layout says; the interleave the page still saves for such a panel is
    ignored rather than failing the output.
    """
    start(beagle, panels(outputs=(2,), **over))
    for x, y, rgb in CORNERS:
        pixel(beagle.fppd, x, y, rgb)
    light, table = lit_frame(beagle, [(2, *e) for e in expected])
    assert {row for _, row, _ in table} == set(range(32 if "panelScan" in over else 16))
    assert len(set(light.values())) == 1, f"full on is not one brightness: {light}"


def test_a_data_layout_without_an_address_per_row_is_warned_about(beagle):
    """Data Layout 1 on a 1/16 scan panel can't work: the user is told the
    scan has to equal the height, and the panel runs in the usual layout."""
    start(beagle, panels(panelDataLayout=1))
    assert any("data layout requires the scan rate to equal the panel height" in w for w in beagle.warnings()), \
        beagle.warnings()
    for x, y, rgb in CORNERS:
        pixel(beagle.fppd, x, y, rgb)
    lit_frame(beagle, [(0, *e) for e in SPLIT])


def test_sixteen_outputs_and_a_chain_are_told_apart(beagle):
    """A cape of 16 outputs (two shift stages), with a panel on output 1 and
    two chained on output 10, one pixel lit on each: the 16 output program is
    loaded and each pixel is on its own output, the panel nearest the cape
    being the last one clocked out."""
    cfg = panels(outputs=(0, 9, 9))
    cfg["panels"][2]["panelNumber"] = 1
    start(beagle, cfg, cape=panel_cape(16))
    assert ["run", "1", "BBShiftPanel_prefetch_16.out"] in beagle.events("run"), beagle.events("run")
    for y, rgb in [(0, (255, 0, 0)), (32, (0, 255, 0)), (64, (0, 0, 255))]:
        pixel(beagle.fppd, 5, y, rgb)
    lit_frame(beagle, [(0, R1, 0, 64 + 5), (9, G1, 0, 64 + 5), (9, B1, 0, 5)], slots=16)


def on_times(table, row=0):
    return sum(on for on, r, _ in table if r == row)


low_bits_only = pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
    "BBShiftPanel shows the low 6 or 7 bits of an 8 bit gamma value at 6 and 7 bit colour (BBBMatrix takes the "
    "high ones), so most colours are far too bright or dark"))


@pytest.mark.parametrize("depth,bits,by_row", [
    pytest.param(6, 6, False, marks=low_bits_only), pytest.param(7, 7, False, marks=low_bits_only),
    (8, 8, True), (12, 12, False), (-10, 10, True), (5, 8, False), (14, 8, False),
], ids=["6", "7", "8-by-row", "12", "10-blanked", "5-is-8", "14-is-8"])
def test_a_grey_is_as_bright_at_every_color_depth(beagle, depth, bits, by_row):
    """White, two greys and black at each colour depth, among them a negative
    one (the old way to ask for a blank row) and two out of range, which run
    at 8 bits: every pixel is lit for its gamma 2.2 share of the time white
    is, on every row, to within one step of that depth, though the high bits
    are split into several pulses.

    White itself is on for the same time at any depth, within its last bit:
    changing the depth doesn't change a panel's brightness.

    An open bug at 6 and 7 bits, both on the LED Panels page: grey 150 is lit
    for 15/63 of white's time at 6 bits and 79/127 at 7, not 31%, and a ramp
    from black to white wraps round. The other depths are the control.
    """
    start(beagle, panels(panelColorDepth=depth, panelOutputOrder=by_row))
    greys = {0: 255, 1: 150, 2: 90}
    for y in (0, 15, 31):
        for x, v in greys.items():
            pixel(beagle.fppd, x, y, (v, v, v))
    expected = [(0, lane + (3 if y > 15 else 0), y % 16, x) for y in (0, 15, 31) for x in greys for lane in range(3)]
    light, table = lit_frame(beagle, expected)
    white = on_times(table)
    # 0x8800 cycles for the top bit of a 64 pixel row at full brightness
    assert abs(white - 0x8800 * (2 - 2 ** (1 - bits))) <= bits, f"{white} cycles at {bits} bits: {table[:40]}"
    for (_, _, row, x), cycles in light.items():
        assert on_times(table, row) == white, row
        want = (greys[x] / 255) ** 2.2
        assert abs(cycles / white - want) <= 0.6 / (2 ** bits - 1) + 1e-3, \
            f"{greys[x]} is lit {cycles / white:.4f} of white's time, not {want:.4f}"
    blanked = [row for _, row, blank in table if blank]
    assert blanked == (list(range(16)) if depth < 0 else []), blanked


@pytest.mark.parametrize("asked,runs", [(3, 3), (0, 10), (11, 10)])
def test_brightness_sets_how_long_the_panel_is_lit(beagle, asked, runs):
    """Brightness 3 lights white for 3/10 of the time 10 does; one out of
    range runs at 10."""
    start(beagle, panels(brightness=asked))
    pixel(beagle.fppd, 0, 0, (255, 0, 0))
    light, table = lit_frame(beagle, [(0, R1, 0, 0)])
    full = 0x8800 * (2 - 2 ** -7)
    assert abs(light[(0, R1, 0, 0)] / full - runs / 10) < 0.002, light


@pytest.mark.parametrize("first,second", [(10, 3), (3, 10)])
def test_two_matrices_on_a_cape_keep_their_own_brightness(beagle, first, second):
    """Two matrices, one at brightness 10 and one at 3, share the cape's
    output-enable time: the dimmer one's white is lit for 3/10 of the
    other's all the same, whichever is configured first."""
    start(beagle, panels(brightness=first), panels(6145, (1,), brightness=second))
    pixel(beagle.fppd, 0, 0, (255, 0, 0))
    pixel(beagle.fppd, 0, 0, (255, 0, 0), start=6145)
    light, _ = lit_frame(beagle, [(0, R1, 0, 0), (1, R1, 0, 0)])
    got = light[(0, R1, 0, 0)] / light[(1, R1, 0, 0)]
    assert abs(got - first / second) < 0.03 * first / second, f"{got:.3f} times, not {first}/{second}: {light}"


# rpi-rgb-led-matrix's InitFM6126 and InitFM6127: (latch clocks, 16 columns)
INIT = {
    1: [(12, "0111111111111111"), (13, "0000000001000000")],
    2: [(12, "1111111111001110"), (13, "1110000001100010"), (11, "0101111100000000")],
}


DONE = "RunChannelOutputThread() completed"


@pytest.mark.parametrize("panel_type", INIT, ids=["FM6126A", "FM6127"])
def test_panels_that_need_waking_get_their_registers_every_time_output_starts(beagle, panel_type):
    """An FM6126A or FM6127 panel stays dark until its config registers are
    clocked in, and forgets them when it loses power: they go out when output
    starts, and again when it starts after a stop, with each register's latch
    length and bits, for the row's whole length."""
    fppd = beagle.fppd
    fppd.settings(LogLevel_ChannelOut="debug")
    start(beagle, panels(panelType=panel_type))
    fppd.wait_for(lambda: DONE in fppd.log(), what="output to go idle")
    for _ in range(2):
        before = len(beagle.events("init"))
        fppd.command("Test Start", "1000", "RGB Single Color", "1-6144", "#FF0000")
        fppd.wait_for(lambda: len(beagle.events("init")) > before, what="the panel's init registers")
        stops = fppd.log().count(DONE)
        fppd.command("Test Stop")
        fppd.wait_for(lambda: fppd.log().count(DONE) > stops, what="output to stop")
    for _, pru, raw in beagle.events("init"):
        words = struct.unpack("<16I", bytes.fromhex(raw))
        assert pru == "1" and words[0] == len(INIT[panel_type]) | 64 << 16, words
        got = [(w & 0xFFFF, "".join(str(w >> 16 + i & 1) for i in range(16))) for w in words[1:]]
        assert got[:words[0] & 0xFFFF] == INIT[panel_type], got


def registers(event, slots=8, count=5):
    """The register words of a PWM panel's upload: [(r, g, b), ...]."""
    raw = bytes.fromhex(event[2].split()[1])[16:]
    out = []
    for i in range(count):
        words = [0, 0, 0]
        for clock in range(16):
            six = raw[(i * 16 + clock) * 6:][:6]
            assert all(b in (0, 255) for b in six) and six[:3] == six[3:], six.hex()
            for c in range(3):
                words[c] = words[c] << 1 | (six[c] & 1)
        out.append(tuple(words))
    return out


REGISTERS = 2  # PWM_COMMAND_REGISTERS


def uploads(beagle):
    return [e for e in beagle.events("cmd") if int(e[2].split()[0]) & REGISTERS]


BUILT_IN = [0x0F70, 0x6707, 0x40F7, 0x0040, 0x0008]


@pytest.mark.parametrize("words,runs", [
    (["0070", "1234", "4321", "0055"], [0x0F70, 0x1234, 0x4321, 0x0055, 0x0008]),
    (["2070", "1234", "4321", "0055", "0abc"], [0x0F70, 0x1234, 0x4321, 0x0055, 0x0ABC]),
    (["0070", "1234", "4321"], BUILT_IN),
    (["0070", "1234", "14321", "0055"], BUILT_IN),
    (None, BUILT_IN),
], ids=["4-words", "5-words", "3-words", "too-big", "none"])
def test_an_imported_register_profile_reaches_an_fm6353_panel_whole_or_not_at_all(beagle, words, runs):
    """An FM6353 panel (panel type 4) with an imported register profile gets
    that profile's words, each colour its own, with its own scan count (16
    rows) in the first; the fifth word is the built-in one if the profile has
    four. A profile with too few words or one past 16 bits is dropped and the
    built-in registers go out: a half applied one leaves the panel dark."""
    over = {}
    if words:
        green = [words[0], "0777", *words[2:]]
        over["panelRegisters"] = {"profile": "mine", "r": words, "g": green, "b": words}
    start(beagle, panels(panelType=4, **over))
    beagle.fppd.wait_for(lambda: uploads(beagle), what="the panel's registers")
    got = registers(uploads(beagle)[0])
    green = [runs[0], 0x0777, *runs[2:]] if runs != BUILT_IN else runs
    assert got == list(zip(runs, green, runs)), [[f"{w:04x}" for w in rgb] for rgb in got]


def test_an_fm6363_panel_gets_more_current_at_each_brightness_step(beagle):
    """An FM6363C panel's brightness is the current in its second register.
    Saving brightness 1 to 10 in turn while fppd runs reloads the panel each
    time, and every step up is a higher current, equal for the three colours'
    low bits; the other registers stay as they are."""
    fppd = beagle.fppd
    start(beagle, panels(panelType=3, brightness=1))
    seen = []
    for level in (1, 3, 4, 5, 8, 9, 10):
        before = len(beagle.events("run"))
        if level > 1:
            save(fppd, REL, panels_config(panels(panelType=3, brightness=level)))
            fppd.wait_for(lambda: len(beagle.events("run")) >= before + 2, timeout=15, what="the panel to be reloaded")
            fppd.wait_for(lambda: beagle.events()[-1][0] == "cmd", what="its registers")
        got = registers(uploads(beagle)[-1])
        assert got[0] == (0x0F70,) * 3 and got[2:] == [(0x4007,) * 3, (0x0040,) * 3, (0, 0, 0)], got
        current = {w & 0x3FE for w in got[1]}
        assert len(current) == 1, got
        seen += current
    assert seen == sorted(set(seen)), f"currents at brightness 1, 3, 4, 5, 8, 9, 10: {seen}"


STALLED = "the PRU stopped responding; LED panel frames are being dropped"


def test_a_pwm_panel_whose_pru_stops_is_warned_about_until_it_answers(beagle):
    """The PRU of a running PWM panel (FM6363C) stops taking commands: the
    user is told frames are being dropped, fppd goes on answering, and once
    the PRU takes commands again the warning goes and frames go out."""
    fppd = beagle.fppd
    start(beagle, panels(panelType=3))
    fppd.command("Test Start", "100", "RGB Chase", "1-6144", "FF0000-00FF00-0000FF")
    before = len(beagle.events("cmd"))
    fppd.wait_for(lambda: len(beagle.events("cmd")) > before + 5, what="frames")
    assert not any(STALLED in w for w in beagle.warnings()), beagle.warnings()
    beagle.stall()
    fppd.wait_for(lambda: any(STALLED in w for w in beagle.warnings()), what="the stopped PRU's warning")
    before = len(beagle.events("cmd"))
    beagle.stall(False)
    fppd.wait_for(lambda: not any(STALLED in w for w in beagle.warnings()), what="the warning to go")
    fppd.wait_for(lambda: len(beagle.events("cmd")) > before + 5, what="frames after the PRU came back")


def test_a_pwm_panel_whose_pru_never_answers_does_not_hold_up_fppd(beagle):
    """A PWM panel whose PRU takes nothing from the start: fppd comes up, says
    the PRU did not respond, and leaves the output out."""
    beagle.stall()
    start(beagle, panels(panelType=3))
    said = beagle.warnings()
    assert any("the PRU did not respond to the PWM panel setup" in w for w in said), said


def unknown_pin():
    cape = panel_cape()
    cape["outputs"][3]["pin"] = "P9-99"
    return cape


@pytest.mark.parametrize("cape,over,logged", [
    (unknown_pin(), {}, "output 4 uses unknown pin 'P9-99'"),
    (None, {"panels": []}, "no panels configured, nothing to output"),
    (None, {"panelHeight": 128, "panelScan": 128, "panelDataLayout": 2}, "128 scan rows, at most 64 are supported"),
    (None, {"configName": "Another"}, "Could not read panel pin configuration for Another"),
], ids=["unknown-pin", "no-panels", "too-many-rows", "no-pin-config"])
def test_a_matrix_that_cannot_run_is_reported(beagle, cape, over, logged):
    """A matrix the cape or the panels rule out: fppd runs without it, the
    user gets a warning that names the output, and the log has the reason."""
    start(beagle, {**panels(), **over}, cape=cape)
    said = beagle.warnings()
    assert any("Could not initialize output type BBShiftPanel" in w for w in said), said
    assert logged in beagle.fppd.log(), beagle.fppd.tail()


def test_a_missing_pru_program_is_warned_about(beagle):
    """The panel program isn't there to load (a firmware build that failed):
    the user is told the PRU could not be started."""
    beagle.remove_program("BBShiftPanel_prefetch.out")
    start(beagle, panels())
    assert any("BBShiftPanel: Unable to start PRU(s)" in w for w in beagle.warnings()), beagle.warnings()
