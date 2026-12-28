"""Outputs whose config can't be used: the USB relay boards, the Renard
serial mode (see badoutput.py) and network outputs with no usable address."""

import os
import termios
import time

import pytest

import shims
from badoutput import CHANNELS, check_refused_then_fixed, ddp_sends, light, save, warnings_of
from capture import UdpCapture
from ddp import DDP_PORT, DdpReceiver
from serial import PtyReader
from show import ddp_output
from test_output_protocols import default_route_interface
from test_outputs import GENERIC_PORT
from udp import Listener

OTHER = "config/co-other.json"
REFUSED = "Could not initialize output type USBRelay"


def relay(kind, device, count=8):
    c = {"type": "USBRelay", "subType": kind, "enabled": 1, "startChannel": 1, "channelCount": count,
         "relayCount": count, "device": device}
    return {"channelOutputs": [{k: v for k, v in c.items() if v is not None}]}


def sent(pty):
    with pty.lock:
        return bytes(pty.data)


@pytest.mark.parametrize("kind,device,says", [
    pytest.param("Relay8", "{pty}", [REFUSED], id="unknown-type"),
    pytest.param(None, "{pty}", [REFUSED], id="no-type"),
    pytest.param("Bit", None, [REFUSED, "Invalid Config.  Unknown device."], id="no-port"),
    pytest.param("Bit", "ttyUSB77", [REFUSED, "Bit-ttyUSB77: could not open /dev/ttyUSB77",
                                      "/dev/ttyUSB77: could not open serial port"], id="port-not-there"),
])
def test_a_usb_relay_that_cannot_be_used_is_refused_until_it_is_fixed(fppd, kind, device, says):
    """A USB relay with an unknown type, no type, no port, or a port that
    isn't there is refused with a warning naming it, and nothing is written to
    the port; the DDP output beside it sends. Saved again with a good config, the
    warnings come down and the relays are driven.

    Coverage, not a red check: no fix is behind it.
    """
    with PtyReader() as pty:
        def refused():
            assert not sent(pty), f"written to the port of a refused output: {sent(pty)[:20].hex(' ')}"

        check_refused_then_fixed(
            fppd, OTHER, relay(kind, device and device.format(pty=pty.device)), says,
            relay("Bit", pty.device), started=lambda: b"\xff" in sent(pty), refused=refused)


class ICStation(PtyReader):
    """An ICStation relay board: answers the 0x50 that asks what it is."""

    def __init__(self, reply):
        self.reply = reply
        super().__init__()

    def _run(self):
        asked = False
        while self.running:
            try:
                chunk = os.read(self.master, 65536)
            except BlockingIOError:
                time.sleep(0.005)
                continue
            except OSError:
                break
            with self.lock:
                self.data += chunk
                ask = not asked and b"\x50" in self.data
            if ask:
                asked = True
                os.write(self.master, self.reply)


@pytest.mark.parametrize("reply,relays", [
    pytest.param(b"\xad", 2, id="2-relays"),
    pytest.param(b"\xab", 4, id="4-relays"),
    pytest.param(b"\xac", 8, id="8-relays"),
    pytest.param(b"\x33", None, id="unknown-reply"),
    pytest.param(b"", None, id="no-reply"),
])
def test_an_icstation_board_says_how_many_relays_it_has(fppd, reply, relays):
    """An ICStation board configured for one relay is asked what it is (0x50).
    One that answers with a known model is opened (0x51) and gets a bit for
    each relay it has; one that gives another answer, or none, is not
    opened, and gets the configured one.

    Coverage, not a red check: no fix is behind it.
    """
    with ICStation(reply) as board:
        fppd.write(OTHER, relay("ICStation", board.device, count=1))
        fppd.start()
        light(fppd, 1, 16, 255)
        hello = b"\x50\x51" if relays else b"\x50"
        on = (1 << (relays or 1)) - 1
        fppd.wait_for(lambda: sent(board).endswith(bytes([on] * 3)), timeout=10, what=f"frames of {on:#04x}")
        got = sent(board)
        assert got.startswith(hello), got[:20].hex(" ")
        assert set(got[len(hello):]) <= {0, on}, got[:40].hex(" ")


