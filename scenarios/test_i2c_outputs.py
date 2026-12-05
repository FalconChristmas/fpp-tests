"""The I2C channel outputs (PCA9685, MCP23017, PCF8574) on a fake I2C bus
(fakei2c.c, i2cbus.py): what they write to the chips.

The bus answers for /dev/i2c-N whether or not the machine has one, so these
run in Docker as well as under run-local.sh on a device (where every
/dev/i2c-N is /dev/null and the fake answers instead of the cape's chips).
"""

import os
import time
import urllib.error

import pytest

from i2cbus import Bus

PCA = 0x40
MCP = 0x20
PCF = 0x21


def other_output(o):
    return {"channelOutputs": [o]}


def pca9685(ports=2, start=1, frequency=50, asUsec=1, port_overrides=None, **kw):
    cfg = {"type": "PCA9685", "enabled": 1, "startChannel": start,
           "channelCount": ports * 2, "device": "i2c-1", "deviceID": PCA,
           "frequency": frequency, "asUsec": asUsec,
           "ports": [{"description": f"servo{x + 1}", "min": 1000, "center": 1500, "max": 2000,
                      "dataType": 0, "zeroBehavior": 0} for x in range(ports)]}
    if port_overrides:
        for i, o in port_overrides.items():
            cfg["ports"][i].update(o)
    cfg.update(kw)
    return cfg


def pca9685_led(ports=2, start=1, **kw):
    cfg = {"type": "PCA9685", "enabled": 1, "startChannel": start,
           "channelCount": ports, "device": "i2c-1", "deviceID": PCA,
           "frequency": 1000, "asUsec": 1,
           "ports": [{"description": f"led{x + 1}", "min": 0, "center": 0, "max": 0,
                      "type": "LED", "gamma": 1.0, "brightness": 100,
                      "is16bit": 0, "reverse": 0} for x in range(ports)]}
    if "port_overrides" in kw:
        for i, o in kw.pop("port_overrides").items():
            cfg["ports"][i].update(o)
    cfg.update(kw)
    return cfg


def single(fppd, channels, color="#FF0000"):
    """Light just `channels` ("41-41"), through the channel tester."""
    fppd.command("Test Start", "1000", "RGB Single Color", channels, color)


def mode1_writes(bus):
    return [d[0] for _, _, reg, d in bus.writes(PCA) if reg == 0x00]


def test_a_pca9685_whose_mode1_read_fails_never_turns_on_its_external_clock(fppd):
    """When reading MODE1 fails, the PCA9685 output still never writes
    MODE1 with EXTCLK (bit 6) set -- it has no external clock configured,
    and the chip only clears that bit on a power cycle.

    Regression: d641c3d6a. Init, StartingOutput and StoppingOutput updated
    MODE1 read-modify-write; a failed read is -1, which as a register value
    has every bit set, so one bus error at startup wrote 0x7F (sleep +
    EXTCLK) and left the board with its oscillator off until it was
    unplugged.
    """
    bus = Bus(fppd, [PCA], fail=[(PCA, 0x00)])
    fppd.write("config/co-other.json", other_output(pca9685()))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    single(fppd, "1-4")
    fppd.wait_for(lambda: any(r == 0x06 for _, _, r, _ in bus.writes(PCA)), what="a frame sent")
    fppd.command("Test Stop")
    m = mode1_writes(bus)
    assert m, bus.writes(PCA)
    assert not [v for v in m if v & 0x40], f"MODE1 written with EXTCLK: {[hex(v) for v in m]}"


def test_a_pca9685_with_more_ports_than_the_chip_writes_only_its_16(fppd):
    """A PCA9685 config with 20 ports (the chip has 16) sends frames to
    LED0..LED15 only, never on into the registers past LED15_OFF_H (0x45).

    Regression: d641c3d6a. The port count came from the JSON: 20 ports
    indexed past the 16-entry port array and the 32-entry data array, and
    each frame went out as 80 bytes from LED0, over the chip's reserved
    registers.

    Also d5806e148: d641c3d6a's FPPD_MAX_CHANNELS reached PCA9685.cpp only
    through the precompiled header, so without it (--nopch, distributed
    builds) the output didn't build.
    """
    bus = Bus(fppd, [PCA])
    fppd.write("config/co-other.json", other_output(pca9685(ports=20)))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    single(fppd, "1-40")
    fppd.wait_for(lambda: any(r == 0x06 for _, _, r, _ in bus.writes(PCA)), what="a frame sent")
    fppd.command("Test Stop")
    frames = [(r, d) for _, _, r, d in bus.writes(PCA) if r == 0x06]
    past = [len(d) for r, d in frames if r + len(d) - 1 > 0x45]
    assert not past, f"frames of {sorted(set(past))} bytes from LED0 run past LED15"


