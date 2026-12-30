"""eFuses that announce a trip on a shared interrupt pin, and their retries
(OutputMonitor). Two PixelCountSim ports as in test_efuse_ports.py, each with
its own enable and eFuse pin, and one interrupt pin for both as a cape with
several ports to a fuse chip has it. The pins are a container build's TmpFile
pins: high while /tmp/GPIO-<pin> exists."""

import os
import time

import pytest

import throw_plugin
from test_command_preset_triggers import variable
from test_efuse_ports import config, efuse_warnings, high, pin_file

INTERRUPT = "TF-15"
PORTS = {1: ("TF-11", "TF-12"), 2: ("TF-13", "TF-14")}


def cape_ports(fppd, interrupt=INTERRUPT, fuse2=PORTS[2][1]):
    c = config(fppd)
    outs = c["channelOutputs"][0]["outputs"]
    second = dict(outs[0], portNumber=1, simCurrentFile=os.path.join(fppd.media, "tmp", "port2-ma"))
    outs[0]["simPin"] = {"enablePin": PORTS[1][0], "eFusePin": PORTS[1][1], "eFuseInterruptPin": interrupt}
    second["simPin"] = {"enablePin": PORTS[2][0], "eFusePin": fuse2, "eFuseInterruptPin": interrupt}
    outs.append(second)
    c["channelOutputs"][0]["outputCount"] = 2
    return c


def set_pin(pin, up):
    if up:
        open(pin_file(pin), "w").close()
    elif high(pin):
        os.unlink(pin_file(pin))


def fault(port, up=True):
    """The port's fuse trips (or is good again), and says so on the shared
    interrupt line."""
    set_pin(PORTS[port][1], up)
    set_pin(INTERRUPT, not high(INTERRUPT))


def start(fppd, conf=None, **settings):
    """fppd with both ports powered, and an EFUSE_TRIGGERED preset that puts
    the port it is told in the variable Tripped."""
    throw_plugin.install(fppd, source="pixelcountsim.cpp", name="PixelCountSim")
    fppd.write("config/co-pixelStrings.json", conf or cape_ports(fppd))
    fppd.write("config/commandPresets.json", {"commands": [{
        "name": "EFUSE_TRIGGERED", "command": "Set Variable", "args": ["Tripped", "Value", "%PORT%", "false"],
        "presetSlot": 0}]})
    # Always transmitting, or the outputs go off once nothing has played for a while.
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_ChannelOut="debug", alwaysTransmit="1", **settings)
    for pin in (INTERRUPT, *PORTS[1], *PORTS[2]):
        set_pin(pin, False)
    fppd.start()
    fppd.command("Outputs On")
    fppd.wait_for(lambda: all(high(e) for e, _ in PORTS.values()), timeout=10, what="both ports to be powered")


def status(fppd):
    return {p["name"]: p.get("status") for p in fppd.get("/fppd/ports")}


def powered():
    return {f"Port {n}": high(enable) for n, (enable, _) in PORTS.items()}


def test_a_trip_told_on_the_interrupt_line_turns_off_only_its_port(fppd):
    """The second port's fuse trips and the shared interrupt line changes:
    that port alone is turned off, reported and warned of, and the
    EFUSE_TRIGGERED preset is told which it was. The first port stays on.
    Later the first port's trips too, and is seen as well.

    Coverage, not a red check: no fix is behind it."""
    start(fppd, eFuseRetryCount="0")
    fault(2)
    fppd.wait_for(lambda: efuse_warnings(fppd), timeout=10, what="the eFuse warning")
    assert efuse_warnings(fppd) == ["eFUSE Triggered for Port 2"]
    assert powered() == {"Port 1": True, "Port 2": False}
    assert status(fppd) == {"Port 1": True, "Port 2": False}
    fppd.wait_for(lambda: variable(fppd, "Tripped") == "Port 2", timeout=10, what="the preset to be told of Port 2")
    fault(1)
    fppd.wait_for(lambda: len(efuse_warnings(fppd)) == 2, timeout=10, what="the first port's eFuse warning")
    assert powered() == {"Port 1": False, "Port 2": False}
    fppd.wait_for(lambda: variable(fppd, "Tripped") == "Port 1", timeout=10, what="the preset to be told of Port 1")


