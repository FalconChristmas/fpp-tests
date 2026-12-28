"""MultiSync to hosts someone has named: a command for a list of hosts, and
remotes entered by host name."""

import os
import subprocess
import time

import pytest

import shims
from capture import UdpCapture
from fseq import unique_frames
from multisync import PORT, parse_sync, ping_packet
from show import CHANNELS, ddp_output, install, playlist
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


def commands_sent(wire, expected):
    """commands(), once there are as many as `expected` (or there haven't
    been for 5 s), and any that come right after them."""
    until = time.monotonic() + 5
    while len(commands(wire)) < expected and time.monotonic() < until:
        time.sleep(0.05)
    time.sleep(0.5)
    return commands(wire)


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
        got = commands_sent(wire, len(reaches))
        ran_here = variable(fppd, "V") == "x"
    assert sorted(dst for dst, _ in got) == reaches, f"a command for {sent} was sent to {got or 'nobody'}"
    assert ran_here == ("stage" in sent[0]), "it runs here only when this system is named"


@pytest.mark.parametrize("hosts", ["", "stray,peer-50"], ids=["every host", "a name nobody can look up"])
def test_a_command_is_still_multicast(fppd, hosts):
    """With multicast on, a command for every host goes out that way, and so
    does one for a host whose address can't be found. The second time, that is
    not logged again.

    Regression: the failed lookup was logged for every command, so a preset
    that runs often filled the log. Fixed by 57c9ab7123. The rest is a control.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1", DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, "239.70.80.80", iface="fpptest0") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": "stray", "LATEGAI_FILE": "/nonexistent", "LATEGAI_ADDRESS": "0.0.0.0"})
        send(ping_packet(HOSTS[0], "peer-50", mode=PLAYER, uuid="M-50"))
        wait_listed(fppd, HOSTS[0])
        send_command(fppd, hosts)
        send_command(fppd, hosts)
        named = [host.split(",")[0] for _, host in commands_sent(wire, 2)]
        log = fppd.log()
    assert named == [hosts.split(",")[0]] * 2
    assert log.count("Could not look up the address of stray") == (1 if hosts else 0), "logged once, not for every command"


@pytest.mark.parametrize("addresses, now", [
    (["10.77.0.50", "10.77.0.60"], "10.77.0.60"),
    (["192.0.2.50", "10.77.0.50"], "10.77.0.50"),
    (["10.77.0.50", "192.0.2.50"], "10.77.0.50"),
], ids=["a new address", "two networks, the other one first", "two networks, this one first"])
def test_a_command_by_name_goes_to_an_address_the_host_can_be_reached_at(fppd, addresses, now):
    """A system is listed at two addresses, as it has moved from one to the
    other (a new DHCP lease), or is on two networks of which this player is on
    one. A command that names it goes out once, to the new address, and to the
    one on this player's network. The last case is the control.

    Regression: the command went to the address listed first, and an old one
    stays listed for up to two hours. Fixed by a65e9241e3.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, iface="") as wire:
        fppd.start()
        for address in addresses:
            send(ping_packet(address, "peer", mode=PLAYER, uuid="M-peer"))
            wait_listed(fppd, address)
        send_command(fppd, "peer")
        got = commands_sent(wire, 1)
    assert [dst for dst, _ in got] == [now]


def set_variable(name, **kw):
    return {"type": "command", "enabled": 1, "playOnce": 0, "command": "Set Variable",
            "args": [name, *ARGS[1:]], **kw}


