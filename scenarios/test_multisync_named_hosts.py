"""MultiSync to hosts someone has named: a command for a list of hosts, and
remotes entered by host name."""

import os
import time

import pytest

import shims
from capture import UdpCapture
from fseq import unique_frames
from multisync import PORT, parse_sync, ping_packet
from show import CHANNELS, ddp_output, install
from test_multisync import parse_fpp_command, variable
from test_multisync_systems import interface, send, wait_listed

PLAYER, REMOTE = 0x02, 0x08
HOSTS = ["10.77.0.50", "10.77.0.51"]
ARGS = ["V", "Value", "x", "1", "0", "100", ""]


def two_other_systems(fppd, mode):
    """fppd knows two other FPPs, peer-50 and peer-51."""
    fppd.start()
    for host in HOSTS:
        send(ping_packet(host, "peer-" + host.rsplit(".", 1)[1], mode=mode, uuid="M-" + host))
    for host in HOSTS:
        wait_listed(fppd, host)


def send_command(fppd, hosts):
    fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                           "multisyncHosts": hosts, "args": ARGS})


def commands(wire):
    """(destination, host named in the packet) of each command sent."""
    got = [(dst, parse_fpp_command(p)) for _, _, dst, p in wire.snapshot()]
    assert all(c[1:] == ("Set Variable", ARGS) for _, c in got if c), got
    return [(dst, c[0]) for dst, c in got if c]


@pytest.mark.parametrize("mode, sent, reaches", [
    (REMOTE, ["10.77.0.50,10.77.0.51"], HOSTS),
    (PLAYER, ["10.77.0.50", "10.77.0.51"], HOSTS),
    (PLAYER, ["10.77.0.50,10.77.0.51"], HOSTS),
    (PLAYER, ["peer-50, peer-51"], HOSTS),
    (PLAYER, ["peer-50,10.77.0.50"], HOSTS[:1]),
    (PLAYER, ["stage,10.77.0.51"], HOSTS[1:]),
], ids=["two remotes", "two players one at a time", "two players", "two players by name",
        "one player named twice", "this system and a player"])
def test_a_command_reaches_every_host_it_names(fppd, mode, sent, reaches):
    """Two other FPPs are known, and a MultiSync command names hosts: each of
    them is sent it, once, in Player mode too. The first two are the controls.

    Regression: a list of hosts was sent to the usual sync destinations,
    which are the systems in Remote mode only, so players in the list got
    nothing. Fixed by cc0d154f56.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1", HostName="stage")
    with interface("10.77.0.1"), UdpCapture(PORT, iface="fpptest0") as wire:
        two_other_systems(fppd, mode)
        for hosts in sent:
            send_command(fppd, hosts)
        time.sleep(1)
        got = commands(wire)
        ran_here = variable(fppd, "V") == "x"
    assert sorted(dst for dst, _ in got) == reaches, f"a command for {sent} was sent to {got or 'nobody'}"
    assert ran_here == ("stage" in sent[0]), "it runs here only when this system is named"


@pytest.mark.parametrize("hosts", ["", "stray,peer-50"], ids=["every host", "a name nobody can look up"])
def test_a_command_is_still_multicast(fppd, hosts):
    """A control: with multicast on, a command for every host goes out that
    way, and so does one for a host whose address can't be found."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1", DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, "239.70.80.80", iface="fpptest0") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": "stray", "LATEGAI_FILE": "/nonexistent", "LATEGAI_ADDRESS": "0.0.0.0"})
        send(ping_packet(HOSTS[0], "peer-50", mode=PLAYER, uuid="M-50"))
        wait_listed(fppd, HOSTS[0])
        send_command(fppd, hosts)
        time.sleep(1)
        named = [host.split(",")[0] for _, host in commands(wire)]
    assert named == [hosts.split(",")[0]]


NAME, OTHER = "late-remote", "127.0.0.3"
ADDRESS = "127.0.0.2"


@pytest.mark.parametrize("when", ["before fppd starts", "later"])
def test_a_remote_whose_name_resolves_late_gets_the_sync(fppd, when):
    """Two remotes are entered, one of them by a host name that can be looked
    up only some time after fppd has started (it was still booting, or the
    network was not up). It is synced once its name can be looked up, and the
    other one all along. "before fppd starts" is the control.

    The network address added with it empties the cache of failed lookups, so
    the test needn't wait for the 30 s one is kept.

    Regression: the name was looked up once, so that remote got no sync until
    fppd was restarted. Fixed by 43cb4560d1.
    """
    install(fppd, unique_frames(60, CHANNELS), step_ms=50)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=f"{NAME},{OTHER}", MultiSyncUnicast="0")
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    if when == "before fppd starts":
        open(known, "w").close()

    def synced(cap, since):
        return {s.action for t, _, _, p in cap.snapshot() if t > since and (s := parse_sync(t, p))}

    everything = {"open", "start", "sync"}
    with UdpCapture(PORT, ADDRESS) as late, UdpCapture(PORT, OTHER) as other:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": NAME, "LATEGAI_FILE": known, "LATEGAI_ADDRESS": ADDRESS})
        # 3 s, over and over
        fppd.command("Start Playlist", "Show", "true", "false")
        fppd.wait_for(lambda: synced(other, 0) >= everything, what="the other remote's sync")
        if when == "later":
            assert f"Error looking up Remote hostname: {NAME}" in fppd.log()
            assert not synced(late, 0)
            open(known, "w").close()
        with interface("10.77.0.1"):
            fppd.wait_for(lambda: synced(late, 0) >= everything, timeout=30, interval=0.5,
                          what=f"sync for the remote whose name resolves {when}")
        since = time.monotonic()
        fppd.wait_for(lambda: synced(other, since) >= everything, what="the other remote's sync to go on")