def test_a_fuse_that_holds_on_a_retry_raises_no_warning(fppd):
    """Retries on. A port's fuse trips and is good again after the retry
    turns the port back on: it stays on, reported good, with no warning. Once
    it has held for two seconds the retries start from the first again.

    Coverage, not a red check: no fix is behind it."""
    start(fppd, eFuseRetryCount="3", eFuseRetryInterval="1500")
    enable = PORTS[2][0]
    for n in (1, 2):
        fault(2)
        fppd.wait_for(lambda: not high(enable), timeout=5, interval=0.002, what=f"trip {n} to turn the port off")
        fppd.wait_for(lambda: high(enable), timeout=5, interval=0.01, what=f"the retry of trip {n}")
        fault(2, False)
        time.sleep(4.5)  # past the next retry, and the two seconds it must hold
        assert powered() == {"Port 1": True, "Port 2": True}
        assert status(fppd) == {"Port 1": True, "Port 2": True}
        assert efuse_warnings(fppd) == []
        assert fppd.log().count("Attempting reset retry #1\n") == n
    assert not variable(fppd, "Tripped")


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: OutputMonitor::processRetries() takes a fuse that reads good because its port is off "
                          "for one that has recovered, and leaves the port off without a word")
def test_a_fuse_that_clears_with_its_port_off_is_retried_or_warned_of(fppd):
    """Retries on, and a fuse chip that takes its fault back as soon as the
    port is turned off, as many do. The port is turned on again, or there is
    a warning that it is off. (The control is the test above: the same trip
    with a fault that outlasts the switch-off is retried.)"""
    start(fppd, eFuseRetryCount="3", eFuseRetryInterval="300")
    fault(2)
    fppd.wait_for(lambda: not high(PORTS[2][0]), timeout=5, interval=0.002, what="the trip to turn the port off")
    fault(2, False)
    time.sleep(5)
    assert high(PORTS[2][0]) or efuse_warnings(fppd), \
        f"Port 2 is off, with no warning, 5 s after its fuse tripped; status {status(fppd)}"


def give_up(fppd):
    """Retries on, and a fault on the second port that stays past them all."""
    start(fppd, eFuseRetryCount="2", eFuseRetryInterval="300")
    fault(2)
    fppd.wait_for(lambda: efuse_warnings(fppd), timeout=15, what="the warning once the retries are used up")


def test_a_fuse_that_trips_on_every_retry_is_given_up_on(fppd):
    """Retries on, and a fault that stays: after the retries the port is
    reported and warned of once, and the preset is run.

    Coverage, not a red check: no fix is behind it."""
    give_up(fppd)
    assert "Attempting reset retry #1" in fppd.log()
    fppd.wait_for(lambda: variable(fppd, "Tripped") == "Port 2", timeout=10, what="the preset to be told of Port 2")
    time.sleep(1.5)
    assert efuse_warnings(fppd) == ["eFUSE Triggered for Port 2"]
    assert status(fppd) == {"Port 1": True, "Port 2": False}
    assert high(PORTS[1][0]), "the port that did not trip was turned off"


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: OutputMonitor::processRetries() gives up on a port with its enable pin still on")
def test_a_port_given_up_on_is_left_off(fppd):
    """As above: once fppd has given up on the port, its enable pin is off,
    as it is at once with retries off (the control is
    test_a_trip_told_on_the_interrupt_line_turns_off_only_its_port)."""
    give_up(fppd)
    time.sleep(1)
    assert powered() == {"Port 1": True, "Port 2": False}


def test_a_fuse_pin_the_board_does_not_have_leaves_the_ports_working(fppd):
    """The cape's file names an interrupt pin and a fuse pin that don't exist:
    each is warned of by name, both ports still light, and the fuse that can
    be read is watched without the interrupt.

    Coverage, not a red check: no fix is behind it."""
    start(fppd, cape_ports(fppd, interrupt="+TF-98", fuse2="TF-99"), eFuseRetryCount="0")
    warnings = fppd.get("/fppd/warnings")
    for text in ("Could not find pin TF-98 to handle fuse interrupts for output Port 1",
                 "Could not find pin TF-98 to handle fuse interrupts for output Port 2",
                 "Could not find pin TF-99 to handle fuse for output Port 2"):
        assert any(text in w for w in warnings), warnings
    set_pin(PORTS[1][1], True)
    fppd.wait_for(lambda: efuse_warnings(fppd), timeout=10, what="the eFuse warning")
    assert powered() == {"Port 1": False, "Port 2": True}
