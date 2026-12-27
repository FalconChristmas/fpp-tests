"""The check every output with a bad config gets, in Docker or on a board:
fppd says which output it couldn't use and why, the DDP output next to it
sends all the same, and a corrected config, saved while fppd runs, takes the
warnings down and starts the output.
"""

import os
import time

from ddp import DdpReceiver
from show import ddp_output

CHANNELS = 150


def warnings_of(fppd):
    return fppd.get("/fppd/status").get("warnings", [])


def light(fppd, first, last, value):
    """Set channels first..last with an overlay range, so outputs send."""
    fppd.request("PUT", f"/overlays/range/{first}-{last}", {"Value": value})


def save(fppd, rel, config):
    """Save a config in a later second than the last one, in one rename: the
    reload then reads it once, and whole."""
    time.sleep(1.1)
    tmp = fppd.write(rel + ".new", config)
    os.replace(tmp, os.path.join(fppd.media, rel))


def ddp_sends(fppd, rx, value):
    light(fppd, 1, CHANNELS, value)
    fppd.wait_for(lambda: rx.last() == bytes([value] * CHANNELS), timeout=10,
                  what=f"DDP frames of {value} from the output beside the bad one")


def check_refused_then_fixed(fppd, rel, bad, says, good, started, start=None, refused=None, timeout=15):
    """Start fppd on `bad` in config file `rel`, then save `good` over it.

    says:    the texts the warnings have to contain, one of them naming the
             output; none may be left once `good` is loaded.
    started: true once the corrected output runs (called over and over, with
             channels 1-150 lit).
    start:   starts fppd (fppd.start by default).
    refused: called while the bad config is in use, for what the output must
             not have done by then.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.write(rel, bad)

    def shown(text):
        return [w for w in warnings_of(fppd) if text in w]

    with DdpReceiver(CHANNELS) as rx:
        (start or fppd.start)()
        for text in says:
            assert shown(text), f"no warning with {text!r}: {warnings_of(fppd)}"
        ddp_sends(fppd, rx, 42)
        if refused:
            refused()
        save(fppd, rel, good)
        fppd.wait_for(started, timeout=timeout, what="the corrected output to start")
        for text in says:
            fppd.wait_for(lambda: not shown(text), timeout=10, what=f"the warning {text!r} to come down")
        ddp_sends(fppd, rx, 43)
