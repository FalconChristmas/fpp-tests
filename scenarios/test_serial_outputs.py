"""Serial channel outputs, written into a pty and decoded."""

import os
import shutil
import subprocess
import termios
import time

import pytest

import shims
from serial import PtyReader, lor_enhanced_state
from show import install


def range_on(fppd, channels, value):
    """Light channels 1..channels with an overlay range, so outputs send."""
    fppd.request("PUT", f"/overlays/range/1-{channels}", {"Value": value})


def test_lor_enhanced_reaches_every_unit(fppd):
    """Every configured LOR Enhanced unit receives its pixels, including one
    placed part way along its controller.

    Regression: 41fc40f38. The per-unit range check counted the LOR start
    pixel as FPP channels, so a unit starting past pixel 1 of its controller
    near the end of the output was rejected as exceeding the channel count
    and never sent. Here the third unit shares LOR unit 1 from pixel 51.
    """
    units = [  # LOR unit id, pixels, LOR start pixel, start channel in the output
        (1, 50, 1, 1),
        (2, 40, 11, 151),
        (1, 30, 51, 271),
    ]
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOREnhanced", "enabled": 1, "startChannel": 1, "channelCount": 360,
            "device": pty.device, "speed": 500000,
            "units": [{"unitId": u, "numOfPixels": px, "lorStartPixel": start, "fppStartAddr": ch}
                      for u, px, start, ch in units],
        }]})
        fppd.start()
        fppd.command("Test Start", "100", "RGB Cycle", "1-360", "R-G-B")

        def missing():
            state = lor_enhanced_state(pty.messages())
            gaps = []
            for u, px, start, _ in units:
                got = state.get(u, {})
                first = (start - 1) * 3
                lacking = sum(1 for c in range(first, first + px * 3) if c not in got)
                if lacking:
                    gaps.append(f"unit {u} from pixel {start}: {lacking} of {px * 3} channels never sent")
            return gaps

        deadline = time.monotonic() + 10
        while missing() and time.monotonic() < deadline:
            time.sleep(0.2)
        assert not missing(), "; ".join(missing())


def test_lor_enhanced_without_a_speed_runs_at_1mbps(fppd):
    """A LOR Enhanced output whose config names no speed opens its port at
    1 Mbps, the rate Pixies run their LOR network at.

    Regression: ddc172b48. The default was 500k, so such an output talked to
    its Pixies at half the rate they listen on.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOREnhanced", "enabled": 1, "startChannel": 1, "channelCount": 150,
            "device": pty.device,
            "units": [{"unitId": 1, "numOfPixels": 50, "lorStartPixel": 1, "fppStartAddr": 1}],
        }]})
        fppd.start()
        # Data on the pty shows the output opened and configured its port.
        fppd.command("Test Start", "100", "RGB Cycle", "1-150", "R-G-B")
        fppd.wait_for(lambda: pty.messages(), what="LOR data on the pty")
        ospeed = termios.tcgetattr(pty.slave)[5]
        # SerialOpen() sets a rate termios has no constant for through termios2,
        # which reads back here as BOTHER.
        names = {termios.B500000: "B500000", termios.B1000000: "B1000000", 0o010000: "a custom rate (BOTHER)"}
        assert ospeed == termios.B1000000, f"port opened at {names.get(ospeed, ospeed)}, not B1000000"


def test_serial_device_without_a_pin_raises_no_warning(fppd):
    """A serial output on a device with no header pin (a pty here; in use, a
    USB adapter named by its /dev/serial/by-id path) starts without a
    warning banner.

    Regression: efa23cbf5. SerialOpen() configured the UART pin of anything
    not named /dev/ttyUSB*, and configuring the empty placeholder pin raised
    "Could not configure pin -none-", which stayed up until fppd restarted.

    Hardware-only: the warning comes from a GPIO line request failing, which
    needs a device's pin provider. In Docker this passes with or without the
    fix; it was verified with run-local.sh on a PocketBeagle2, failing on the
    fix's parent and passing with the fix.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOR", "enabled": 1, "startChannel": 1, "channelCount": 16,
            "device": pty.device, "speed": 19200, "firstControllerId": 1,
        }]})
        fppd.start()
        # Data on the pty shows the output opened its port.
        fppd.command("Test Start", "100", "RGB Cycle", "1-16", "R-G-B")
        fppd.wait_for(lambda: pty.messages(), what="LOR data on the pty")
        warnings = fppd.get("/fppd/warnings")
        pin = [w for w in warnings if "configure pin" in str(w)]
        assert not pin, f"warning banner for a device with no pin: {pin}"