def test_a_16_port_pca9685_frame_reaches_all_16_ports(fppd):
    """A PCA9685 with all 16 ports gets each frame as one 64-byte write from
    LED0, so ports 9 to 16 get their pulse too.

    Regression: 152adce7f. Frames went out through the SMBus block write,
    which carries at most 32 bytes: ports 9 to 16 were never written."""
    bus = Bus(fppd, [PCA])
    fppd.write("config/co-other.json", other_output(pca9685(ports=16)))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    single(fppd, "1-32")
    # Not just any frame: one sent before the test pattern took hold is all
    # zeros, and a slow (TSan) run stopped on that.
    fppd.wait_for(lambda: servo_value(bus, PCA, 15) > 0, what="a frame with port 16's pulse")
    fppd.command("Test Stop")
    sizes = sorted({len(d) for _, _, r, d in bus.writes(PCA) if r == 0x06})
    assert sizes == [64], f"frames from LED0 of {sizes} bytes"


def servo_value(bus, addr, port):
    """Port's (0-based) OFF count as the chip at addr last got it."""
    regs = bus.registers(addr)
    base = 0x06 + 4 * port
    return regs.get(base + 2, 0) | (regs.get(base + 3, 0) << 8)


def test_servo_position_outlives_the_other_pca9685(fppd):
    """With two PCA9685 boards, each registers Servo Position and the
    later one (in channeloutputs.json, read after co-other.json) holds it.
    Disabling the other board leaves Servo Position working on this one.

    Regression: 730bd227c. An output's destructor removed the command by
    name, so taking away the board whose registration had been replaced
    unregistered the one that was still there, until fppd restarted.
    """
    PCA2 = PCA + 1
    bus = Bus(fppd, [PCA, PCA2])
    second = dict(pca9685(start=5), deviceID=PCA2)
    fppd.write("config/co-other.json", other_output(pca9685()))
    fppd.write("config/channeloutputs.json", other_output(second))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)

    def move(position, was):
        fppd.command("Servo Position", "1", str(position))
        return fppd.wait_for(lambda: servo_value(bus, PCA2, 0) != was and servo_value(bus, PCA2, 0),
                             what=f"servo 1 on the second board at {position}%")

    full = move(100, servo_value(bus, PCA2, 0))
    zero = move(0, full)
    assert full > zero, (full, zero)

    # Disable the first board, as unticking it on the Other outputs page
    # and saving does; its output is stopped (MODE1 sleep) and deleted.
    writes = len(mode1_writes(bus))
    tmp = fppd.write("config/co-other.json.new", other_output(dict(pca9685(), enabled=0)))
    os.replace(tmp, os.path.join(fppd.media, "config", "co-other.json"))
    fppd.wait_for(lambda: len(mode1_writes(bus)) > writes, timeout=15,
                  what="the first board's output to stop")
    time.sleep(1)
    names = [c.get("name") for c in fppd.get("/commands")]
    assert "Servo Position" in names, "Servo Position is gone with the second board still there"
    try:
        assert move(100, zero) == full
    except urllib.error.HTTPError as e:
        pytest.fail(f"Servo Position failed: {e.code} {e.body}")


def test_an_mcp23017_with_more_channels_than_pins_drives_only_its_16(fppd):
    """An MCP23017 configured for 48 channels drives its 16 pins from the
    first 16; channel 41 lights no pin.

    Regression: 5714a8b21. SendData shifted a bit per channel with no
    limit: past 40 channels the shift count passed an int's width, and the
    count wraps (mod 32 on both ARM and x86), so channel 41 set GPIOB bit
    0 -- channel 9's pin.
    """
    bus = Bus(fppd, [MCP])
    fppd.write("config/co-other.json", other_output(
        {"type": "MCP23017", "enabled": 1, "startChannel": 1, "channelCount": 48,
         "deviceID": MCP}))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    gpio = lambda: (bus.registers(MCP).get(0x12), bus.registers(MCP).get(0x13))
    # the control: channel 9 is GPIOB pin 0
    single(fppd, "9-9")
    fppd.wait_for(lambda: gpio() == (0, 1), what="channel 9 on GPIOB pin 0")
    single(fppd, "41-41")
    time.sleep(1)
    assert gpio() == (0, 0), f"channel 41 alone set GPIOA/GPIOB to {gpio()}"
    fppd.command("Test Stop")


