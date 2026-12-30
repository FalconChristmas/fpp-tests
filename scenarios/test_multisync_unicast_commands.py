"""Where a master sends an FPP Command packet: to the one remote it names,
and by multicast only when no other method is set up."""

import json
import time

import pytest

from capture import UdpCapture
from multisync import PORT, fpp_command_packet
from show import CHANNELS, ddp_output
from test_conditions import FALSE, TRUE, set_variable, variable
from test_multisync import parse_fpp_command
from test_multisync_systems import interface, send
from test_schedule_calendar import YEAR, ZONE, entry

FIRST = "127.0.0.2"
SECOND = "127.0.0.3"
ARGS = ["Cmd", "Value", "x", "1", "0", "100", ""]


def commands(cap):
    return [c for c in (parse_fpp_command(p) for _, _, _, p in cap.snapshot()) if c]


def test_a_command_for_one_remote_is_sent_to_that_remote_only(fppd):
    """A MultiSync command aimed at one host goes to that host by unicast;
    the master's other remotes don't get it.

    Regression: 7e89f7af4. Every FPP Command packet went out through the
    general send, to all of the master's remotes at once (and over
    multicast and broadcast), whichever host it named; the others had to
    read it and drop it."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=f"{FIRST},{SECOND}", DisableFakeNetworkBridges="1")
    with UdpCapture(PORT, FIRST) as first, UdpCapture(PORT, SECOND) as second:
        fppd.start()
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": FIRST, "args": ARGS})
        time.sleep(1)
        got_first, got_second = commands(first), commands(second)
    assert (FIRST, "Set Variable", ARGS) in got_first, got_first
    assert not got_second, f"a command for {FIRST} also went to {SECOND}: {got_second}"


def test_a_master_with_remotes_does_not_also_multicast(fppd):
    """With remotes chosen, a command for every host goes to them and not
    to the multicast group as well: multicast is only the fallback when no
    send method is set up.

    Regression: e2864eb38. Any master with MultiSync on added the multicast
    group to its remotes, so each packet went out twice on a network that
    delivers both. fppd multicasts on its non-loopback interfaces only, so
    the packets are watched leaving a dummy one."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=FIRST, DisableFakeNetworkBridges="1")
    with interface("10.77.0.1"), UdpCapture(PORT, "239.70.80.80", iface="fpptest0") as multicast, \
            UdpCapture(PORT, FIRST) as unicast:
        fppd.start()
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": "", "args": ARGS})
        time.sleep(1)
        by_unicast, by_multicast = commands(unicast), commands(multicast)
    assert ("", "Set Variable", ARGS) in by_unicast, by_unicast
    assert not by_multicast, f"the command was also multicast: {by_multicast}"


def test_a_command_runs_where_any_name_in_its_host_list_matches(fppd):
    # Also guards 4290756c7: a host named by its address, as this system knows it.
    """A MultiSync command's host list runs it on a system named anywhere in
    the list, by host name or by address, and nowhere else.

    Regression: dd801b564. Only the host name, as the whole list, matched."""
    def sent(host, value):
        send(fpp_command_packet("Set Variable", ["V", "Value", value, "1", "0", "100", ""], host=host))

    def value():
        return (fppd.get("/variables") or {}).get("V", {}).get("value")

    fppd.settings(HostName="stage")
    with interface("10.77.0.1"):
        fppd.start()
        fppd.wait_for(lambda: any(s.get("local") and s["address"] == "10.77.0.1"
                                  for s in fppd.get("/fppd/multiSyncSystems")["systems"]),
                      timeout=10, what="this system's address to be known")
        sent("other,stage", "named")
        fppd.wait_for(lambda: value() == "named", timeout=5, what="the command for its name, second in the list")
        sent("other,10.77.0.1", "addressed")
        fppd.wait_for(lambda: value() == "addressed", timeout=5, what="the command for its address")
        sent("other,another", "nobody")
        sent("other,stage", "last")
        fppd.wait_for(lambda: value() == "last", timeout=5, what="the command after the one for nobody")


