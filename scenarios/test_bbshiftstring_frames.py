"""BBShiftString (the shift register string output of the K8/K16/K32 capes) in
run.sh's container: what its PRU program would be given, and what the user is
told when a port can't run as configured.

The output is the tree's own source, built by bbsim.py, with bbsim.cpp for
the PRU's side. Each port's bytes are read back out of the bit planes. What
the firmware makes of them is test_am62x_strings.py's, on a board.

Coverage, not red checks: no fix is behind these tests except where a
docstring names one.
"""

import struct
import time

import pytest

from badoutput import light
from bbcape import pixel_output, strings_config
from bbsim import beagle, string_cape  # noqa: F401 -- beagle is a fixture

VALUES = [1, 2, 4, 8, 16, 32, 64, 128, 255, 170, 85, 51]
PIXELS = 4
CHANNELS = PIXELS * 3


def port(number, protocol="ws2811", start=0, pixels=PIXELS, **over):
    return {**pixel_output(number, pixels, start), "protocol": protocol, **over}


def ports(count, used):
    """`count` ports in order, those not in `used` with no pixels."""
    return [used.get(n) or port(n, pixels=0) for n in range(count)]


def start(beagle, outputs, cape=None, **over):
    beagle.cape(strings=cape or string_cape())
    cfg = strings_config("BBShiftString", "TestStrings", outputs)
    cfg["channelOutputs"][0].update(over)
    beagle.fppd.write("config/co-pixelStrings.json", cfg)
    beagle.start()


def light_values(fppd, first=1):
    for i, v in enumerate(VALUES):
        light(fppd, first + i, first + i, v)


def sent(beagle, expected, **kw):
    """Wait for a frame that is exactly `expected`, {(pin, stage): bytes}."""
    seen = []

    def there():
        seen[:] = beagle.string_frame(**kw)
        return seen[0] == expected
    try:
        beagle.fppd.wait_for(there, timeout=15, what="the pixels to reach the frame")
    except TimeoutError:
        show = {k: v.hex() for k, v in seen[0].items()} if seen else None
        raise AssertionError(f"sent {show}\nnot {({k: v.hex() for k, v in expected.items()})}") from None
    return seen


def wide(values):
    return b"".join(bytes([v, v]) for v in values)