def _serial_console():
    """The active kernel console if it is a serial tty with a /dev node, else None."""
    try:
        with open("/sys/class/tty/console/active") as f:
            names = f.read().split()
    except OSError:
        return None
    for name in names:
        if name.startswith("tty") and not name[3:].isdigit() and os.path.exists("/dev/" + name):
            return name
    return None


@pytest.mark.skipif(_serial_console() is None, reason="the kernel console is not a serial tty here")
def test_serial_output_refuses_the_console(fppd):
    """A serial output configured on the kernel console's tty is refused,
    with a warning, instead of mixing channel data into the console.

    Regression: 854a9dd8d. On a PocketBeagle 2 the console is ttyS2, the
    name PocketBeagle capes used for DMX, so a carried-over DMX output opened
    the console and muxed a header pin onto its transmit line.

    Hardware-only: needs a board whose console is a serial UART (the
    PocketBeagle 2's is). Docker and the Pis skip it. Verified with
    run-local.sh on a PocketBeagle 2, failing on the fix's parent and passing
    with the fix.
    """
    console = _serial_console()
    fppd.write("config/co-other.json", {"channelOutputs": [{
        "type": "DMX-Open", "enabled": 1, "startChannel": 1, "channelCount": 512,
        "device": console,
    }]})
    fppd.start()
    fppd.wait_for(lambda: [w for w in fppd.get("/fppd/warnings") if "system console" in str(w)],
                  what=f"a warning that /dev/{console} is the system console")


def test_reloading_a_slow_serial_output_with_a_frame_pending(fppd):
    """Saving the Other outputs while a threaded serial output's worker is
    still busy with a frame, with the next frame already queued, replaces
    the output cleanly: fppd lives and the new output sends.

    co_slowwrite.so makes every write() to the pty take 120 ms, so at 20
    frames a second the worker always has the next frame waiting when the
    reload closes the output.

    Regression: 33017c3ea. GenericSerialOutput::Close() closed the port and
    deleted its packet buffer before ThreadedChannelOutput::Close() stopped
    the worker, and the worker flushed the pending frame on its way out:
    memcpy() into the freed, nulled buffer, a SIGSEGV on the first reload.
    """
    def config(description):
        return {"channelOutputs": [{
            "type": "GenericSerial", "enabled": 1, "startChannel": 1, "channelCount": 100,
            "description": description, "device": pty.device, "speed": 115200,
            "header": "HDR", "footer": ""}]}

    with PtyReader() as pty:
        fppd.write("config/co-other.json", config("a"))
        fppd.start(preload=[shims.build("co_slowwrite.c")], extra_env={
            "CO_SLOWWRITE_DEVICE": "/dev/" + pty.device, "CO_SLOWWRITE_MS": "120"})
        range_on(fppd, 100, 0x40)

        def frames_since(mark):
            with pty.lock:
                return pty.data.count(b"HDR" + bytes([0x40]) * 100, mark)

        fppd.wait_for(lambda: frames_since(0) >= 2, what="GenericSerial frames on the pty")
        for i in range(5):
            time.sleep(1.1)  # a save in a later second, as a person makes it
            with pty.lock:
                mark = len(pty.data)
            fppd.write("config/co-other.json", config(f"save {i}"))
            fppd.wait_for(lambda: frames_since(mark) >= 4, timeout=10,
                          what=f"frames after save {i + 1}")