def test_a_pcf8574_with_more_channels_than_pins_drives_only_its_8(fppd):
    """A PCF8574 configured for 16 channels drives its 8 pins from the first
    8 (pin 7 is channel 1 in the default pin order).

    Feature: 0b240b0c8 (the PCF8574 output added).
    Regression: 2c55c695d. SendData indexed the 8-entry port array by
    channel: 16 channels read past it on every frame and could write a
    byte past the object. The pins came out right all the same, so it is
    the ASan build that goes red here (a heap-buffer-overflow).
    """
    bus = Bus(fppd, [PCF])
    fppd.write("config/co-other.json", other_output(
        {"type": "PCF8574", "enabled": 1, "startChannel": 1, "channelCount": 16,
         "device": "i2c-1", "deviceID": PCF, "pinOrderingInvert": 0, "relayNumbering": 0}))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    latched = lambda: bus.registers(PCF).get(None)
    single(fppd, "1-1")
    fppd.wait_for(lambda: latched() == 0x80, what="channel 1 on pin 7")
    single(fppd, "9-16")
    fppd.wait_for(lambda: latched() == 0x00, what="channels 9-16 lighting no pin")
    fppd.command("Test Stop")


def test_an_active_low_pcf8574_relay_board_is_switched_off_at_startup(fppd):
    """An active-low 8-relay board (8 channels, every pin inverted) whose
    chip holds 0x00 - every relay on, as a previous run can leave it - is
    switched off (0xFF) as soon as fppd starts, with nothing playing.

    Regression: fpp 3d8da05b1. The output assumed the chip already held
    0xFF and only wrote a byte that differed; with every pin inverted
    "all off" is 0xFF, so nothing was ever written and the relays stayed
    as the last run left them until a sequence changed a pin.
    """
    bus = Bus(fppd, [PCF])
    fppd.write("config/co-other.json", other_output(
        {"type": "PCF8574", "enabled": 1, "startChannel": 1, "channelCount": 8,
         "device": "i2c-1", "deviceID": PCF, "pinOrderingInvert": 0, "relayNumbering": 0,
         "ports": [{"invert": 1, "pinMode": 0} for _ in range(8)]}))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    latched = lambda: bus.registers(PCF).get(None)
    fppd.wait_for(lambda: latched() == 0xFF, timeout=10, what="the relays switched off (0xFF) at startup")
    single(fppd, "3-3")
    fppd.wait_for(lambda: latched() == 0xDF, what="channel 3 pulling pin 5 low")
    fppd.command("Test Stop")
    fppd.wait_for(lambda: latched() == 0xFF, what="all relays off again")


def led_value(bus, addr, port):
    """LED port's OFF count as the chip at addr last got it."""
    regs = bus.registers(addr)
    base = 0x06 + 4 * port
    return regs.get(base + 2, 0) | (regs.get(base + 3, 0) << 8)


def test_pca9685_led_ports_map_values_gamma_brightness_and_reverse(fppd):
    """PCA9685 LED ports map 8-bit channel values through gamma/brightness,
    support reverse, and 16-bit LED input."""
    from fseq import write_fseq
    from show import playlist

    bus = Bus(fppd, [PCA])
    cfg = pca9685_led(ports=4, start=1, port_overrides={
        0: {"gamma": 1.0, "brightness": 100, "reverse": 0, "is16bit": 0},
        1: {"gamma": 1.0, "brightness": 50, "reverse": 0, "is16bit": 0},
        2: {"gamma": 1.0, "brightness": 100, "reverse": 1, "is16bit": 0},
        3: {"gamma": 1.0, "brightness": 100, "reverse": 0, "is16bit": 1},
    })
    # 4 ports: 1+1+1+2 channels = 5 channels
    cfg["channelCount"] = 5
    fppd.write("config/co-other.json", other_output(cfg))
    fppd.settings(DisableFakeNetworkBridges="1")

    on = bytearray(512)
    on[0:5] = bytes([255, 255, 255, 255, 255])
    off = bytearray(512)
    write_fseq(os.path.join(fppd.media, "sequences", "on.fseq"), [bytes(on)] * 200, step_ms=50)
    write_fseq(os.path.join(fppd.media, "sequences", "off.fseq"), [bytes(off)] * 200, step_ms=50)
    fppd.write("playlists/On.json", playlist("On", [{"type": "both", "enabled": 1, "playOnce": 0,
                                                    "sequenceName": "on.fseq", "mediaName": "",
                                                    "duration": 10}]))
    fppd.write("playlists/Off.json", playlist("Off", [{"type": "both", "enabled": 1, "playOnce": 0,
                                                      "sequenceName": "off.fseq", "mediaName": "",
                                                      "duration": 10}]))
    bus.start(fppd)

    fppd.command("Start Playlist", "On", "false", "false")
    fppd.wait_for(lambda: led_value(bus, PCA, 0) == 4095, what="LED port 0 full on")
    p0 = led_value(bus, PCA, 0)
    p1 = led_value(bus, PCA, 1)
    p2 = led_value(bus, PCA, 2)
    p3 = led_value(bus, PCA, 3)
    assert p0 == 4095, p0
    assert 2000 <= p1 <= 2100, f"50% brightness gave {p1}"
    # reverse + full input = 0
    assert p2 == 0, f"reversed full-on gave {p2}"
    # 16-bit: channels 4,5 = 255,255 => 0xFFFF
    assert p3 == 4095, f"16-bit LED full on gave {p3}"

    # Zero input: reverse port should go full on.
    fppd.command("Start Playlist", "Off", "false", "false")
    fppd.wait_for(lambda: led_value(bus, PCA, 0) == 0, what="LED ports off")
    time.sleep(0.3)
    assert led_value(bus, PCA, 2) == 4095, f"reversed zero gave {led_value(bus, PCA, 2)}"
    fppd.command("Stop Now")


