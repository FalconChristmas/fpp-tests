"""An output to a controller given by name, when the name can't be looked up."""

import time

from ddp import DdpReceiver
from show import CHANNELS, ddp_output
from test_bridge_inputs import warnings

NAME = "porch.fpptest"


def test_an_output_whose_name_does_not_resolve_is_left_out_until_it_does(fppd):
    """Two DDP controllers, one by address and one by a name nothing knows.
    The first is fed; a warning names the second. Once the name can be looked
    up and the outputs are saved again, the second is fed too and the warning
    goes.

    Coverage, not a red check: no fix is behind it."""
    def flagged():
        return [w for w in warnings(fppd) if f"Could not resolve host name {NAME}" in w]

    fppd.settings(DisableFakeNetworkBridges="1")  # or an output to this machine is refused
    cfg = ddp_output(CHANNELS)
    rows = cfg["channelOutputs"][0]["universes"]
    rows.append(dict(rows[0], address=NAME, description="porch"))
    fppd.write("config/co-universes.json", cfg)
    with DdpReceiver(CHANNELS, host="127.0.0.1") as near, DdpReceiver(CHANNELS, host="127.0.0.5") as porch:
        fppd.start()
        fppd.command("Test Start", "100", "RGB Single Color", f"1-{CHANNELS}", "#FFFFFF")
        fppd.wait_for(lambda: near.last() is not None and any(near.last()), timeout=15, what="the first controller's data")
        assert flagged(), warnings(fppd)
        assert porch.last() is None
        with open("/etc/hosts", "a") as h:
            h.write(f"127.0.0.5 {NAME}\n")
        time.sleep(31)  # fppd remembers a failed lookup for up to 30 s
        cfg["channelOutputs"][0]["universes"][1]["description"] = "porch again"
        fppd.write("config/co-universes.json", cfg)
        fppd.wait_for(lambda: porch.last() is not None and any(porch.last()), timeout=20,
                      what="the second controller's data")
        fppd.wait_for(lambda: not flagged(), timeout=10, what="the warning to go")
