"""The network goes away in the middle of a show and comes back: a cable
out, a controller off, a USB network adapter pulled. The rest of the show
keeps its timing, and what was cut off is fed again with nobody touching the
player.

An address that changes is in test_output_protocols.py, a sync link that
stalls or a master that goes quiet in test_multisync_lost_master.py, and an
interface down for the ColorLight output in test_colorlight_output.py.
"""

import contextlib
import os
import sys
import time

import pytest

import shims
from capture import UdpCapture
from ddp import DDP_PORT, DdpReceiver
from fake_devices import DEV_IF, HOST_ADDR, HOST_IF, NETNS, _ip, device_network
from fseq import unique_frames
from multisync import PORT, parse_sync, sync_packet
from show import CHANNELS, ddp_output, install, status
from test_output_protocols import E131_PORT, output
from test_playback import assert_faithful, start, wait_idle

FAR = "10.88.0.2"  # a controller, or a remote, at the other end of the cable


def far_and_near(rows, interface=HOST_IF):
    """co-universes.json: the DDP controller on this machine, and `rows` for
    what is over the cable."""
    cfg = ddp_output(CHANNELS)
    cfg["channelOutputs"][0]["universes"] += rows
    cfg["channelOutputs"][0]["interface"] = interface
    return cfg


def ok(*args, ns=None):
    r = _ip(*args, ns=ns)
    assert r.returncode == 0, f"ip {' '.join(args)}: {r.stderr}"


@contextlib.contextmanager
def far_capture(port, dst):
    """What arrives at the far end: a capture on this end's interface, made
    again after the interface has been."""
    with UdpCapture(port, dst_ip=dst, iface=HOST_IF) as cap:
        yield cap


def payloads(cap, since=0):
    return [p for t, _, _, p in cap.snapshot() if t >= since]


@pytest.mark.parametrize("cut", ["cable", "controller"])
def test_a_controller_that_drops_out_and_returns(fppd, cut):
    """The cable is out for 3 s, or the controller off, in the middle of a
    song's sequence. The other controller gets every frame, in order and on
    time; the one that went is sent the show again within 2 s of coming back
    (it isn't one fppd was told to watch).

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(200, CHANNELS)
    with device_network([FAR]), DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        fppd.write("config/co-universes.json", far_and_near([output(5, 64002, 1, CHANNELS, address=FAR)]))
        fppd.start()
        where = {"cable": (HOST_IF, None), "controller": (DEV_IF, NETNS)}[cut]
        with far_capture(DDP_PORT, FAR) as cap:
            start(fppd)
            fppd.wait_for(lambda: len(payloads(cap)) > 20, timeout=10, what="the far controller to get the show")
        ok("link", "set", where[0], "down", ns=where[1])
        time.sleep(3)
        ok("link", "set", where[0], "up", ns=where[1])
        with far_capture(DDP_PORT, FAR) as cap:  # one open while its interface goes down gets nothing more
            fppd.wait_for(lambda: len(payloads(cap)) > 5, timeout=2, interval=0.05,
                          what="the show to reach the far controller again")
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        r = assert_faithful(frames, rx.snapshot())
        assert 45 <= r.cadence_ms <= 55, f"frame cadence off: {r.summary()}"
        gaps = [b[0] - a[0] for a, b in zip(rx.snapshot(), rx.snapshot()[1:])]
        assert max(gaps[5:-5]) < 0.3, f"the other controller waited {max(gaps[5:-5]):.2f} s for a frame"


def test_a_watched_controller_that_is_switched_off_is_warned_about_until_it_returns(fppd):
    """A controller fppd pings goes away mid-show: a warning names it, and
    comes down once it is back and being sent the show. The other controller
    gets every frame throughout. (Pings are 15 s apart: about a minute.)

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(400, CHANNELS)
    with device_network([FAR]), DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        fppd.write("config/co-universes.json",
                   far_and_near([output(5, 64002, 1, CHANNELS, address=FAR, monitor=1)]))
        fppd.start()

        def warned():
            return [w for w in status(fppd).get("warningInfo", []) if w.get("id") == 27 and FAR in str(w)]

        with far_capture(DDP_PORT, FAR) as cap:
            fppd.command("Start Playlist", "Show", "true", "false")
            fppd.wait_for(lambda: len(payloads(cap)) > 20, timeout=10, what="the far controller to get the show")
            assert not warned()
            ok("link", "set", DEV_IF, "down", ns=NETNS)
            fppd.wait_for(warned, timeout=90, interval=0.5, what="the warning about the controller")
            ok("link", "set", DEV_IF, "up", ns=NETNS)
            back = time.monotonic()
            fppd.wait_for(lambda: not warned(), timeout=45, interval=0.5, what="the warning to come down")
            fppd.wait_for(lambda: len(payloads(cap, back)) > 20, timeout=5, what="the show to reach it again")
        got = rx.snapshot()
        gaps = [b[0] - a[0] for a, b in zip(got, got[1:])]
        assert max(gaps[5:]) < 0.5, f"the other controller waited {max(gaps[5:]):.2f} s for a frame"


