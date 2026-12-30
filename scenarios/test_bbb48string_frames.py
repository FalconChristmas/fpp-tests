"""BBB48String (the string output of capes that drive each port from a header
pin of its own) in run.sh's container: what its PRU program would be given,
and what the user is told when a port can't run as configured.

The output is the tree's own source, built by bbsim.py, with bbsim.cpp for
the PRU's side and TI's compiler. What the program makes of a frame is
test_am335x_pru.py's and test_am62x_bbb48string.py's, on a board.

Coverage, not red checks: no fix is behind these tests except where a
docstring names one.
"""

import pytest

from bbcape import strings_config
from bbsim import beagle  # noqa: F401 -- a fixture
from test_bbshiftstring_frames import CHANNELS, FALCON_V4, FALCON_V5, VALUES, light_values, port

SCRIPT = "compileWS2811x.sh"
PINS = ["P2-02", "P2-04", "P2-06", "P2-08", "P2-20", "P1-20", "P2-24", "P2-33"]


def pin_cape(name="TestStrings"):
    return {"name": name, "longName": name, "driver": "BBB48String", "numSerial": 0,
            "outputs": [{"pin": p} for p in PINS]}


def start(beagle, outputs, cape=None, **over):
    beagle.cape(strings=cape or pin_cape())
    cfg = strings_config("BBB48String", "TestStrings", outputs)
    cfg["channelOutputs"][0].update(over)
    beagle.fppd.write("config/co-pixelStrings.json", cfg)
    beagle.start()


def strings(beagle):
    """The next frame as a string of bytes per output of the program. The
    program reads the start of it from PRU memory, so that has to be the
    same bytes."""
    lanes = int(beagle.compiled(SCRIPT)["-DOUTPUTS"])
    data, dram = beagle.frame(lanes)
    assert dram[512:512 + len(data)] == data, "PRU memory has another frame than the DDR"
    return [data[n::lanes] for n in range(lanes)]


def sent(beagle, expected):
    seen = []

    def there():
        seen[:] = strings(beagle)
        return [s[:CHANNELS] for s in seen] == expected
    try:
        beagle.fppd.wait_for(there, timeout=15, what="the pixels to reach the frame")
    except TimeoutError:
        raise AssertionError(f"sent {[s.hex() for s in seen]}\nnot {[s.hex() for s in expected]}") from None
    return seen


OFF = bytes(CHANNELS)


def test_each_port_is_sent_its_own_pixels_as_8_bit_ws2811(beagle):
    """Ports 1 to 3 with a ws2811, a 16 bit (UCS8903) and an inverted (TM1814)
    protocol, and port 5 shorter than those: this cape can only do the first,
    so the user is told ports 2 and 3 are driven as if they were that, and
    every port is sent its own pixels, a byte a channel, not inverted and
    with nothing ahead of them."""
    start(beagle, [port(0), port(1, "ucs8903"), port(2, "tm1814"), port(3, pixels=0), port(4, start=3, pixels=2)])
    said = beagle.warnings()
    for what in ("16 bit protocols are not supported on this cape, output 2",
                 "inverted protocols are not supported on this cape, output 3"):
        assert any(what in w for w in said), said
    light_values(beagle.fppd)
    sent(beagle, [bytes(VALUES)] * 3 + [bytes(VALUES[3:9]).ljust(CHANNELS, b"\0")])


def test_eight_ports_are_told_apart(beagle):
    """Eight ports, each starting a channel after the one before: each is
    sent its own run of the channels. Eight together are laid out by a faster
    path than the ports of the test above."""
    start(beagle, [port(n, start=n, pixels=3) for n in range(8)])
    light_values(beagle.fppd)
    values = bytes(VALUES) + bytes(8)
    sent(beagle, [values[n:n + 9] for n in range(8)])