def test_pca9685_servo_data_types_and_zero_behaviors(fppd):
    """PCA9685 servo ports honor dataType/zeroBehavior/reverse/16-bit modes."""
    from fseq import write_fseq
    from show import playlist

    bus = Bus(fppd, [PCA])
    cfg = pca9685(ports=6, start=1, port_overrides={
        0: {"dataType": 0, "zeroBehavior": 2, "is16bit": 0, "reverse": 0},  # scaled 8-bit, center on zero
        1: {"dataType": 1, "zeroBehavior": 0, "is16bit": 0, "reverse": 1},  # scaled 8-bit reversed, hold
        2: {"dataType": 2, "zeroBehavior": 3, "is16bit": 1, "reverse": 0},  # scaled 16-bit, off on zero
        3: {"dataType": 3, "zeroBehavior": 1, "is16bit": 1, "reverse": 1},  # scaled 16-bit reversed, normal->min
        4: {"dataType": 4, "zeroBehavior": 0, "is16bit": 0, "reverse": 0},  # absolute 8-bit, hold
        5: {"dataType": 5, "zeroBehavior": 3, "is16bit": 1, "reverse": 0},  # absolute 16-bit, off
    })
    # channel counts: 1,1,2,2,1,2 = 9
    cfg["channelCount"] = 9
    fppd.write("config/co-other.json", other_output(cfg))
    fppd.settings(DisableFakeNetworkBridges="1")
    # 9 channels at full value (255 or 0xFFFF for 16-bit pairs).
    frame = bytearray(512)
    # port 0 (ch1): 255
    frame[0] = 255
    # port 1 (ch2): 255
    frame[1] = 255
    # port 2 (ch3-4, 16-bit): 0xFFFF
    frame[2] = 0xFF
    frame[3] = 0xFF
    # port 3 (ch5-6, 16-bit): 0xFFFF
    frame[4] = 0xFF
    frame[5] = 0xFF
    # port 4 (ch7): 255
    frame[6] = 255
    # port 5 (ch8-9, 16-bit): 0xFFFF
    frame[7] = 0xFF
    frame[8] = 0xFF
    write_fseq(os.path.join(fppd.media, "sequences", "on.fseq"), [bytes(frame)] * 200, step_ms=50)
    zero = bytearray(512)
    write_fseq(os.path.join(fppd.media, "sequences", "off.fseq"), [bytes(zero)] * 200, step_ms=50)
    fppd.write("playlists/On.json", playlist("On", [{"type": "both", "enabled": 1, "playOnce": 0,
                                                    "sequenceName": "on.fseq", "mediaName": "",
                                                    "duration": 10}]))
    fppd.write("playlists/Off.json", playlist("Off", [{"type": "both", "enabled": 1, "playOnce": 0,
                                                      "sequenceName": "off.fseq", "mediaName": "",
                                                      "duration": 10}]))
    bus.start(fppd)

    fppd.command("Start Playlist", "On", "false", "false")
    fppd.wait_for(lambda: servo_value(bus, PCA, 0) > 0, what="initial servo frame")
    vals_full = [servo_value(bus, PCA, i) for i in range(6)]
    assert all(v > 0 for v in vals_full), vals_full

    fppd.command("Start Playlist", "Off", "false", "false")
    fppd.wait_for(lambda: servo_value(bus, PCA, 2) == 0, what="zero behavior applied")
    time.sleep(0.5)
    vals_zero = [servo_value(bus, PCA, i) for i in range(6)]
    # port 0: center on zero
    assert vals_zero[0] > 0, vals_zero
    # port 1: hold previous (reversed scaled 8-bit)
    assert vals_zero[1] == vals_full[1], (vals_full[1], vals_zero[1])
    # port 2: off on zero
    assert vals_zero[2] == 0, vals_zero[2]
    # port 3: reversed scaled 16-bit, zeroBehavior normal->min => min position.
    # Reversed + MIN drives the max pulse (opposite end from the full-on value).
    assert vals_zero[3] > vals_full[3], (vals_full[3], vals_zero[3])
    # port 4: absolute 8-bit, hold on zero
    assert vals_zero[4] == vals_full[4], (vals_full[4], vals_zero[4])
    # port 5: off on zero
    assert vals_zero[5] == 0, vals_zero[5]
    fppd.command("Stop Now")