@pytest.mark.parametrize("pixels", [171, 170])
def test_lor_enhanced_unit_with_a_blank_start_pixel(fppd, pixels):
    """A LOR Enhanced unit whose LOR Start Pixel was left blank (saved as
    null) counts from pixel 1: at 171 pixels it is refused as more than 510
    channels, with a warning, and at 170 (the control) it is sent.

    Regression: c09c7aa03. A blank start pixel read as 0, so the 510-channel
    check worked out (0 - 1) * 3 + 513 = 510 and let 171 pixels through;
    the first frame then wrote 3 bytes past the unit's 518-byte packet
    buffer, a heap-buffer-overflow.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOREnhanced", "enabled": 1, "startChannel": 1, "channelCount": 513,
            "device": pty.device, "speed": 1000000,
            "units": [{"unitId": 1, "numOfPixels": pixels, "lorStartPixel": None,
                       "fppStartAddr": 1}],
        }]})
        fppd.start()
        fppd.command("Test Start", "100", "RGB Cycle", "1-513", "R-G-B")

        def refused():
            return [w for w in fppd.get("/fppd/warnings")
                    if "more than 510 channels" in str(w)]

        if pixels > 170:
            fppd.wait_for(refused, what="the more-than-510-channels warning")
            time.sleep(2)
            assert 1 not in lor_enhanced_state(pty.messages()), "the refused unit was sent"
        else:
            fppd.wait_for(lambda: lor_enhanced_state(pty.messages()).get(1), what="unit 1's pixels")
            assert not refused(), "170 pixels from pixel 1 were refused"


def test_usb_pixelnet_with_more_than_one_universe(fppd):
    """A USB Pixelnet output configured (by hand or through the API) for more
    channels than one Pixelnet universe holds sends 4096-channel packets and
    fppd lives.

    Regression: 717c39717. RawSendData() copied all 6000 channels into the
    4104-byte packet buffer, over the members after it and past the end of
    the object: a heap-buffer-overflow on the first frame.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "Pixelnet-Open", "enabled": 1, "startChannel": 1, "channelCount": 6000,
            "device": pty.device}]})
        fppd.start()
        range_on(fppd, 6000, 0x40)
        header = bytes([0xAA, 0x55, 0x55, 0xAA, 0x15, 0x5D])

        def packets():
            with pty.lock:
                data = bytes(pty.data)
            return [p for p in data.split(header)[1:-1]]

        fppd.wait_for(lambda: any(p == bytes([0x40]) * 4096 for p in packets()),
                      what="a full 4096-channel Pixelnet packet")
        time.sleep(2)
        bad = [len(p) for p in packets() if len(p) != 4096]
        assert not bad, f"packets that are not 4096 channels: {bad[:10]}"


def set_range(fppd, first, last, value):
    """Hold channels first..last (1-based) at value with an overlay range."""
    fppd.request("PUT", f"/overlays/range/{first}-{last}", {"Value": value})


def lor_output(pty, channels, first_unit=1):
    return {"channelOutputs": [{
        "type": "LOR", "enabled": 1, "startChannel": 1, "channelCount": channels,
        "device": pty.device, "speed": 19200, "firstControllerId": first_unit}]}


def lor_commands(pty):
    """The LOR intensity commands sent so far, as (unit, level, circuit)."""
    return [(m[0], m[2], m[3] & 0x0F) for m in pty.messages()
            if len(m) == 4 and m[1] == 0x03 and m[3] & 0x80]


def lor_heartbeats(pty):
    return sum(1 for m in pty.messages() if m == b"\xff\x81\x56")


def test_lor_sends_channels_that_start_off(fppd):
    """The first frames send every LOR channel, including those that are
    off: each of 32 channels held at 0 gets the "off" level (0xF0), on both
    units.

    Regression: 817463732. The last-sent table started at 0 and only
    changes were sent, so a channel that should be off was never sent, and
    a unit left on (by an earlier run, or by xLights) stayed on.

    Also guards 50f300b02: firstControllerId 1 is unit 1, not unit 2.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, 32))
        fppd.start()
        set_range(fppd, 33, 33, 0)  # keeps the output thread sending; LOR's channels stay 0

        def off():
            return {(u, c) for u, level, c in lor_commands(pty) if level == 0xF0}

        want = {(u, c) for u in (1, 2) for c in range(16)}
        deadline = time.monotonic() + 5
        while not want <= off() and time.monotonic() < deadline:
            time.sleep(0.2)
        assert want <= off(), f"channels never sent as off: {sorted(want - off())}"


def test_lor_heartbeat_runs_while_idle(fppd):
    """With nothing playing, the LOR output still sends its heartbeat (about
    every 300 ms), so units stay connected between sequences.

    Regression: 817463732. The heartbeat was only sent from SendData(),
    which stops a few seconds after output goes idle; units dropped to "not
    connected" and missed the first commands of the next sequence.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, 16))
        fppd.start()
        time.sleep(6)  # well past the output thread winding down
        before = lor_heartbeats(pty)
        time.sleep(2)
        sent = lor_heartbeats(pty) - before
    assert sent >= 4, f"{sent} heartbeats in 2 s of idle"


