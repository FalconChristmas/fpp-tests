"""Outputs whose config can't be used: the USB relay boards (see badoutput.py)."""

import os
import time

import pytest

from badoutput import check_refused_then_fixed, light
from serial import PtyReader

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
    pytest.param("Bit", "ttyUSB77", [REFUSED, "Bit-ttyUSB77: could not open /dev/ttyUSB77"], id="port-not-there"),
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