def test_a_bit_relay_board_gets_a_bit_for_each_relay(fppd):
    """A 12 relay "Bit" board gets two bytes a frame: relay 1 is the lowest
    bit of the first, relay 9 the lowest of the second.

    Coverage, not a red check: no fix is behind it.
    """
    with PtyReader() as pty:
        fppd.write(OTHER, relay("Bit", pty.device, count=12))
        fppd.start()
        for relay_on in (1, 3, 8, 10, 13):  # the board has no relay 13
            light(fppd, relay_on, relay_on, 255)
        fppd.wait_for(lambda: sent(pty).endswith(b"\x85\x02" * 3), timeout=10, what="frames of 85 02")


@pytest.mark.parametrize("mode,bits", [
    ("8N2", termios.CS8 | termios.CSTOPB),
    ("7E1", termios.CS7 | termios.PARENB),
    ("6O2", termios.CS6 | termios.PARENB | termios.PARODD | termios.CSTOPB),
    ("5N1", termios.CS5),
    pytest.param("8N", termios.CS8, id="too-short"),
    pytest.param("8N1 ", termios.CS8, id="too-long"),
])
def test_a_renard_port_is_opened_in_its_configured_mode(fppd, mode, bits):
    """A Renard output opens its port with the data bits, parity and stop
    bits of its "renardparm"; one that isn't three characters is taken as
    8N1. The page offers 8N1 and 8N2, a config file can hold the others.

    Coverage, not a red check, but for 7E1 and 6O2: a66327bfc (raw mode was
    applied after the mode, and turned every one into 8 bits and no parity)
    has its red check on a real port, in test_pi_serial.py.
    """
    with PtyReader() as pty:
        log = os.path.join(fppd.media, "tmp", "termios.log")
        fppd.write(OTHER, {"channelOutputs": [{
            "type": "Renard", "enabled": 1, "startChannel": 1, "channelCount": 16,
            "device": pty.device, "renardspeed": 57600, "renardparm": mode}]})
        fppd.start(preload=[shims.build("termioslog.c")],
                   extra_env={"TERMIOSLOG_DEVICE": "/dev/" + pty.device, "TERMIOSLOG_FILE": log})
        light(fppd, 1, 16, 0x41)
        fppd.wait_for(lambda: b"\x7e\x80\x7d" + b"A" * 16 in sent(pty), timeout=10, what="Renard packets")
        with open(log) as f:
            asked = [int(line, 16) for line in f]
    mask = termios.CSIZE | termios.PARENB | termios.PARODD | termios.CSTOPB
    assert [a & mask for a in asked] == [bits], [hex(a) for a in asked]


@pytest.mark.parametrize("address, says", [
    ("no-such-controller.invalid", "Could not resolve host name no-such-controller.invalid"),
    ("", "DDP output Garage (start channel 1) has no IP address"),
    ("192.168.1.256", "DDP output Garage (start channel 1) has an IP address that is not valid: 192.168.1.256"),
], ids=["a name that does not resolve", "blank", "192.168.1.256"])
def test_an_output_with_no_usable_address_is_off_until_it_is_fixed(fppd, address, says):
    """A DDP row next to a good one has no address fppd can send to: nothing
    is broadcast for it, a warning says which row is off, and the warning goes
    once the row has an address.

    Regression: 7180112293. A blank or mistyped address became
    255.255.255.255, so every frame of the row went to every device on the
    network, with no warning. Only a name that doesn't resolve was refused."""
    config = ddp_output(CHANNELS)
    rows = config["channelOutputs"][0]["universes"]
    rows.append(dict(rows[0], address=address, monitor=0, description="Garage"))
    fppd.write("config/co-universes.json", config)
    fppd.settings(DisableFakeNetworkBridges="1")

    def off():
        return [w for w in warnings_of(fppd) if "disabling output" in w]

    with DdpReceiver(CHANNELS, host="127.0.0.1") as rx, \
            UdpCapture(DDP_PORT, dst_ip="255.255.255.255", iface=default_route_interface()) as cap:
        fppd.start()
        ddp_sends(fppd, rx, 42)
        time.sleep(2)
        sent = [len(p) for *_, p in cap.snapshot() if any(p[10:])]
        warned = off()
        assert not sent, f"{len(sent)} lit frames broadcast to 255.255.255.255; warnings: {warned}"
        assert warned == [f"{says} - disabling output"]
        rows[1]["address"] = "127.0.0.1"
        save(fppd, "config/co-universes.json", config)
        fppd.wait_for(lambda: not off(), what="the warning to come down")