def test_lor_keeps_to_the_line_rate(fppd):
    """512 LOR channels that all change every frame are sent no faster than
    a 19200 baud line carries them (1920 bytes a second), instead of
    building a backlog behind the music.

    Regression: 817463732. Every changed channel was written every frame,
    six bytes each: about 30 KB a second here, sixteen times the line.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, 512))
        fppd.start()
        fppd.command("Test Start", "50", "RGB Cycle", "1-512", "R-G-B")
        time.sleep(2)
        with pty.lock:
            start = len(pty.data)
        t0 = time.monotonic()
        time.sleep(3)
        with pty.lock:
            sent = len(pty.data) - start
        rate = sent / (time.monotonic() - t0)
    assert lor_commands(pty), "no LOR commands at all"
    assert rate <= 1.3 * 1920, f"{rate:.0f} bytes/s on a 1920 bytes/s line"


LOR_FULL, LOR_OFF = 0x01, 0xF0


@pytest.mark.parametrize("channels", [32, 48, 512])
def test_lor_switches_every_circuit_off_after_a_stop(fppd, channels):
    """A sequence holds every LOR circuit at full; after Stop Now each of
    them is sent off. At 19200 baud a 50 ms frame carries 16 commands: 32
    circuits fit the two frames after the stop, 512 need 1.6 s of line.

    Regression: 2e76c5070e. What didn't fit those frames was left for a later
    one, and none came: about 15 of 48 and 480 of 512 circuits stayed on
    until the next sequence. The count varies from run to run; on a busy
    machine even one of 32 did.
    """
    def levels():
        return {(u, c): level for u, level, c in lor_commands(pty)}

    install(fppd, [bytes([255] * channels)] * 1200)
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, channels))
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")
        fppd.wait_for(lambda: list(levels().values()) == [LOR_FULL] * channels,
                      timeout=20, what="every circuit to be sent full")
        fppd.command("Stop Now")
        deadline = time.monotonic() + 8
        while set(levels().values()) != {LOR_OFF} and time.monotonic() < deadline:
            time.sleep(0.1)
        still_on = sum(1 for level in levels().values() if level != LOR_OFF)
    assert not still_on, f"{still_on} of {channels} circuits were never sent off"


def test_lor_enhanced_switches_every_unit_off_after_a_stop(fppd):
    """The same for LOR Enhanced: 120 units of 3 pixels, whose packets are 8
    bytes each, against 96 bytes in a 50 ms frame at 19200 baud.

    Regression: 2e76c5070e, see above.
    """
    units, channels = 120, 120 * 9

    def left(value):
        """Units with a channel that was not last sent `value`."""
        state = lor_enhanced_state(pty.messages())
        return [u for u in range(1, units + 1) if [state.get(u, {}).get(c) for c in range(9)] != [value] * 9]

    install(fppd, [bytes([255] * channels)] * 1200)
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOREnhanced", "enabled": 1, "startChannel": 1, "channelCount": channels,
            "device": pty.device, "speed": 19200,
            "units": [{"unitId": u, "numOfPixels": 3, "lorStartPixel": 1, "fppStartAddr": 1 + 9 * (u - 1)}
                      for u in range(1, units + 1)],
        }]})
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")
        fppd.wait_for(lambda: not left(255), timeout=20, what="every unit to be sent full")
        fppd.command("Stop Now")
        deadline = time.monotonic() + 8
        while left(1) and time.monotonic() < deadline:  # 0 goes out as 1
            time.sleep(0.1)
        still_on = left(1)
    assert not still_on, f"{len(still_on)} of {units} units were never sent off"


def test_lor_channels_past_unit_f0_are_dropped(fppd):
    """Channels that would need a LOR unit ID above 0xF0 (the last one a
    unit can have) are not sent; they don't overwrite unit 0xF0's circuits.
    Unit 240 has channels 1-16 at 0, and channels 17-32 at full would be
    unit 241.

    Regression: 817463732. Unit IDs were capped at 0xF0, so channels 17-32
    went to unit 0xF0 as well, and its circuits showed them (level 0x01).
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, 32, first_unit=240))
        fppd.start()
        set_range(fppd, 17, 32, 255)
        fppd.wait_for(lambda: [c for c in lor_commands(pty) if c[0] == 0xF0],
                      what="commands for unit 0xF0")
        time.sleep(2)
        cmds = lor_commands(pty)
    full = sorted({c for u, level, c in cmds if u == 0xF0 and level == 0x01})
    assert not full, f"unit 0xF0 circuits set to full by channels past it: {full}"
    beyond = sorted({u for u, _, _ in cmds if u > 0xF0})
    assert not beyond, f"commands for unit IDs past 0xF0: {beyond}"