@pytest.mark.parametrize("stall", [3, 60], ids=["found out later", "not before fppd stops"])
def test_a_name_that_takes_long_to_look_up_holds_nobody_up(fppd, stall):
    """A playlist gives a command for a host whose name takes seconds to look
    up (no name server answers), for one that is known, and for this system.
    The known one and this system get it at once and the playlist goes on. If
    the lookup fails, the command is multicast for that host. fppd also stops
    while the lookup is still going on.

    Regression: all names were looked up first, one after the other and on the
    main loop, before anyone got the command. Fixed by 57c9ab7123.
    """
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    open(known, "w").close()
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.write("playlists/Show.json", playlist("Show", [
        set_variable("V", multisyncCommand=True, multisyncHosts="aaa-slow,peer-51,stage"),
        set_variable("Next"), {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1", DisableFakeNetworkBridges="1", HostName="stage")
    with interface("10.77.0.1"), UdpCapture(PORT, iface="fpptest0") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_FILE": known, "LATEGAI_STALLS": "aaa-slow", "LATEGAI_STALL_S": str(stall)})
        send(ping_packet(HOSTS[1], "peer-51", mode=PLAYER, uuid="M-51"))
        wait_listed(fppd, HOSTS[1])
        began = time.monotonic()
        fppd.command("Start Playlist", "Show", "false", "false")
        fppd.wait_for(lambda: variable(fppd, "Next") == "x", timeout=30, interval=0.05, what="the playlist to go on")
        took = time.monotonic() - began
        assert took < 2, f"the playlist stood still for {took:.1f} s"
        assert variable(fppd, "V") == "x", "the command ran here"
        assert commands(wire) == [(HOSTS[1], "peer-51")]
        if stall < 60:
            fppd.wait_for(lambda: len(commands(wire)) > 1, timeout=10, interval=0.1, what="the command for the slow name")
            assert commands(wire)[1:] == [("239.70.80.80", "aaa-slow")]


def test_a_slow_name_delays_no_other_name(fppd):
    """Two commands name three hosts that have to be looked up: one whose
    lookup takes a minute (no name server answers), one that is found, and one
    that takes the minute again. The one that is found gets both at once.

    Regression: the names were looked up one after the other, so it got the
    first after a minute. Fixed by 2031c6a4cf.
    """
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    open(known, "w").close()
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, iface="fpptest0") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": "found", "LATEGAI_ADDRESS": HOSTS[0], "LATEGAI_FILE": known,
                              "LATEGAI_STALLS": "slow", "LATEGAI_STALL_S": "60"})
        send_command(fppd, "slow,found")
        send_command(fppd, "found,slow")
        got = commands_sent(wire, 2)
    assert got == [(HOSTS[0], "found," + HOSTS[0])] * 2


def test_the_commands_for_a_slow_name_are_sent_once_and_in_order(fppd):
    """Five commands are given for a host while its name is looked up, which
    fails after 2 s. All of them are then multicast for it, once each though
    the name is listed twice, in the order they were given.

    Regression: a name listed twice that can't be looked up was sent each
    command twice. Fixed by 2031c6a4cf.
    """
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    open(known, "w").close()
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1", DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, "239.70.80.80", iface="fpptest0") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_FILE": known, "LATEGAI_STALLS": "slow", "LATEGAI_STALL_S": "2"})
        for n in range(5):
            fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                                   "multisyncHosts": "slow, slow", "args": ["V", "Value", str(n)]})

        def got():
            return [c[2][2] for _, _, _, p in wire.snapshot() if (c := parse_fpp_command(p))]
        fppd.wait_for(lambda: len(got()) >= 5, timeout=15, interval=0.1, what="the five commands")
        time.sleep(0.5)
        assert got() == ["0", "1", "2", "3", "4"]


@pytest.mark.parametrize("hosts, sent, ran", [
    ("other.local", [HOSTS[0]], False),
    ("other.local,10.77.0.50", [HOSTS[0]], False),
    ("own.local", ["10.77.0.1"], True),
    ("stage,own.local", [], True),
], ids=["another system", "named by its address too", "this system", "this system, named twice"])
def test_a_host_runs_a_command_that_names_it_as_dns_does(fppd, hosts, sent, ran):
    """A name that can be looked up but isn't the HostName of the system it
    leads to, as porch.local for porch: the packet names the address as well,
    so that the system takes it for its own. Here fppd is the receiver too:
    it runs a command it sent to another name of itself, once.

    Regression: the packet had only the name as entered, and a system ignores
    a command that names neither its HostName nor an address it has. Fixed by
    57c9ab7123.
    """
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    open(known, "w").close()
    name = hosts.replace("stage,", "").split(",")[0]
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1", HostName="stage", LogLevel_Command="debug")
    with interface("10.77.0.1"), UdpCapture(PORT, iface="") as wire:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": name, "LATEGAI_FILE": known,
                              "LATEGAI_ADDRESS": HOSTS[0] if name == "other.local" else "10.77.0.1"})
        send_command(fppd, hosts)
        if ran:
            fppd.wait_for(lambda: variable(fppd, "V") == "x", timeout=5, what="the command to run here")
        got = commands_sent(wire, len(sent))
        ran_here = variable(fppd, "V") == "x"
    assert [dst for dst, _ in got] == sent, got
    assert all(dst in host.split(",") for dst, host in got), f"packets name {[h for _, h in got]}, sent to {sent}"
    assert ran_here == ran