def test_a_blank_address_is_refused_by_every_network_output(fppd):
    """A row of each unicast type and a Generic UDP output, none with an
    address: a warning for each, naming it.

    Regression: 7180112293. Each of them broadcast its frames instead."""
    kinds = {1: "E1.31", 3: "ArtNet", 4: "DDP", 6: "KiNet", 8: "Twinkly", 9: "ArtNet"}
    config = ddp_output(CHANNELS)
    row = config["channelOutputs"][0]["universes"][0]
    config["channelOutputs"][0]["universes"] = [
        dict(row, type=t, address="", monitor=0, id=1, universeCount=1, description=f"row {t}") for t in kinds]
    fppd.write("config/co-universes.json", config)
    fppd.write(OTHER, {"channelOutputs": [{
        "type": "GenericUDP", "enabled": 1, "startChannel": 1, "channelCount": 10,
        "active": 1, "address": "", "description": "row 10", "port": 9000, "tokens": "{data}"}]})
    fppd.start()
    fppd.wait_for(lambda: len([w for w in warnings_of(fppd) if "has no IP address" in w]) == len(kinds) + 1,
                  timeout=10, what="a warning for each output")
    said = " | ".join(warnings_of(fppd))
    for t in [*kinds, 10]:
        assert f"output row {t} (start channel 1) has no IP address - disabling output" in said, said


@pytest.mark.parametrize("address, says", [
    ("", "GenericUDP output Relays (start channel 1) has no IP address"),
    ("no-such-controller.invalid", "Could not resolve host name no-such-controller.invalid"),
], ids=["blank", "a name that does not resolve"])
def test_a_generic_udp_address_is_fixed_on_its_own_tab(fppd, address, says):
    """A Generic UDP output with no usable address is saved while the E1.31/DDP
    outputs it sends through are off, so nothing is said yet. Switching those
    on raises the warning. It goes when they are switched off again, and when
    the address is corrected in the Generic UDP output's own file,
    co-other.json.

    Regression: 0cb5e7d3c0. The warning went with the file being loaded when it
    was raised, co-universes.json here, so the corrected output sent and the
    banner still said that it was off."""
    universes = "config/co-universes.json"
    config = ddp_output(CHANNELS)
    off = {"channelOutputs": [dict(config["channelOutputs"][0], enabled=0)]}
    other = {"channelOutputs": [{
        "type": "GenericUDP", "enabled": 1, "startChannel": 1, "channelCount": 10,
        "active": 1, "address": address, "description": "Relays", "port": GENERIC_PORT, "tokens": "{data}"}]}
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.write(universes, off)
    fppd.write(OTHER, other)

    def warned():
        return f"{says} - disabling output" in warnings_of(fppd)

    with DdpReceiver(CHANNELS, host="127.0.0.1") as rx, \
            Listener(GENERIC_PORT) as got:
        fppd.start()
        assert not warned(), "nothing sends through the E1.31/DDP outputs yet"
        save(fppd, universes, config)
        fppd.wait_for(warned, what="the warning")
        ddp_sends(fppd, rx, 42)
        save(fppd, universes, off)
        fppd.wait_for(lambda: not warned(), what="the warning to go with the E1.31/DDP outputs")
        save(fppd, universes, config)
        fppd.wait_for(warned, what="the warning, back with them")
        other["channelOutputs"][0]["address"] = "127.0.0.1"
        save(fppd, OTHER, other)
        light(fppd, 1, CHANNELS, 43)
        fppd.wait_for(lambda: got.packets and got.packets[-1][1] == bytes([43] * 10), what="the corrected output to send")
        fppd.wait_for(lambda: not warned(), timeout=5, what="the warning to come down")