def test_lor_intensity_is_a_whole_percent(fppd):
    """LOR intensity goes out as a whole percent, 228 - 2 * percent, with
    0xF0 for off and 0x01 for full: channel values 1, 64, 128 and 254 are
    levels 0xF0, 0xB2, 0x80 and 0x01.

    Regression: 891455ae7 (the table 817463732 had replaced with a linear
    map over 0xF0..0x01, which put 64 at 0xB4 and 128 at 0x78).
    """
    values = [1, 64, 128, 254]
    want = [0xF0, 0xB2, 0x80, 0x01]
    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor_output(pty, 16))
        fppd.start()
        for ch, v in enumerate(values, 1):
            set_range(fppd, ch, ch, v)

        def latest():
            last = {}
            for u, level, c in lor_commands(pty):
                if u == 1:
                    last[c] = level
            return [last.get(c) for c in range(len(values))]

        deadline = time.monotonic() + 5
        while latest() != want and time.monotonic() < deadline:
            time.sleep(0.2)
        got = latest()
    assert got == want, f"levels {[hex(v) if v is not None else None for v in got]}"


def test_serial_open_warning_comes_down_when_the_port_is_fixed(fppd):
    """A LOR output on a port that doesn't exist raises "could not open";
    once co-other.json names a port that does, the output sends and the
    warning comes down.

    Regression: fca20aaf5 (the warning half). A port that would not open
    raised no warning at all: SerialOpen() failed silently and
    setupSerialPort() reported success.

    Regression: 176d2d251. The serial Init() warnings (setupSerialPort()'s
    "could not open" and SerialOpen()'s id 38) were raised with plain
    AddWarning() and never retracted, so both stayed up until fppd
    restarted although the output worked.
    """
    def lor(device):
        return {"channelOutputs": [{
            "type": "LOR", "enabled": 1, "startChannel": 1, "channelCount": 16,
            "device": device, "speed": 19200, "firstControllerId": 1}]}

    def stale():
        return [w for w in fppd.get("/fppd/status").get("warnings", []) if "pts/999" in w]

    with PtyReader() as pty:
        fppd.write("config/co-other.json", lor("pts/999"))
        fppd.start()
        fppd.wait_for(stale, timeout=10, what="the could-not-open warning")
        time.sleep(1.1)
        fppd.write("config/co-other.json", lor(pty.device))
        set_range(fppd, 1, 16, 0x80)
        fppd.wait_for(lambda: pty.messages(), timeout=10, what="LOR data on the real port")
        fppd.wait_for(lambda: not stale(), timeout=5, interval=0.5,
                      what=f"the warnings for the missing port to come down (still: {stale()})")


def ch340_commands(data):
    """The CH340 relay commands in `data`, as (relay, state): A0, relay,
    state, checksum. Anything that doesn't parse is returned as None."""
    out = []
    for i in range(0, len(data) - len(data) % 4, 4):
        a, r, s, c = data[i:i + 4]
        out.append((r, s) if a == 0xA0 and c == (a + r + s) & 0xFF and s in (0, 1) else None)
    return out