def test_pca9685_servo_position_command_errors_and_16bit(fppd):
    """Servo Position command validates args, handles 16-bit/reverse ports, and reports errors."""
    bus = Bus(fppd, [PCA])
    cfg = pca9685(ports=3, start=1, port_overrides={
        0: {"dataType": 0, "is16bit": 0, "reverse": 0, "zeroBehavior": 0},
        1: {"dataType": 2, "is16bit": 1, "reverse": 0, "zeroBehavior": 0},
        2: {"dataType": 1, "is16bit": 0, "reverse": 1, "zeroBehavior": 0},
    })
    cfg["channelCount"] = 4  # 1+2+1
    fppd.write("config/co-other.json", other_output(cfg))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)

    # Bad arg count / parse / range
    for bad in ([], ["1"], ["x", "50"], ["1", "x"], ["0", "50"], ["17", "50"], ["1", "-1"], ["1", "101"]):
        try:
            fppd.command("Servo Position", *bad)
            pytest.fail(f"bad args {bad} should fail")
        except urllib.error.HTTPError as e:
            assert e.code == 500, (bad, e.code, e.body)

    # Valid moves on 8-bit, 16-bit, reverse
    fppd.command("Servo Position", "1", "50")
    mid = fppd.wait_for(lambda: servo_value(bus, PCA, 0), what="servo 1 at 50%")
    fppd.command("Servo Position", "2", "100")
    hi16 = fppd.wait_for(lambda: (v := servo_value(bus, PCA, 1)) > mid and v, what="16-bit servo at 100%")
    fppd.command("Servo Position", "3", "100")
    rev = fppd.wait_for(lambda: servo_value(bus, PCA, 2), what="reverse servo at 100%")
    fppd.command("Servo Position", "3", "0")
    rev0 = fppd.wait_for(lambda: (v := servo_value(bus, PCA, 2)) != rev and v, what="reverse servo at 0%")
    assert rev0 > rev, (rev, rev0)
    assert hi16 > 0


def test_pca9685_stopping_output_turns_all_off_and_sets_sleep(fppd):
    """Stopping a PCA9685 output writes ALL_OFF and sets MODE1 sleep; starting clears sleep."""
    bus = Bus(fppd, [PCA])
    fppd.write("config/co-other.json", other_output(pca9685(ports=2)))
    fppd.settings(DisableFakeNetworkBridges="1")
    bus.start(fppd)
    single(fppd, "1-4")
    fppd.wait_for(lambda: any(r == 0x06 for _, _, r, _ in bus.writes(PCA)), what="frame sent")
    fppd.command("Test Stop")
    # disable output to trigger StoppingOutput
    tmp = fppd.write("config/co-other.json.new", other_output(dict(pca9685(), enabled=0)))
    os.replace(tmp, os.path.join(fppd.media, "config", "co-other.json"))
    fppd.wait_for(lambda: any(r == 0xFA for _, _, r, _ in bus.writes(PCA)), timeout=15,
                  what="ALL_OFF written on stop")
    writes = bus.writes(PCA)
    assert any(r == 0xFA and list(d[:4]) == [0, 0, 0, 0x10] for _, _, r, d in writes), writes[-20:]
    # MODE1 sleep bit set after stop
    m1 = mode1_writes(bus)
    assert m1 and (m1[-1] & 0x10), [hex(v) for v in m1[-5:]]
