"""Outputs whose config can't be used: the USB relay boards (see badoutput.py)."""

import pytest

from badoutput import check_refused_then_fixed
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