def test_ch340_relays_send_only_what_changes(fppd):
    """An 8-relay CH340 USB relay board gets every relay on the first frame,
    off ones included, and after that only a relay whose state changes:
    nothing at all while the relays hold, and one command each when relays
    2 and 5 switch on.

    Regression: 234a66c86. Every relay's 4-byte command went out every
    frame, 1280 bytes a second of repeated state at 40 fps through a port
    that carries 960.

    Feature: caac7c051 (the CH340 subtype and its A0/relay/state/checksum
    commands). Without the subtype mapping Init refuses the output as an
    invalid type and nothing reaches the port.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "USBRelay", "subType": "CH340", "enabled": 1, "startChannel": 1,
            "channelCount": 8, "device": pty.device}]})
        fppd.start()
        set_range(fppd, 9, 9, 0)  # keeps the output thread sending; the relays stay off

        def sent():
            with pty.lock:
                return bytes(pty.data)

        fppd.wait_for(lambda: len(sent()) >= 32, what="the first frame's relay commands")
        time.sleep(1)
        first = ch340_commands(sent())
        assert first[:8] == [(r, 0) for r in range(1, 9)], f"first frame: {first[:8]}"

        time.sleep(2)
        held = ch340_commands(sent())[8:]
        assert not held, f"{len(held)} more commands while no relay changed: {held[:10]}"

        mark = len(sent())
        set_range(fppd, 2, 2, 255)
        set_range(fppd, 5, 5, 255)
        fppd.wait_for(lambda: len(sent()) - mark >= 8, what="commands for relays 2 and 5")
        time.sleep(2)
        changed = ch340_commands(sent()[mark:])
        assert sorted(changed) == [(2, 1), (5, 1)], f"after switching relays 2 and 5 on: {changed[:10]}"


def test_usb_pixelnet_with_an_unknown_dongle_type_is_refused(fppd):
    """A USB Pixelnet output whose type names no dongle FPP knows (the
    library's own name, "USBPixelnet", rather than Pixelnet-Lynx or
    Pixelnet-Open) is refused with a warning, and fppd lives through
    channel data on its channels.

    Regression: fe2519218. The type chain had no else, so Init() reported
    success with the packet pointer still NULL, and the first frame
    memcpy()'d the channels to it: a SEGV.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "USBPixelnet", "enabled": 1, "startChannel": 1, "channelCount": 300,
            "device": pty.device}]})
        fppd.start()
        range_on(fppd, 300, 0x40)
        fppd.wait_for(lambda: [w for w in fppd.get("/fppd/warnings") if "Unknown dongle type" in str(w)],
                      what="the unknown-dongle-type warning")
        time.sleep(2)
        with pty.lock:
            assert not pty.data, f"the refused output wrote {len(pty.data)} bytes"


@pytest.mark.parametrize("start", [0, None], ids=["zero", "blank"])
def test_lor_enhanced_unit_without_a_start_channel_is_dropped(fppd, start):
    """A LOR Enhanced unit whose FPP start channel is 0, or blank (saved as
    null), is dropped at load with a warning naming it; the unit beside it
    still gets its pixels.

    Regression: 3260e692c. The start channel is 1-based and both read as 0,
    so the unit loaded and every frame sent it the channels from one below
    its output's first, starting a byte before the channel data.
    """
    with PtyReader() as pty:
        fppd.write("config/co-other.json", {"channelOutputs": [{
            "type": "LOREnhanced", "enabled": 1, "startChannel": 1, "channelCount": 60,
            "device": pty.device, "speed": 1000000,
            "units": [{"unitId": 1, "numOfPixels": 10, "lorStartPixel": 1, "fppStartAddr": 1},
                      {"unitId": 2, "numOfPixels": 10, "lorStartPixel": 1, "fppStartAddr": start}],
        }]})
        fppd.start()
        range_on(fppd, 60, 0x40)
        fppd.wait_for(lambda: lor_enhanced_state(pty.messages()).get(1), what="unit 1's pixels")
        time.sleep(2)
        assert 2 not in lor_enhanced_state(pty.messages()), "the unit with no start channel was sent"
        warned = [w for w in fppd.get("/fppd/warnings") if "LOR unit 2" in str(w)]
        assert warned, "no warning names unit 2"


class Adapter:
    """A USB serial adapter that can be pulled out and put back: a device
    name in /dev whose pty goes away, taking the open port with it, as a
    removed adapter's tty does."""

    def __init__(self, name):
        self.device = name
        self.path = "/dev/" + name
        self.pty = None
        self.plug()

    def plug(self):
        self.pty = PtyReader()
        os.symlink("/dev/" + self.pty.device, self.path)

    def unplug(self):
        os.unlink(self.path)
        self.pty.close()
        self.pty = None

    def bytes(self):
        with self.pty.lock:
            return bytes(self.pty.data)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        if self.pty:
            self.unplug()


def wait_for_disconnected(fppd, shown):
    fppd.wait_for(lambda: ("disconnected" in str(fppd.get("/fppd/warnings"))) == shown, timeout=10,
                  what=f"the disconnected warning to be {'up' if shown else 'down'}")


RECONNECTING = {
    # DMX-Pro frames its slots, so the values are found by their packet header
    "DMX-Pro": ({"type": "DMX-Pro", "channelCount": 16}, lambda v: bytes([0x7E, 6, 17, 0, 0]) + bytes([v] * 4)),
    "GenericSerial": ({"type": "GenericSerial", "channelCount": 16, "speed": 115200, "header": "HH", "footer": "FF"},
                      lambda v: b"HH" + bytes([v] * 4)),
    "Renard": ({"type": "Renard", "channelCount": 16, "renardspeed": 57600, "renardparm": "8N1"},
               lambda v: bytes([v] * 4)),
}