@pytest.mark.parametrize("depth", [8, 16])
def test_each_port_is_sent_its_own_pixels(beagle, depth):
    """Ports at both ends of a 64 or a 128 port cape and one in the middle,
    the last with a 16 bit protocol: each one's bytes come out of its own
    data pin and shift stage, every other port is sent nothing, and a 16 deep
    chain runs the 16 deep program. A 16 bit port is sent two bytes a
    channel, the high one first."""
    count = 8 * depth
    used = {0: port(0), 43: port(43, start=3, pixels=3), count - 1: port(count - 1, "ucs8903")}
    start(beagle, ports(count, used), cape=string_cape(count, stringsPerPin=depth))
    program = "BBShiftString_pru1" + ("_16" if depth == 16 else "") + ".out"
    assert beagle.events("run") == [["run", "1", program]]
    light_values(beagle.fppd)
    _, length, _ = sent(beagle, {
        (0, 0): bytes(VALUES).ljust(2 * CHANNELS, b"\0"),
        (43 % 8, 43 // 8): bytes(VALUES[3:]).ljust(2 * CHANNELS, b"\0"),
        (7, depth - 1): wide(VALUES)}, depth=depth)
    assert length == 2 * CHANNELS


def timing(dram):
    """T0H, T1H and the bit cell the PRU is given, in ns: 4 ns cycles, less
    the 5 the firmware spends getting there."""
    t0, t1, cell, magic = struct.unpack_from("<4I", dram, 16)
    assert magic == 0xA5A5A5A5, hex(magic)
    return [(c + 5) * 4 for c in (t0, t1, cell)]


@pytest.mark.parametrize("protocols,ns,odd", [
    (["ws2811", "ws2811", "ucs1903"], [320, 748, 1120], "3"),
    (["ucs1903", "ws2811", "ucs1903", "tm1803"], [500, 2000, 2500], "2, 4"),
    (["ucs1903", "ucs1903"], [500, 2000, 2500], None),
], ids=["one-slow", "mostly-slow", "all-slow"])
def test_ports_whose_protocol_needs_another_bit_timing_are_named(beagle, protocols, ns, odd):
    """All ports of a controller share one bit timing. It is the one most of
    the ports with pixels want, whatever an unused port says, and the user is
    told which ports want another and won't work: a pixel sent the wrong bit
    lengths shows garbage. Ports that agree on a slow protocol get its timing
    and no warning."""
    used = {n: port(n, p) for n, p in enumerate(protocols)}
    used[7] = port(7, "gw6205", pixels=0)
    start(beagle, ports(8, used))
    light(beagle.fppd, 1, 12, 9)
    _, _, dram = beagle.string_frame()
    assert timing(dram) == ns
    said = [w for w in beagle.warnings() if "timing differs" in w]
    if odd:
        assert len(said) == 1 and f"port(s) {odd} use" in said[0], beagle.warnings()
    else:
        assert not said, said


FALCON_V4 = 16  # differentialType: one Falcon V4 receiver
FALCON_V5 = 10


def masks(dram):
    """The ports the PRU raises and the ones it lowers at the start of a bit:
    two sets of (pin, stage)."""
    raw = dram[32:48]
    return [{(pin, stage) for stage in range(8) for pin in range(8) if half[stage] >> pin & 1}
            for half in (raw[:8], raw[8:])]


@pytest.mark.parametrize("wired,protocol,why", [
    (0, "ws2811", "its first port is inverted"),
    (None, "tm1814", "port 3 uses an inverted protocol"),
], ids=["wiring", "protocol"])
def test_smart_receivers_on_an_inverted_line_are_turned_off_and_reported(beagle, wired, protocol, why):
    """Falcon receivers can't read an inverted line. A chain of four ports
    whose first is wired inverted, or one of whose ports has an inverted
    protocol (TM1814), runs without receivers: the user is told which port
    and why, and no receiver packet is made. The chain on ports 5 to 8 keeps
    its receivers."""
    cape = string_cape()
    if wired is not None:
        cape["outputs"][wired]["inverted"] = True
    used = {n: port(n) for n in range(8)}
    used[2] = port(2, protocol)
    for n in (0, 4):
        used[n]["differentialType"] = FALCON_V4
    start(beagle, ports(8, used), cape=cape)
    said = [w for w in beagle.warnings() if "smart receivers on port" in w]
    assert said == [f"BBShiftString: smart receivers on port 1 disabled, {why}"], beagle.warnings()
    assert len({e[2] for e in beagle.events("v5") if '"config"' in e[2]}) == 1, beagle.events("v5")


def test_a_short_inverted_port_idles_high_to_the_end_of_the_frame(beagle):
    """Port 2's pair is wired backwards on this cape and is shorter than
    port 1: it is sent its bytes inverted, then ones to the end of the frame
    (its idle level, where zeros would be bits to the pixels), and it is in
    the set of lines the PRU drives low first, port 1 in the other."""
    cape = string_cape()
    cape["outputs"][1]["inverted"] = True
    start(beagle, ports(8, {0: port(0), 1: port(1, pixels=1)}), cape=cape)
    light_values(beagle.fppd)
    inverted = bytes(v ^ 0xFF for v in VALUES[:3]).ljust(CHANNELS, b"\xff")
    _, _, dram = sent(beagle, {(0, 0): bytes(VALUES), (1, 0): inverted})
    high, low = masks(dram)
    assert low == {(1, 0)} and (0, 0) in high and (1, 0) not in high, (high, low)


def test_falcon_v5_receivers_on_a_cape_that_cannot_listen_get_config_packets_only(beagle):
    """Falcon V5 receivers on a cape with no listener: they are run as V4,
    sent their config packet and never queried. The packets ride behind the
    pixels of some frames; the pixels of every frame, before and after one,
    are where they belong."""
    used = {n: port(n) for n in range(4)}
    used[0]["differentialType"] = FALCON_V5
    start(beagle, ports(8, used))
    light_values(beagle.fppd)
    pixels = {(n, 0): bytes(VALUES) for n in range(4)}
    lengths = set()

    def both():
        frame, length, _ = beagle.string_frame()
        if {k: v[:CHANNELS] for k, v in frame.items()} == pixels:
            lengths.add(length)
        else:
            assert not lengths, f"the pixels moved: {({k: v.hex() for k, v in frame.items()})}"
        return lengths == {CHANNELS, CHANNELS + 57}
    beagle.fppd.wait_for(both, timeout=30, interval=0, what="frames with and without a config packet")
    kinds = " ".join(e[2] for e in beagle.events("v5"))
    assert '"config"' in kinds and '"query"' not in kinds, kinds


def pin_names():
    cape = string_cape()
    del cape["driver"]
    for i, o in enumerate(cape["outputs"]):
        o["pin"] = f"P8-{i + 10}"
    return cape


def test_a_cape_made_for_another_driver_is_named_as_the_reason(beagle):
    """A cape whose string config names header pins is a BBB48String cape: the
    output is refused, and the warning says which type it needs."""
    start(beagle, [port(0)], cape=pin_names())
    said = beagle.warnings()
    assert any("TestStrings needs the BBB48String output type" in w for w in said), said


def test_a_cape_without_the_configured_strings_is_reported(beagle):
    """The strings were set up for a cape that isn't the one plugged in: fppd
    runs, a warning names the output, and the log has the cape."""
    start(beagle, [port(0)], subType="Another")
    said = beagle.warnings()
    assert any("Could not initialize output type BBShiftString" in w for w in said), said
    assert "Could not read pin configuration for Another" in beagle.fppd.log(), beagle.fppd.tail()


def bad_stage():
    cape = string_cape()
    cape["outputs"][1]["index"] = 8
    return cape


def bad_pru():
    cape = string_cape()
    cape["outputs"][1]["pru"] = 2
    return cape


@pytest.mark.parametrize("cape,says", [
    (string_cape(1), "output 2 is past the end of the cape's pinout"),
    (bad_stage(), "output 1 shift stage index out of range"),
    (bad_pru(), "output 1 names an invalid pru"),
    (string_cape(1, stringsPerPin=12), "unsupported stringsPerPin, falling back to 8"),
], ids=["past-the-cape", "stage", "pru", "strings-per-pin"])
def test_a_port_the_cape_cannot_drive_is_reported_and_the_rest_run(beagle, cape, says):
    """Port 2 has no place on the cape: the user is told, and port 1 is sent
    its pixels, port 2's going nowhere."""
    start(beagle, [port(0), port(1)], cape=cape)
    assert any(says in w for w in beagle.warnings()), beagle.warnings()
    light_values(beagle.fppd)
    sent(beagle, {(0, 0): bytes(VALUES)})


def test_a_missing_pru_program_is_warned_about(beagle):
    """The string program isn't there to load (a firmware build that failed):
    the user is told the PRU could not be started."""
    beagle.remove_program("BBShiftString_pru1.out")
    start(beagle, [port(0)])
    assert any("BBShiftString: Unable to start PRU1" in w for w in beagle.warnings()), beagle.warnings()


@pytest.mark.parametrize("pixels", [PIXELS, 1000])
def test_strings_recover_from_a_pru_that_stopped_for_a_while(beagle, pixels):
    """The PRU stops in the middle of a show for a second and comes back: the
    frames after it start on their first byte. Four pixels fit in the memory
    fppd and the PRU share, and there fppd gives up on the frame the PRU
    never took and starts over; 1000 don't, so the PRU is caught part way
    through a frame and reads on from there."""
    fppd = beagle.fppd
    fppd.settings(LogLevel_ChannelOut="info")
    start(beagle, [port(0, pixels=pixels)])
    light(fppd, 1, 3 * pixels, 7)
    light_values(fppd)
    whole = {(0, 0): bytes(VALUES).ljust(3 * pixels, b"\x07")}
    sent(beagle, whole)
    beagle.stall()
    time.sleep(1)
    assert ("resynchronizing the ring" in fppd.log()) == (pixels == PIXELS), fppd.tail()
    beagle.stall(False)
    sent(beagle, whole)
    for _ in range(5):
        assert beagle.string_frame()[0] == whole, "a frame after the recovery is out of place"