def test_falcon_receivers_are_sent_a_config_packet_behind_the_pixels(beagle):
    """Falcon V5 receivers on ports 1 to 4: this output can't listen, so they
    are sent their config packet, on port 1 alone, behind the pixels of one
    frame in twelve, and are never queried."""
    outputs = [port(n) for n in range(4)]
    outputs[0]["differentialType"] = FALCON_V5
    start(beagle, outputs)
    light_values(beagle.fppd)
    sent(beagle, [bytes(VALUES)] * 4)
    seen = []

    def packet():
        seen[:] = strings(beagle)
        assert [s[:CHANNELS] for s in seen] == [bytes(VALUES)] * 4, [s.hex() for s in seen]
        return len(seen[0]) == CHANNELS + 57
    beagle.fppd.wait_for(packet, timeout=30, interval=0, what="a frame with a config packet")
    # bbsim.cpp's packet is 57 times 0x55, and the wire takes its bits in the other order
    assert [s[CHANNELS:] for s in seen] == [b"\xaa" * 57] + [bytes(57)] * 3, [s.hex() for s in seen]
    kinds = " ".join(e[2] for e in beagle.events("v5"))
    assert '"config"' in kinds and '"query"' not in kinds, kinds


def test_falcon_receivers_on_an_inverted_port_are_refused_and_reported(beagle):
    """Port 1's line is wired inverted: its receivers can't read it, so the
    user is told, no packet is made, and the pixels go on being sent."""
    cape = pin_cape()
    cape["outputs"][0]["inverted"] = True
    outputs = [port(n) for n in range(4)]
    outputs[0]["differentialType"] = FALCON_V4
    start(beagle, outputs, cape=cape)
    assert any("Falcon smart receivers are not supported on inverted output 1" in w for w in beagle.warnings()), \
        beagle.warnings()
    light_values(beagle.fppd)
    sent(beagle, [bytes(v ^ 0xFF for v in VALUES)] + [bytes(VALUES)] * 3)
    assert not beagle.events("v5"), beagle.events("v5")


@pytest.mark.parametrize("version,says", [("3.x", None), ("2.x", "TestStrings-v2"), ("1.x", "TestStrings")])
def test_the_pinout_version_picks_the_capes_pins(beagle, version, says):
    """A cape with pins for version 3 only: the strings run with Pinout
    Version 3.x, and with another one the warning names the pins it looked
    for."""
    cape = pin_cape("TestStrings-v3")
    beagle.cape(strings=cape)
    cfg = strings_config("BBB48String", "TestStrings", [port(0)])
    cfg["channelOutputs"][0]["pinoutVersion"] = version
    beagle.fppd.write("config/co-pixelStrings.json", cfg)
    beagle.start()
    said = [w for w in beagle.warnings() if "Could not read pin configuration" in w]
    if says:
        assert said == [f"BBB48String: Could not read pin configuration for {says}"], beagle.warnings()
    else:
        assert not said, said
        light_values(beagle.fppd)
        sent(beagle, [bytes(VALUES)] + [OFF] * 3)


def test_a_program_that_does_not_build_is_warned_about(beagle):
    """The string program can't be built for this config: the user is told
    that, not that a reboot might help."""
    beagle.no_compiler()
    start(beagle, [port(0)])
    said = beagle.warnings()
    assert any("PRU firmware failed to build for this configuration" in w for w in said), said


def test_a_port_past_the_cape_is_reported_and_the_rest_run(beagle):
    """A config with more ports than the cape has pins: the user is told which
    one, and port 1 is sent its pixels."""
    cape = pin_cape()
    cape["outputs"] = cape["outputs"][:1]
    start(beagle, [port(0), port(1)], cape=cape)
    assert any("output 2 is past the end of the cape's pinout" in w for w in beagle.warnings()), beagle.warnings()
    light_values(beagle.fppd)
    assert sent(beagle, [bytes(VALUES)] + [OFF] * (len(strings(beagle)) - 1))