@pytest.mark.fpp11
@pytest.mark.parametrize("output", RECONNECTING)
def test_an_adapter_that_was_unplugged_is_used_again(fppd, output):
    """A serial output's adapter drops off the bus and comes back. A warning
    (38) says so while it is away, the output's data flows again without
    anything being reloaded, at the port settings it had, and the warning
    comes down.

    The dead port was written to for ever, in silence, and the fixtures
    stayed as they were until the outputs were reloaded.

    Regression: 96012405d."""
    config, frame = RECONNECTING[output]
    with Adapter("ttyFPPT0") as usb:
        fppd.write("config/co-other.json", {"channelOutputs": [
            {"enabled": 1, "startChannel": 1, "device": usb.device, **config}]})
        fppd.start()
        set_range(fppd, 1, 4, 0x42)
        fppd.wait_for(lambda: frame(0x42) in usb.bytes(), what="the values on the port")
        speed = termios.tcgetattr(usb.pty.slave)[4:6]
        for value in (0x51, 0x63):  # twice: it has to work again after working once
            usb.unplug()
            wait_for_disconnected(fppd, True)
            set_range(fppd, 1, 4, value)
            time.sleep(1.5)  # it keeps trying
            usb.plug()
            fppd.wait_for(lambda: frame(value) in usb.bytes(), timeout=10,
                          what="the new values on the port after the replug")
            assert termios.tcgetattr(usb.pty.slave)[4:6] == speed
            wait_for_disconnected(fppd, False)


@pytest.mark.fpp11
def test_an_adapter_unplugged_while_idle_is_noticed(fppd):
    """Nothing is playing and no output sends: the adapter's loss is still
    reported, and turning the output off takes the warning down.

    Regression: 96012405d."""
    with Adapter("ttyFPPT0") as usb:
        config = {"channelOutputs": [{"type": "Renard", "enabled": 1, "startChannel": 1, "channelCount": 16,
                                      "device": usb.device, "renardspeed": 57600, "renardparm": "8N1"}]}
        fppd.write("config/co-other.json", config)
        fppd.start()
        usb.unplug()
        wait_for_disconnected(fppd, True)
        config["channelOutputs"][0]["enabled"] = 0
        fppd.write("config/co-other.json", config)
        wait_for_disconnected(fppd, False)


@pytest.mark.fpp11
def test_two_adapters_unplugged_together_keep_their_own_data(fppd):
    """A hub drops both adapters and only the second comes back: it gets its
    own output's data, and the first output keeps waiting for its adapter.

    Regression: 96012405d."""
    with Adapter("ttyFPPT0") as a, Adapter("ttyFPPT1") as b:
        fppd.write("config/co-other.json", {"channelOutputs": [
            {"type": "GenericSerial", "enabled": 1, "startChannel": start, "channelCount": 4, "device": dev,
             "speed": 115200, "header": "HH", "footer": "FF"} for start, dev in ((1, a.device), (5, b.device))]})
        fppd.start()
        set_range(fppd, 1, 4, 0x41)
        set_range(fppd, 5, 8, 0x42)
        fppd.wait_for(lambda: b"HHAAAAFF" in a.bytes() and b"HHBBBBFF" in b.bytes(), what="data on both ports")
        a.unplug()
        b.unplug()
        wait_for_disconnected(fppd, True)
        b.plug()
        fppd.wait_for(lambda: b"HHBBBBFF" in b.bytes(), timeout=10, what="the second output's data")
        assert b"HHAAAAFF" not in b.bytes()
        warnings = str(fppd.get("/fppd/warnings"))
        assert a.device in warnings and b.device not in warnings, warnings
        a.plug()
        fppd.wait_for(lambda: b"HHAAAAFF" in a.bytes(), timeout=10, what="the first output's data")
        wait_for_disconnected(fppd, False)


@pytest.mark.fpp11
def test_ch340_relays_are_set_again_after_a_replug(fppd):
    """USB powers the relay board, so its relays are all off when it comes
    back. The output only sends changes, and has to send every relay.

    Regression: 96012405d."""
    with Adapter("ttyFPPT0") as usb:
        fppd.write("config/co-other.json", {"channelOutputs": [
            {"type": "USBRelay", "subType": "CH340", "enabled": 1, "startChannel": 1, "channelCount": 4,
             "device": usb.device}]})
        fppd.start()
        set_range(fppd, 1, 2, 255)
        on = [(1, 1), (2, 1), (3, 0), (4, 0)]
        fppd.wait_for(lambda: dict(ch340_commands(usb.bytes())) == dict(on), what="the relays set")
        usb.unplug()
        wait_for_disconnected(fppd, True)
        usb.plug()
        fppd.wait_for(lambda: dict(ch340_commands(usb.bytes())) == dict(on), timeout=10,
                      what="every relay set again after the replug")