def test_a_command_that_cannot_be_sent_is_logged(fppd):
    """There is no way to a host: the log says which one didn't get the
    command, and the next one still does.

    Regression: the result of the send was ignored. Fixed by 57c9ab7123.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1")
    route = ["unreachable", "192.0.2.7/32"]
    if subprocess.run(["ip", "route", "add", *route], capture_output=True).returncode:
        pytest.skip("cannot add a route")
    try:
        with interface("10.77.0.1"), UdpCapture(PORT, iface="fpptest0") as wire:
            fppd.start()
            send_command(fppd, "192.0.2.7,10.77.0.51")
            fppd.wait_for(lambda: commands(wire), timeout=5, interval=0.1, what="the command for the other host")
            assert commands(wire) == [(HOSTS[1], HOSTS[1])]
            assert 'FPP Command "Set Variable" not sent to 192.0.2.7' in fppd.log()
    finally:
        subprocess.run(["ip", "route", "del", *route], capture_output=True)


def test_a_ping_to_one_host_is_tried_once(fppd):
    """No packet can be sent, as on a Wi-Fi interface whose buffer is full. A
    system asks who is there, and fppd's answer to it alone is tried once. A
    command for it is tried again for a moment.

    Regression: pings were tried again for 2 ms as well, each, on the main
    loop. Fixed by 0f3739cdd9.
    """
    tried = os.path.join(fppd.media, "tmp", "tried")
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", DisableFakeNetworkBridges="1")

    def tries():
        if not os.path.exists(tried):
            return 0
        with open(tried) as f:
            return f.read().split().count(HOSTS[0])
    with interface("10.77.0.1"):
        fppd.start(preload=[shims.build("co_failsendto.c")],
                   extra_env={"CO_FAILSENDTO_PORT": str(PORT), "CO_FAILSENDTO_LOG": tried})
        send(ping_packet(HOSTS[0], "peer-50", mode=PLAYER, uuid="M-50", discover=True))
        fppd.wait_for(tries, timeout=10, interval=0.1, what="the answer")
        time.sleep(0.5)
        assert tries() == 1
        send_command(fppd, HOSTS[0])
        assert tries() > 2, "control: a command is tried again"


NAME, OTHER = "late-remote", "127.0.0.3"
ADDRESS = "127.0.0.2"


@pytest.mark.parametrize("when", ["before fppd starts", "later", "later, but not another"])
def test_a_remote_whose_name_resolves_late_gets_the_sync(fppd, when):
    """Two remotes are entered, one of them by a host name that can be looked
    up only some time after fppd has started (it was still booting, or the
    network was not up). It is synced once its name can be looked up, and the
    other one all along. "before fppd starts" is the control. In the last case
    a third one is entered whose name takes a minute to fail by then.

    The network address added with it empties the cache of failed lookups, so
    the test needn't wait for the 30 s one is kept.

    Regression: the name was looked up once, so that remote got no sync until
    fppd was restarted. Fixed by 43cb4560d1. That fix used what it had found
    only once all names had been tried. Fixed by ddbc47d958.
    """
    stalls = "zzz-slow" if when == "later, but not another" else ""
    install(fppd, unique_frames(60, CHANNELS), step_ms=50)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=f"{NAME},{OTHER},{stalls}".rstrip(","),
                  MultiSyncUnicast="0")
    known = os.path.join(fppd.media, "tmp", "resolves-now")
    os.makedirs(os.path.dirname(known), exist_ok=True)
    if when == "before fppd starts":
        open(known, "w").close()

    def synced(cap, since):
        return {s.action for t, _, _, p in cap.snapshot() if t > since and (s := parse_sync(t, p))}

    everything = {"open", "start", "sync"}
    with UdpCapture(PORT, ADDRESS) as late, UdpCapture(PORT, OTHER) as other:
        fppd.start(preload=[shims.build("lategai.c")],
                   extra_env={"LATEGAI_NAME": NAME, "LATEGAI_FILE": known, "LATEGAI_ADDRESS": ADDRESS,
                              "LATEGAI_STALLS": stalls, "LATEGAI_STALL_S": "60"})
        # 3 s, over and over
        fppd.command("Start Playlist", "Show", "true", "false")
        fppd.wait_for(lambda: synced(other, 0) >= everything, what="the other remote's sync")
        if when != "before fppd starts":
            assert f"Error looking up Remote hostname: {NAME}" in fppd.log()
            assert not synced(late, 0)
            open(known, "w").close()
        with interface("10.77.0.1"):
            fppd.wait_for(lambda: synced(late, 0) >= everything, timeout=30, interval=0.5,
                          what=f"sync for the remote whose name resolves {when}")
        since = time.monotonic()
        fppd.wait_for(lambda: synced(other, since) >= everything, what="the other remote's sync to go on")