def replug(address=HOST_ADDR):
    """The USB network adapter is pulled and, 2 s later, put back: the
    interface goes, and a new one of the same name gets the same address."""
    ok("link", "del", HOST_IF)
    time.sleep(2)
    for args in (("link", "add", HOST_IF, "type", "veth", "peer", "name", DEV_IF),
                 ("link", "set", DEV_IF, "netns", NETNS),
                 ("link", "set", HOST_IF, "up")):
        ok(*args)
    ok("addr", "add", FAR + "/24", "dev", DEV_IF, ns=NETNS)
    ok("link", "set", DEV_IF, "up", ns=NETNS)
    ok("addr", "add", address + "/24", "dev", HOST_IF)


@pytest.mark.parametrize("how", ["unicast", pytest.param("multicast", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: NetworkMonitor has no name for the address of a link already deleted, so UDPOutput never sees its "
           "interface go, ignores the NEW_ADDR when it returns, and keeps a multicast socket on the old one"))])
def test_outputs_return_with_a_network_adapter_that_was_pulled(fppd, how):
    """The adapter the controllers are on is pulled mid-show and put back.
    The controller beside it never misses a frame, and those on the adapter
    get the show again within 5 s.
    """
    dst = FAR if how == "unicast" else "239.255.0.1"
    frames = unique_frames(400, CHANNELS)
    with device_network([FAR]), DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        fppd.write("config/co-universes.json", far_and_near(
            [output(1 if how == "unicast" else 0, 1, 1, CHANNELS, address=FAR if how == "unicast" else "")]))
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")
        with far_capture(E131_PORT, dst) as cap:
            fppd.wait_for(lambda: len(payloads(cap)) > 20, timeout=10, what="the show on the adapter")
            replug()
        got = rx.snapshot()
        gaps = [b[0] - a[0] for a, b in zip(got, got[1:])]
        assert max(gaps[5:]) < 0.5, f"the other controller waited {max(gaps[5:]):.2f} s for a frame"
        with far_capture(E131_PORT, dst) as cap:
            time.sleep(5)
            n = len(payloads(cap))
            assert n > 20, f"{n} packets in the 5 s after the adapter came back:\n{fppd.tail()}"


@pytest.mark.parametrize("how", ["unicast", pytest.param("multicast", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: MultiSync's RemoveInterface() gets no name for a deleted link, so the interface keeps its "
           "multicast socket, set to a device that no longer exists: every send fails with ENODEV"))])
def test_remotes_are_synced_again_after_the_adapter_returns(fppd, how):
    """The same with MultiSync remotes on the adapter: this player's sync
    packets reach them again within 5 s, with the show where it is now."""
    frames = unique_frames(400, CHANNELS)
    dst = FAR if how == "unicast" else "239.70.80.80"
    with device_network([FAR]):
        install(fppd, frames)
        fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1" if how == "multicast" else "0",
                      MultiSyncUnicast="0", MultiSyncBroadcast="0",
                      **({"MultiSyncRemotes": FAR} if how == "unicast" else {}))
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")

        def syncs(cap):
            return [s for s in (parse_sync(0, p) for p in payloads(cap)) if s and s.action == "sync"]
        with far_capture(PORT, dst) as cap:
            fppd.wait_for(lambda: len(syncs(cap)) > 2, timeout=10, what="sync packets on the adapter")
            replug()
        with far_capture(PORT, dst) as cap:
            time.sleep(5)
            n = len(syncs(cap))
            assert n > 2, f"{n} sync packets in the 5 s after the adapter came back:\n{fppd.tail()}"