class NamedPorts:
    """ttyUSB adapters with the sysfs entries that say which USB socket each
    is in: /sys/class/tty is a tmpfs, and /dev/ttyUSBn a bind mount of a
    pty, so that the name isn't a link the way /dev/serial/by-id is."""

    def __init__(self, tmp):
        self.tmp = str(tmp)
        self.ptys = {}

    def __enter__(self):
        r = subprocess.run(["mount", "-t", "tmpfs", "tmpfs", "/sys/class/tty"], capture_output=True, text=True)
        if r.returncode:
            pytest.skip(f"cannot mount over /sys/class/tty: {r.stderr.strip()}")
        return self

    def plug(self, name, socket):
        pty = self.ptys[name] = PtyReader()
        open(f"/dev/{name}", "x").close()
        subprocess.run(["mount", "--bind", f"/dev/{pty.device}", f"/dev/{name}"], check=True)
        where = f"{self.tmp}/usb1/{socket}/{socket}:1.0/{name}"
        os.makedirs(where, exist_ok=True)
        os.makedirs(f"/sys/class/tty/{name}")
        os.symlink(where, f"/sys/class/tty/{name}/device")

    def unplug(self, name):
        shutil.rmtree(f"/sys/class/tty/{name}")
        subprocess.run(["umount", "-l", f"/dev/{name}"], check=True)
        os.unlink(f"/dev/{name}")
        self.ptys.pop(name).close()

    def bytes(self, name):
        with self.ptys[name].lock:
            return bytes(self.ptys[name].data)

    def __exit__(self, *exc):
        for name in list(self.ptys):
            self.unplug(name)
        subprocess.run(["umount", "/sys/class/tty"])


@pytest.mark.fpp11
def test_adapters_that_come_back_under_each_others_names(fppd, tmp_path):
    """A hub drops two adapters, and they are numbered the other way round
    when they return. Each output finds its own adapter by the USB socket it
    is in, also while only the other one is back; one moved to a free socket
    is taken by its name.

    Regression: 96012405d."""
    if os.path.exists("/dev/ttyUSB0") or os.path.exists("/dev/ttyUSB1"):
        pytest.skip("real USB serial adapters are plugged in")
    first, second = b"HHAAAAFF", b"HHBBBBFF"
    with NamedPorts(tmp_path) as usb:
        usb.plug("ttyUSB0", "1-1")
        usb.plug("ttyUSB1", "1-2")
        fppd.write("config/co-other.json", {"channelOutputs": [
            {"type": "GenericSerial", "enabled": 1, "startChannel": start, "channelCount": 4, "device": dev,
             "speed": 115200, "header": "HH", "footer": "FF"} for start, dev in ((1, "ttyUSB0"), (5, "ttyUSB1"))]})
        fppd.start()
        set_range(fppd, 1, 4, 0x41)
        set_range(fppd, 5, 8, 0x42)
        fppd.wait_for(lambda: first in usb.bytes("ttyUSB0") and second in usb.bytes("ttyUSB1"), what="data on both")
        usb.unplug("ttyUSB0")
        usb.unplug("ttyUSB1")
        wait_for_disconnected(fppd, True)

        usb.plug("ttyUSB0", "1-2")  # the second output's adapter, under the first one's name
        fppd.wait_for(lambda: second in usb.bytes("ttyUSB0"), timeout=10, what="the second output's data")
        time.sleep(2.5)
        assert first not in usb.bytes("ttyUSB0"), "the first output took the second one's adapter"
        usb.plug("ttyUSB1", "1-1")
        fppd.wait_for(lambda: first in usb.bytes("ttyUSB1"), timeout=10, what="the first output's data")
        assert second not in usb.bytes("ttyUSB1")
        wait_for_disconnected(fppd, False)

        usb.unplug("ttyUSB1")
        wait_for_disconnected(fppd, True)
        usb.unplug("ttyUSB0")
        usb.plug("ttyUSB0", "1-3")  # moved to another socket
        fppd.wait_for(lambda: first in usb.bytes("ttyUSB0"), timeout=10, what="the moved adapter to be used")