def test_a_scheduled_command_can_go_to_other_hosts(fppd):
    """A scheduled FPP command marked multisyncCommand is sent to the hosts it
    names, when it runs.

    Regression: 7c87d463b, which added that to the schedule."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=FIRST, DisableFakeNetworkBridges="1")
    fppd.write("config/schedule.json", [entry(7, "12:00:05", "12:00:05", playlist="", command="Set Variable",
                                              args=ARGS, multisyncCommand=1, multisyncHosts=FIRST)])
    with UdpCapture(PORT, FIRST) as cap:
        fppd.start(fake_time=f"{YEAR}-06-10 12:00:00", tz=ZONE)
        fppd.wait_for(lambda: (FIRST, "Set Variable", ARGS) in commands(cap), timeout=20, interval=0.5,
                      what="the scheduled command to reach the remote")


@pytest.mark.parametrize("mode", ["Sequential", "Parallel"])
@pytest.mark.parametrize("branch", ["Then", "Otherwise"])
def test_a_command_in_an_if_goes_to_its_hosts(fppd, branch, mode):
    """A command marked multisyncCommand in an If's Then Run or Otherwise Run
    list is sent to the host it names and not run here; one for every host is
    sent and run here too; the list's plain commands run here only. It is
    what the same command does when posted by itself.

    Regression: 68d2897f5f. The If ran only the name and arguments of each
    command, so all of them ran on this player and none was sent."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=f"{FIRST},{SECOND}", DisableFakeNetworkBridges="1")
    to_first = {"command": "Set Variable", "multisyncCommand": True, "multisyncHosts": FIRST, "args": ARGS}
    to_all = {**set_variable("Everyone", "x"), "multisyncCommand": True, "multisyncHosts": ""}
    local = {**set_variable("Local", "x"), "multisyncCommand": False, "multisyncHosts": ""}
    lists = [json.dumps([to_first, to_all, local, set_variable("Last", "x")]), mode, "[]", "Sequential"]
    if branch == "Otherwise":
        lists = lists[2:] + lists[:2]
    with UdpCapture(PORT, FIRST) as first, UdpCapture(PORT, SECOND) as second:
        fppd.start()
        fppd.post("/command", to_first)
        assert variable(fppd, ARGS[0]) == "", "the command posted by itself ran here"
        fppd.wait_for(lambda: commands(first), timeout=5, what="the command posted by itself to be sent")
        fppd.post("/command", {"command": "If", "args": [json.dumps(TRUE if branch == "Then" else FALSE), *lists]})
        fppd.wait_for(lambda: variable(fppd, "Last") == "x", timeout=5, what="the If's list to end")
        here = {name: variable(fppd, name) for name in (ARGS[0], "Everyone", "Local")}
        assert here == {ARGS[0]: "", "Everyone": "x", "Local": "x"}, f"ran on this player: {here}"
        for cap in (first, second):
            fppd.wait_for(lambda: ("", "Set Variable", to_all["args"]) in commands(cap), timeout=5,
                          what="the command for every host to be sent")
        time.sleep(0.2)  # for one that should not be
        got_first, got_second = commands(first), commands(second)
    one, everyone = (FIRST, "Set Variable", ARGS), ("", "Set Variable", to_all["args"])
    assert got_first == [one, one, everyone], got_first
    assert got_second == [everyone], got_second


def test_a_command_for_this_host_alone_runs_here_and_is_not_sent(fppd):
    """A MultiSync command that names only this player, by its host name or
    its address, runs here and goes to none of its remotes -- also when it
    is too big for a packet, as it needs none. One too big for another host
    alone neither goes out nor runs here, and the next command is fine.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(HostName="fpp-under-test", MultiSyncEnabled="1", MultiSyncRemotes=FIRST,
                  DisableFakeNetworkBridges="1")

    def ask(host, name, value):
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True, "multisyncHosts": host,
                               "args": [name, "Value", value, "1", "0", "100", ""]})
    big = "x" * 1600
    with interface("10.77.0.1"), UdpCapture(PORT, FIRST) as cap:
        fppd.start()
        ask("fpp-under-test", "ByName", "1")
        ask("10.77.0.1", "ByAddress", "2")
        ask("fpp-under-test", "BigHere", big)
        ask(FIRST, "BigThere", big)
        ask(FIRST, "There", "3")
        fppd.wait_for(lambda: any(c[2][0] == "There" for c in commands(cap)), timeout=5,
                      what="the command for the remote to reach it")
        fppd.wait_for(lambda: variable(fppd, "BigHere") == big, timeout=5, what="the big command to run here")
        time.sleep(0.5)
        names = [c[2][0] for c in commands(cap)]
        assert variable(fppd, "ByName") == "1"
        assert variable(fppd, "ByAddress") == "2"
        assert not variable(fppd, "BigThere") and not variable(fppd, "There"), \
            "a command for another host ran here"
    assert names == ["There"], f"sent to the remote: {names}"
    assert "too large for a MultiSync packet, not sent" in fppd.log()