MASTER = """
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(sys.argv[1]))
for p in sys.argv[2:]:
    s.sendto(bytes.fromhex(p), ("239.70.80.80", 32320))
    time.sleep(0.1)
print("sent")
"""


def test_a_remote_follows_its_master_again_after_its_adapter_returns(fppd):
    """A remote whose network adapter is pulled and put back hears its
    master's multicast again: the next sequence the master starts plays.

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(200, CHANNELS)
    with device_network([FAR]) as run, DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        fppd.settings(fppMode="remote")

        def master_plays():
            """The master starts the sequence, plays 2 s of it, sending where
            it is, and stops: the frames shown here meanwhile."""
            began = time.monotonic()
            sent = [sync_packet("open", "fseq", 0, 0, "Show.fseq"), sync_packet("start", "fseq", 0, 0, "Show.fseq")]
            sent += [sync_packet("sync", "fseq", 2 * i, i / 10, "Show.fseq") for i in range(1, 20)]
            sent += [sync_packet("stop", "fseq", 0, 0, "Show.fseq")]
            out = run(sys.executable, "-I", "-c", MASTER, FAR, *(p.hex() for p in sent)).communicate(timeout=20)[0]
            assert out.strip() == "sent", out
            time.sleep(0.5)
            return len({f[1] for f in rx.snapshot(since=began)} & set(frames))
        fppd.start()
        assert master_plays() > 20, "the remote didn't follow its master to begin with (precondition)"
        replug()
        time.sleep(2)
        shown = master_plays()
        assert shown > 20, f"{shown} frames of the 40 after the adapter came back:\n{fppd.tail()}"


def test_a_dns_server_that_stops_answering_does_not_hold_up_the_show(fppd):
    """A controller is configured by name and, mid-show, the DNS server is
    gone: every lookup takes 6 s to fail. The network changes too (another
    interface gets an address), so names fppd remembered are looked up
    again. The other controller gets every frame on time, the one with the
    name keeps the address it had, and fppd answers all along.

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(500, CHANNELS)
    marker = os.path.join(fppd.media, "tmp", "slowgai.log")
    with device_network([FAR]), DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        fppd.write("config/co-universes.json",
                   far_and_near([output(5, 64002, 1, CHANNELS, address="slow.invalid", monitor=1)]))
        fppd.start(preload=[shims.build("slowgai.c")],
                   extra_env={"SLOWGAI_NAME": "slow.invalid", "SLOWGAI_FIRST": FAR, "SLOWGAI_FILE": marker,
                              "SLOWGAI_MS": "6000", "SLOWGAI_ALL": "1"})
        with far_capture(DDP_PORT, FAR) as cap:
            fppd.command("Start Playlist", "Show", "false", "false")
            fppd.wait_for(lambda: len(payloads(cap)) > 20, timeout=20, what="the controller with a name to get the show")
            ok("addr", "add", "10.89.0.1/24", "dev", HOST_IF)
            slowest, until = 0, time.monotonic() + 18  # past a ping period, when the name is looked up again
            while time.monotonic() < until:
                t = time.monotonic()
                assert status(fppd)["status_name"] == "playing"
                slowest = max(slowest, time.monotonic() - t)
                time.sleep(0.2)
            assert os.path.exists(marker), "nothing looked the name up (precondition)"
            assert len(payloads(cap, time.monotonic() - 1)) > 10, "the controller with a name lost the show"
        assert slowest < 2, f"fppd took {slowest:.1f} s to answer while a lookup stalled"
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        assert_faithful(frames, rx.snapshot())
        gaps = [b[0] - a[0] for a, b in zip(rx.snapshot(), rx.snapshot()[1:])]
        assert max(gaps[5:-5]) < 0.5, f"the other controller waited {max(gaps[5:-5]):.2f} s for a frame"
