"""fppd pacing its own UDP output, as it does on macOS and Windows, where no
kernel does it (UDPPacer). FPP_USERSPACE_PACING=1 has it do so here too.

The controllers are addresses behind a dummy interface, and the packets are
captured as they leave it: how far apart they are is the pacing."""

import os
import time

import pytest

from capture import UdpCapture
from packets import E131_PORT, parse_e131
from test_output_protocols import ADDR_IFACE, address_less_interface, ip, output

pytestmark = pytest.mark.fpp11
WIRE = 42  # headers the rate covers besides the UDP payload


@pytest.fixture
def show_port():
    address_less_interface()
    ip("addr", "add", "10.66.0.1/24", "dev", ADDR_IFACE)
    yield
    ip("link", "del", ADDR_IFACE)


def config(fppd, controllers, pacing, **extra):
    """`controllers`: (address, universes, own rate or None, more fields)."""
    start, rows = 1, []
    for n, (address, universes, own, more) in enumerate(controllers):
        row = output(1, 1, start, 510, universes=universes, address=address, **more)
        if own is not None:
            row["pacingRate"] = own
        rows.append(row)
        start += universes * 510
    co = {"type": "universes", "enabled": 1, "startChannel": 1, "channelCount": start - 1,
          "interface": ADDR_IFACE, "threaded": 3, "pacingRate": pacing, "universes": rows}
    co.update(extra)
    fppd.write("config/co-universes.json", {"channelOutputs": [co]})
    return start - 1


def run(fppd, channels):
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start(extra_env={"FPP_USERSPACE_PACING": "1"})
    fppd.command("Test Start", "100", "RGB Cycle", f"1-{channels}", "R-G-B")


def frames(cap, address):
    """The captured frames to `address`: lists of (time, wire bytes, universe),
    without the first and last, which may be cut off."""
    out, seq = [], None
    for t, _, dst, p in cap.snapshot():
        d = parse_e131(p) if dst == address else None
        if d:
            if d["sequence"] != seq:
                out.append([])
                seq = d["sequence"]
            out[-1].append((t, len(p) + WIRE, d["universe"]))
    return out[1:-1]


def rate_mbps(frame):
    return sum(b for _, b, _ in frame[1:]) * 8 / (frame[-1][0] - frame[0][0]) / 1e6


def test_each_controller_is_sent_its_frame_at_its_own_rate(fppd, show_port):
    """Two controllers' frames of 100 universes, one at the global 40 Mbps and
    one at 20 of its own: every frame is whole and in order, and goes out at
    about its controller's rate. A third, with pacing Disabled for it, gets
    its frames as fast as they can be sent."""
    ch = config(fppd, [("10.66.0.2", 100, None, {}), ("10.66.0.3", 100, 20, {}), ("10.66.0.4", 100, 0, {})], 40)
    with UdpCapture(E131_PORT, iface=ADDR_IFACE) as cap:
        run(fppd, ch)
        time.sleep(4)
        got = {a: frames(cap, a) for a in ("10.66.0.2", "10.66.0.3", "10.66.0.4")}
    for address, fs in got.items():
        assert len(fs) > 20, f"{address}: {len(fs)} frames"
        whole = [f for f in fs if [u for _, _, u in f] == list(range(1, 101))]
        assert len(whole) == len(fs), f"{address}: {len(fs) - len(whole)} of {len(fs)} frames cut short or out of order"
    typical = {a: sorted(rate_mbps(f) for f in fs)[len(fs) // 2] for a, fs in got.items()}
    assert 25 < typical["10.66.0.2"] < 46, typical
    assert 13 < typical["10.66.0.3"] < 23, typical
    assert typical["10.66.0.4"] > 60, typical


def test_sync_goes_out_after_the_paced_data_it_is_for(fppd, show_port):
    """The E1.31 sync packet of a frame leaves after the frame's last data
    packet, though the data takes about 14 ms to go out."""
    ch = config(fppd, [("10.66.0.2", 100, None, {"syncUniverse": 7})], 40)
    with UdpCapture(E131_PORT, iface=ADDR_IFACE) as cap:
        run(fppd, ch)
        time.sleep(4)
        pkts = [(dst, p) for _, _, dst, p in cap.snapshot()]
    since, early, syncs = None, 0, 0
    for dst, p in pkts:
        if dst == "239.255.0.7":
            if since is not None:
                syncs += 1
                early += since != 100
            since = 0
        elif since is not None and parse_e131(p):
            since += 1
    assert syncs > 20, f"{syncs} sync packets"
    assert not early, f"{early} of {syncs} sync packets left before their frame was out"


def workers(fppd):
    task = f"/proc/{fppd.proc.pid}/task"
    n = 0
    for tid in os.listdir(task):
        try:
            with open(f"{task}/{tid}/comm") as f:
                n += f.read().strip() == "FPP-UDPWork"
        except OSError:
            pass
    return n


def test_a_controller_over_its_rate_does_not_hold_up_another(fppd, show_port):
    """A controller paced at 4 Mbps whose frames need about 20 times that
    falls behind on its own: another controller still gets every frame
    whole, the send workers don't pile up, and fppd stops as usual."""
    ch = config(fppd, [("10.66.0.2", 200, 4, {}), ("10.66.0.3", 20, None, {})], 90)
    with UdpCapture(E131_PORT, iface=ADDR_IFACE) as cap:
        run(fppd, ch)
        most = 0
        end = time.monotonic() + 8
        while time.monotonic() < end:
            most = max(most, workers(fppd))
            time.sleep(0.25)
        fs = frames(cap, "10.66.0.3")
        slow = [t for t, _, dst, _ in cap.snapshot() if dst == "10.66.0.2"]
        sent = sum(len(p) + WIRE for _, _, dst, p in cap.snapshot() if dst == "10.66.0.2")
    assert most <= 4, f"{most} send workers for two controllers"
    assert len(fs) > 60, f"{len(fs)} frames"
    assert all(len(f) == 20 for f in fs), f"{sum(len(f) != 20 for f in fs)} of {len(fs)} frames cut short"
    mbps = sent * 8 / (slow[-1] - slow[0]) / 1e6
    assert 2.5 < mbps < 4.8, f"the slow controller was sent {mbps:.1f} Mbps"


def test_the_outputs_can_be_saved_while_a_paced_frame_is_going_out(fppd, show_port):
    """Saving the outputs over and over during playback, each time with
    another rate: the packets still queued belong to outputs and sockets that
    are going away. Output carries on with the last rate."""
    controllers = [("10.66.0.2", 100, None, {}), ("10.66.0.3", 100, None, {})]
    ch = config(fppd, controllers, 40)
    with UdpCapture(E131_PORT, iface=ADDR_IFACE) as cap:
        run(fppd, ch)
        for n in range(12):
            time.sleep(0.4)
            config(fppd, controllers, (20, 40, 0)[n % 3])
        config(fppd, controllers, 20)
        time.sleep(3)
        since = time.monotonic()
        time.sleep(2)
        fs = [f for f in frames(cap, "10.66.0.2") if f[0][0] > since]
    assert len(fs) > 10, f"{len(fs)} frames"
    typical = sorted(rate_mbps(f) for f in fs)[len(fs) // 2]
    assert 13 < typical < 23, typical
