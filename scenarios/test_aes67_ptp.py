"""AES67's PTP: how ptp4l is started and configured, and what pmc's answers
make of the clock.

AES67Manager writes a ptp4l config, starts ptp4l, and then asks pmc for the
port state, the grandmaster and the offset: that answer decides whether the
streams start on a locked clock, what /aes67/status reports, and which clock
the SDP names. The test container has no linuxptp, so ptp_standin.py makes
stand-ins that save how they were started and answer pmc's queries from files
the scenario writes -- the scenario plays the PTP domain.

Each config here has one send instance. With no PipeWire running its pipeline
fails at once, which raises the stream's own warning and nothing else, and
leaves no pipeline for the watchdog to rebuild.
"""

import os
import socket
import struct
import time

import pytest

from ptp_standin import ptp_standins

NO_LOCK = ("AES67: PTP did not reach a usable lock before the streams started — "
           "audio may be mistimed until the clock settles")
NOT_INSTALLED = "AES67: ptp4l not found — install the linuxptp package"
FREE_RUNNING = ("AES67: the PTP interface has no hardware clock, so this player is not synced "
                "to the PTP grandmaster (following it would reset the system clock) — "
                "streams are timed from NTP instead")
CONFIG = "config/pipewire-aes67-instances.json"


def write_config(fppd, **top):
    cfg = {"ptpEnabled": True, "ptpInterface": "lo", "ptpLockWaitMs": 0,
           "instances": [{"id": 1, "name": "tx", "mode": "send", "enabled": True,
                          "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004}]}
    cfg.update(top)
    fppd.write(CONFIG, cfg)


def start(fppd, ptp=None):
    fppd.settings(MediaBackend="pipewire")
    fppd.start(extra_env=ptp.env() if ptp else None)
    applied(fppd, 1)


def applied(fppd, n):
    """Wait for the n-th "Applied config" (at startup, then one per apply)."""
    fppd.wait_for(lambda: fppd.log().count("AES67Manager: Applied config") >= n, timeout=60,
                  what=f"AES67 config apply #{n}")


def apply(fppd):
    n = fppd.log().count("AES67Manager: Applied config")
    fppd.command("AES67 Apply", timeout=60)
    applied(fppd, n + 1)


def warnings(fppd):
    return fppd.get("/fppd/status").get("warnings", [])


def ptp_status(fppd):
    return fppd.get("/aes67/status")["ptp"]


@pytest.fixture
def ptp(fppd):
    p = ptp_standins(fppd)
    yield p
    p.cleanup()


def test_ptp4l_config_follows_the_ptp_settings(fppd, ptp):
    """Domain 5 as a follower: ptp4l gets domainNumber 5 and the follower key
    set, steps a large offset (step_threshold 1), marks its packets EF
    (DSCP 46), and pmc is asked on domain 5.

    Feature: 585407e7a (PTP domain and role settings). Regression: 2f49af45d --
    without step_threshold linuxptp only steps on the first correction and
    slews anything after it, which takes hours past a second. 6e4285446 added
    the DSCP marking and pmc's -d, without which ptp4l drops every management
    query on any domain but 0. ddc893f73: a linuxptp that knows clientOnly
    (the probe does not call it unknown) is given clientOnly, not the
    deprecated slaveOnly.

    Feature: 79caf3748 (ptp4l in place of gst-ptp-helper)."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpDomain=5, ptpRole="follower")
    start(fppd, ptp)
    conf = fppd.wait_for(lambda: ptp.conf(), timeout=30, what="ptp4l to be started")
    # Every difference at once, so one control build shows each cause.
    want = {"domainNumber": "5", "clientOnly": "1", "step_threshold": "1",
            "dscp_event": "46", "dscp_general": "46"}
    problems = [f"{k} is {conf.get(k)!r}, not {v!r}" for k, v in want.items() if conf.get(k) != v]
    if "slaveOnly" in conf:
        problems.append("slaveOnly written")
    st = ptp_status(fppd)  # asks pmc
    if (st["domain"], st["role"]) != (5, "follower"):
        problems.append(f"status domain/role {st['domain']}/{st['role']}")
    argv = ptp.argv("pmc") or []
    if "-d" not in argv or argv[argv.index("-d") + 1] != "5":
        problems.append(f"pmc not asked on domain 5: {argv}")
    assert not problems, "\n".join(problems) + f"\n{conf}"


def test_ptp4l_master_role_outbids_other_clocks(fppd, ptp):
    """Role "master" gives ptp4l priority1 127, under the 128 that other
    gear ships with, and leaves the follower key off.

    Feature: 585407e7a."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpRole="master")
    start(fppd, ptp)
    conf = fppd.wait_for(lambda: ptp.conf(), timeout=30, what="ptp4l to be started")
    assert conf.get("priority1") == "127", conf
    assert conf.get("clientOnly") == "0", conf


def test_old_linuxptp_is_given_slaveOnly(fppd, ptp):
    """A ptp4l whose config parser does not know clientOnly (linuxptp before
    4.0) is given slaveOnly: an unknown key makes ptp4l exit before it does
    anything.

    Feature: ddc893f73 (the follower key is probed, not hard-coded)."""
    ptp.unknown_option("clientOnly")
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpRole="follower")
    start(fppd, ptp)
    conf = fppd.wait_for(lambda: ptp.conf(), timeout=30, what="ptp4l to be started")
    assert conf.get("slaveOnly") == "1" and "clientOnly" not in conf, conf


@pytest.mark.parametrize("knows_minor", [True, False], ids=["linuxptp-4", "pre-4.0"])
def test_ptp4l_speaks_ptp_v2_0(fppd, ptp, knows_minor):
    """A ptp4l that knows ptp_minor_version (linuxptp 4.0 and later) is given
    ptp_minor_version 0; one whose parser does not know it is not given the
    key at all, since an unknown key makes ptp4l exit before it does anything.

    Regression: ce454b02f (#3220) -- linuxptp 4.x sends PTP v2.1 by default,
    and the Pi 5's MAC does not timestamp received v2.1 event messages, so two
    Pi 5s never locked to each other. Verified on two Pi 5s with linuxptp 4.2:
    v2.1 logs "received SYNC without timestamp" forever, v2.0 locks."""
    if not knows_minor:
        ptp.unknown_option("ptp_minor_version")
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpRole="follower")
    start(fppd, ptp)
    conf = fppd.wait_for(lambda: ptp.conf(), timeout=30, what="ptp4l to be started")
    if knows_minor:
        assert conf.get("ptp_minor_version") == "0", conf
    else:
        assert "ptp_minor_version" not in conf, conf
    assert conf.get("clientOnly") == "1", conf


def test_uncalibrated_with_a_grandmaster_is_not_synced(fppd, ptp):
    """pmc names a grandmaster (gmPresent true) while the port is UNCALIBRATED
    with master_offset 0 -- a follower that hears Announce but cannot time
    Sync: /aes67/status says not synced, not "synced to <gm> (0 ns)".

    Regression: ce454b02f (#3220) -- synced only required gmPresent."""
    ptp.answer(port_state="UNCALIBRATED", gm_present="true", gm_identity="aabbcc.fffe.ddeeff",
               master_offset=0)
    write_config(fppd)
    start(fppd, ptp)
    st = ptp_status(fppd)
    assert st["portState"] == "UNCALIBRATED", st
    assert st["synced"] is False, st


def test_invalid_ptp_domain_and_role_fall_back(fppd, ptp):
    """ptpDomain 200 (a PTP header carries 0-127) and ptpRole "bogus" are
    reported and replaced by domain 0 and role "auto" (priority1 248, not a
    follower).

    Feature: 585407e7a."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpDomain=200, ptpRole="bogus")
    start(fppd, ptp)
    conf = fppd.wait_for(lambda: ptp.conf(), timeout=30, what="ptp4l to be started")
    assert conf.get("domainNumber") == "0", conf
    assert (conf.get("priority1"), conf.get("clientOnly")) == ("248", "0"), conf
    log = fppd.log()
    assert "Invalid PTP domain 200" in log
    assert "Unknown PTP role 'bogus'" in log
    st = ptp_status(fppd)
    assert (st["domain"], st["role"]) == (0, "auto"), st


def test_blank_ptp_interface_uses_a_wired_one(fppd, ptp):
    """A config with ptpInterface "" (what older pages saved as "(Default)")
    starts ptp4l on a real interface, never with -i "".

    Regression: 99e32fe31. ptp4l was exec'd with -i "", which makes it exit
    at once, so PTP never ran on such a config."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpInterface="")
    start(fppd, ptp)
    argv = fppd.wait_for(lambda: ptp.argv(), timeout=30, what="ptp4l to be started")
    iface = argv[argv.index("-i") + 1]
    assert iface not in ("", "lo"), argv
    assert f"no PTP interface configured, using {iface}" in fppd.log()


def test_phc2sys_is_never_started(fppd):
    """With a PHC (/dev/ptp0) and phc2sys installed, starting PTP and
    applying the config again never runs phc2sys.

    Regression: 0c8eaad58. "phc2sys -a -r" was started next to ptp4l and
    slaved CLOCK_REALTIME to the grandmaster's timescale, which on Dante gear
    is time since that device booted: it dragged the system clock to 1970.

    /dev/ptp0 is made as an empty file, inside the test container only:
    nothing opens it for an interface (lo) that has no PHC."""
    p = ptp_standins(fppd, phc2sys=True)
    try:
        if os.path.exists("/dev/ptp0"):
            pytest.skip("this machine has a PHC")
        p.touch("/dev/ptp0")
        p.answer(port_state="LISTENING", gm_present="false")
        write_config(fppd)
        start(fppd, p)
        fppd.wait_for(lambda: p.argv(), timeout=30, what="ptp4l to be started")
        # A new domain restarts ptp4l (the path the start took); the same
        # settings keep it (the rebuild path).
        write_config(fppd, ptpDomain=3)
        apply(fppd)
        apply(fppd)
        time.sleep(1)
        assert p.argv("phc2sys") is None, f"phc2sys was started: {p.argv('phc2sys')}"
    finally:
        p.cleanup()


@pytest.mark.parametrize("answer", [
    pytest.param(dict(gm_present=None, master_offset=1000), id="no-gmPresent"),
    pytest.param(dict(gm_present="maybe", master_offset=1000), id="malformed-gmPresent"),
    pytest.param(dict(gm_present="true", master_offset=None), id="no-offset"),
    pytest.param(dict(gm_present="true", master_offset="garbage"), id="non-numeric-offset"),
    pytest.param(dict(gm_present="true", master_offset="12abc"), id="trailing-junk-offset"),
])
def test_slave_without_evidence_is_not_a_lock(fppd, ptp, answer):
    """pmc says SLAVE, but its answer lacks a gmPresent that reads true or
    false, or a master_offset that parses whole: the lock wait runs out
    ("did not settle"), the no-lock warning goes up, the status says the
    streams were not started locked, and /aes67/status reports the offset as
    null, not 0.

    Regression: 32fd04e98 -- a missing field left the offset at 0, which
    passed for a perfect lock; that is what #2848 settled on before its clock
    stepped 6.8 hours. ee032b749: the status reported such an offset as 0
    (synced, offset 0 ns) rather than unknown."""
    ptp.answer(port_state="SLAVE", gm_identity="aabbcc.fffe.ddeeff", **answer)
    write_config(fppd, ptpLockWaitMs=1500)
    start(fppd, ptp)
    log = fppd.log()
    st = ptp_status(fppd)
    problems = []
    if "PTP settled after" in log:
        problems.append("settled on a SLAVE answer with no evidence")
    if "PTP did not settle within 1500ms" not in log:
        problems.append("no did-not-settle log")
    if NO_LOCK not in warnings(fppd):
        problems.append("no no-lock warning")
    if st["lockedAtStart"] is not False:
        problems.append("lockedAtStart")
    if st["offsetNs"] is not None:
        problems.append(f"offsetNs {st['offsetNs']!r}, not null")
    assert not problems, "\n".join(problems) + f"\n{st}"


def test_slave_with_a_small_offset_is_a_lock(fppd, ptp):
    """SLAVE with gmPresent true and master_offset +1000 ns settles the wait
    at once, with no warning; the status names the grandmaster (pmc's
    aabbcc.fffe.ddeeff as AA-BB-CC-FF-FE-DD-EE-FF) and its offset, and the
    exported SDP's ts-refclk names that grandmaster, not this box's own clock.

    Feature: 6e4285446 (the grandmaster and offset come from pmc). The
    positive half of 32fd04e98 / ee032b749: evidence does make a lock."""
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.ddeeff",
               master_offset=1000)
    write_config(fppd, ptpLockWaitMs=10000)
    t = time.monotonic()
    start(fppd, ptp)
    assert time.monotonic() - t < 9, "the wait ran to its cap"
    assert "PTP settled after" in fppd.log() and "SLAVE, offset +1000ns" in fppd.log()
    assert NO_LOCK not in warnings(fppd)
    st = ptp_status(fppd)
    assert st["lockedAtStart"] is True, st
    assert (st["synced"], st["offsetNs"], st["grandmasterId"]) == \
        (True, 1000, "AA-BB-CC-FF-FE-DD-EE-FF"), st
    assert st["isGrandmaster"] is False, st
    sdp = fppd.get("/aes67/sdp")["streams"][0]["sdp"]
    assert "a=ts-refclk:ptp=IEEE1588-2008:AA-BB-CC-FF-FE-DD-EE-FF:0" in sdp, sdp
    # Hardware timestamping: ptp4l disciplines the PHC, so it is left to.
    assert "free_running" not in ptp.conf(), ptp.conf()
    assert FREE_RUNNING not in warnings(fppd)


def test_software_timestamping_never_sets_the_system_clock(fppd, ptp):
    """A NIC with no PHC (ptp4l refuses hardware timestamping) following a
    grandmaster on an arbitrary epoch, as a Q-SYS Core distributes: ptp4l is
    started free_running, so it never steps CLOCK_REALTIME; the lock wait
    does not wait for a lock that cannot come; the status does not call it
    synced, and a warning says why. When this box becomes the grandmaster
    the warning comes down.

    Regression: 2a3e2a7c9. With software timestamping ptp4l's clock is
    CLOCK_REALTIME, and as a follower it stepped it to the grandmaster's
    time: a K32-Max on a USB adapter went to January 1970 every few minutes,
    and back each time chrony stepped it forward."""
    ptp.software_only()
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="001b21.fffe.dca1ef",
               master_offset=-1791295094000000000)
    write_config(fppd, ptpLockWaitMs=3000)
    start(fppd, ptp)
    conf = ptp.conf()
    st = ptp_status(fppd)
    w = warnings(fppd)
    problems = []
    if conf.get("time_stamping") != "software":
        problems.append(f"time_stamping {conf.get('time_stamping')!r}")
    if conf.get("free_running") != "1":
        problems.append(f"free_running {conf.get('free_running')!r}, not '1'")
    if NO_LOCK in w:
        problems.append("no-lock warning: waited for a lock that cannot come")
    if FREE_RUNNING not in w:
        problems.append("no free-running warning")
    if st.get("synced") is not False or st.get("freeRunning") is not True:
        problems.append(f"status synced {st.get('synced')!r} freeRunning {st.get('freeRunning')!r}")
    if st.get("grandmasterId") != "00-1B-21-FF-FE-DC-A1-EF":
        problems.append(f"grandmasterId {st.get('grandmasterId')!r}")
    assert not problems, "\n".join(problems) + f"\n{conf}\n{st}\n{w}"

    ptp.answer(port_state="MASTER", gm_present="false")
    fppd.wait_for(lambda: FREE_RUNNING not in warnings(fppd), timeout=75, interval=1,
                  what="the free-running warning to come down")


def test_lock_wait_outcomes(fppd, ptp):
    """The three ways the lock wait ends, one fppd, applied in turn:

    - UNCALIBRATED (a grandmaster is there, we have not caught up) for the
      whole wait: the streams start anyway, the no-lock warning goes up and
      lockedAtStart is false.
    - LISTENING with gmPresent false at the deadline: no grandmaster on the
      domain, nothing to step the clock, so no warning and lockedAtStart.
    - MASTER: settled as soon as it is seen, well inside the cap.

    Feature: 42b49e6aa (PTP lock wait and its status)."""
    ptp.answer(port_state="UNCALIBRATED", gm_present="true", master_offset=5000000)
    write_config(fppd, ptpLockWaitMs=1500)
    start(fppd, ptp)
    assert "PTP did not settle within 1500ms (state UNCALIBRATED)" in fppd.log()
    assert NO_LOCK in warnings(fppd)
    assert ptp_status(fppd)["lockedAtStart"] is False
    assert fppd.get("/aes67/status")["active"] is True

    # A changed domain restarts ptp4l, and with it the wait.
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, ptpLockWaitMs=1500, ptpDomain=1)
    apply(fppd)
    assert "no PTP grandmaster on domain 1" in fppd.log()
    assert NO_LOCK not in warnings(fppd)
    assert ptp_status(fppd)["lockedAtStart"] is True

    ptp.answer(port_state="MASTER", gm_present="false")
    write_config(fppd, ptpLockWaitMs=20000, ptpDomain=2)
    t = time.monotonic()
    apply(fppd)
    assert time.monotonic() - t < 15, "MASTER waited out the cap"
    assert "this node is the grandmaster" in fppd.log()
    assert ptp_status(fppd)["lockedAtStart"] is True


@pytest.mark.parametrize("state,grandmaster", [("MASTER", True), ("GRAND_MASTER", True),
                                               ("PRE_MASTER", False), ("SLAVE", False)])
def test_status_reports_this_box_as_grandmaster(fppd, ptp, state, grandmaster):
    """pmc's port state decides whether /aes67/status reports this box as the
    grandmaster: MASTER or GRAND_MASTER is, and then it is synced to itself
    (its own clock id, offset 0) although pmc says gmPresent false;
    PRE_MASTER (on the way there) and SLAVE are not.

    Regression: a641f718d. A box that had won the election was reported as
    not synced, since pmc reports no remote grandmaster for it."""
    ptp.answer(port_state=state, gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    st = fppd.wait_for(lambda: (s := ptp_status(fppd))["portState"] == state and s,
                       timeout=10, what=f"portState {state}")
    assert st["isGrandmaster"] is grandmaster, st
    if grandmaster:
        # lo's all-zero MAC as an EUI-64
        assert (st["synced"], st["grandmasterId"], st["offsetNs"]) == \
            (True, "00-00-00-FF-FE-00-00-00", 0), st
    else:
        assert (st["synced"], st["grandmasterId"]) == (False, ""), st


def announce(origin, gm_id, steps_removed, domain=0):
    """A PTPv2 Announce (from origin, to fppd's PTP port 320 on 127.0.0.1)."""
    header = bytearray(34)
    header[0] = 0x0B        # messageType Announce
    header[1] = 0x02        # versionPTP 2
    struct.pack_into(">H", header, 2, 64)
    header[4] = domain
    body = bytearray(30)    # originTimestamp(10) utcOffset(2) reserved(1) priority1(1)
    body[13] = 128          # priority1
    body[14:18] = bytes([248, 0xFE, 0xFF, 0xFF])  # clockQuality
    body[18] = 128          # priority2
    body[19:27] = bytes.fromhex(gm_id.replace("-", ""))
    struct.pack_into(">H", body, 27, steps_removed)
    body[29] = 0xA0         # timeSource
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.bind((origin, 0))
        s.sendto(bytes(header + body), ("127.0.0.1", 320))
    finally:
        s.close()


def test_grandmaster_address_comes_from_its_announces(fppd, ptp):
    """The grandmaster pmc names is located by the Announce messages that
    carry its identity: the sender's address is reported, a direct
    grandmaster (stepsRemoved 0) wins over a boundary clock relaying it, and
    an Announce for another domain is ignored.

    Feature: 84fb51a8b (grandmaster address and boundary clock)."""
    gm = "AA-BB-CC-FF-FE-DD-EE-FF"
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.ddeeff",
               master_offset=100)
    write_config(fppd)
    start(fppd, ptp)
    fppd.wait_for(lambda: "PTP announce listener thread started" in fppd.log(), timeout=10,
                  what="the Announce listener")
    time.sleep(0.5)
    announce("127.0.0.7", gm, 1, domain=9)
    announce("127.0.0.6", gm, 1)
    st = fppd.wait_for(lambda: (s := ptp_status(fppd))["grandmasterAddress"] and s,
                       timeout=10, what="a grandmaster address")
    assert (st["grandmasterAddress"], st["grandmasterViaBoundary"]) == ("127.0.0.6", True), st
    announce("127.0.0.5", gm, 0)
    st = fppd.wait_for(lambda: (s := ptp_status(fppd))["grandmasterAddress"] == "127.0.0.5" and s,
                       timeout=10, what="the direct grandmaster's address")
    assert st["grandmasterViaBoundary"] is False, st
    announce("127.0.0.6", gm, 1)
    time.sleep(1.5)
    assert ptp_status(fppd)["grandmasterAddress"] == "127.0.0.5", "a boundary clock displaced the grandmaster"


def test_no_lock_warning_comes_down_once_ptp_settles(fppd, ptp):
    """PTP still UNCALIBRATED when the lock wait runs out raises the no-lock
    warning; once pmc reports SLAVE with a small offset, and the clock has
    not stepped since, the watchdog (every 30 s) retracts it and the status
    says the streams are on a locked clock after all.

    Regression: 198bec7bd. Only stopping PTP took this warning down, so on an
    ordinary boot where the grandmaster spoke a few seconds late it stayed up
    until fppd restarted."""
    ptp.answer(port_state="UNCALIBRATED", gm_present="true", master_offset=5000000)
    write_config(fppd, ptpLockWaitMs=1000)
    start(fppd, ptp)
    assert NO_LOCK in warnings(fppd)
    ptp.answer(port_state="SLAVE", gm_present="true", master_offset=200)
    fppd.wait_for(lambda: NO_LOCK not in warnings(fppd), timeout=75, interval=1,
                  what="the no-lock warning to come down")
    assert ptp_status(fppd)["lockedAtStart"] is True
    assert "clearing the provisional-anchor warning" in fppd.log()


def test_ptp_not_installed_warning_comes_down_when_ptp_is_turned_off(fppd):
    """No ptp4l installed and PTP on: "ptp4l not found" is raised. Turning
    PTP off and applying takes it down.

    Regression: 198bec7bd. The four could-not-start warnings had no timeout
    and nothing retracted them, so the banner outlived the config that
    caused it until fppd restarted."""
    if os.path.exists("/usr/sbin/ptp4l"):
        pytest.skip("ptp4l is installed here")
    write_config(fppd)
    start(fppd)
    assert NOT_INSTALLED in warnings(fppd)
    write_config(fppd, ptpEnabled=False)
    apply(fppd)
    assert NOT_INSTALLED not in warnings(fppd)


@pytest.mark.parametrize("how", ["ptp-off", "disabled", "deleted"])
def test_ptp4l_is_stopped_when_an_apply_leaves_nothing_for_it(fppd, ptp, how):
    """PTP on with a send instance starts ptp4l. An "AES67 Apply" of a config
    with PTP turned off, with every instance disabled, or after the
    instances file was deleted stops it, without restarting fppd.

    Regression: 2f8672ecc. ApplyConfig() stopped the pipelines but never
    ptp4l, so unchecking PTP (or removing every stream) left ptp4l running
    -- still a clock on the network -- until fppd was restarted."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    fppd.wait_for(ptp.running, timeout=30, what="ptp4l to be started")
    if how == "ptp-off":
        write_config(fppd, ptpEnabled=False)
    elif how == "disabled":
        write_config(fppd, instances=[{"id": 1, "name": "tx", "mode": "send", "enabled": False,
                                       "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004}])
    else:
        os.unlink(os.path.join(fppd.media, CONFIG))
    fppd.command("AES67 Apply", timeout=60)
    fppd.wait_for(lambda: not ptp.running(), timeout=15, what="ptp4l to be stopped")


def test_an_apply_keeps_ptp4l_unless_its_settings_change(fppd, ptp):
    """With PTP on and ptp4l running, an "AES67 Apply" of the same config
    leaves the same ptp4l running, as does one that changes only a stream;
    an Apply with a different PTP domain starts a new ptp4l on that domain.

    Regression: 5ad1a2aa4. Every apply stopped ptp4l and started another,
    which takes seconds to rejoin the domain: while it was gone every
    receiver following this box lost its clock -- all of them when it is the
    grandmaster -- for an Apply that touched only the streams, or a watchdog
    rebuild of one stream."""
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    fppd.wait_for(ptp.running, timeout=30, what="ptp4l to be started")
    first = ptp.read("ptp4l.pid").strip()
    apply(fppd)
    assert ptp.read("ptp4l.pid").strip() == first and ptp.running(), "an unchanged apply restarted ptp4l"
    write_config(fppd, instances=[{"id": 1, "name": "tx2", "mode": "send", "enabled": True,
                                   "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5006}])
    apply(fppd)
    assert ptp.read("ptp4l.pid").strip() == first and ptp.running(), \
        "an apply that changed only a stream restarted ptp4l"
    write_config(fppd, ptpDomain=1)
    apply(fppd)
    fppd.wait_for(lambda: (ptp.read("ptp4l.pid") or "").strip() not in ("", first) and ptp.running(),
                  timeout=30, what="a new ptp4l for the new domain")
    assert ptp.conf().get("domainNumber") == "1", ptp.conf()


def test_stopping_a_ptp4l_that_already_died_signals_nothing(fppd, ptp, tmp_path):
    """ptp4l dies on its own, and an unrelated process is given its PID
    (fppd reaps children at once, so the PID is free for the next one).
    Turning PTP off with an "AES67 Apply" then stops ptp4l: the process now
    on that PID is left running.

    Regression: 1b6dc7564. StopChildProcess() sent SIGTERM, and SIGKILL
    after 3 s, to the PID it had stored without checking what it now
    belonged to, so the stop killed whatever had taken it. ptp4l is now
    signalled through a pidfd, which always means our own child."""
    import shutil
    import signal
    import subprocess
    if not shutil.which("gcc"):
        pytest.skip("gcc is needed to build pid_at.c")
    ptp.keep_name()
    pid_at = str(tmp_path / "pid_at")
    subprocess.run(["gcc", "-O2", "-o", pid_at, os.path.join(os.path.dirname(__file__), "pid_at.c")],
                   check=True)
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    fppd.wait_for(ptp.running, timeout=30, what="ptp4l to be started")
    pid = int(ptp.read("ptp4l.pid"))
    os.kill(pid, signal.SIGKILL)
    deadline = time.monotonic() + 5
    while os.path.exists(f"/proc/{pid}") and time.monotonic() < deadline:
        time.sleep(0.01)
    r = subprocess.run([pid_at, str(pid), "sleep", "301"], capture_output=True, text=True)
    if r.returncode:
        pytest.skip(f"can't place a process on a chosen PID here: {r.stderr.strip()}")
    decoy = int(r.stdout)
    try:
        write_config(fppd, ptpEnabled=False)
        apply(fppd)
        time.sleep(4)  # past the stop's 3 s SIGKILL
        with open(f"/proc/{decoy}/cmdline", "rb") as f:
            alive = f.read().split(b"\0")[:2] == [b"sleep", b"301"]
        assert alive, f"the process given ptp4l's PID {pid} was killed by the stop"
    except FileNotFoundError:
        pytest.fail(f"the process given ptp4l's PID {pid} was killed by the stop")
    finally:
        try:
            os.kill(decoy, signal.SIGKILL)
        except ProcessLookupError:
            pass


def test_a_receive_only_box_restarts_a_dead_ptp4l(fppd, ptp):
    """A box with one receive instance and SAP off (so no SAP announcer):
    ptp4l dies, and the watchdog starts a new one within its next pass.

    Regression: a1ee52315. Pipeline recovery, ptp4l supervision and the
    rest of the watchdog ran inside the SAP announcer's loop, which only
    exists with a SAP-announcing sender: on a receive-only box a dead ptp4l
    stayed dead. Not covered: the lead servo's leaked udpsink and clock,
    the other half of the commit."""
    import signal
    ptp.keep_name()
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd, instances=[{"id": 1, "name": "rx", "mode": "receive", "enabled": True,
                                   "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004}])
    start(fppd, ptp)
    fppd.wait_for(ptp.running, timeout=30, what="ptp4l to be started")
    first = ptp.read("ptp4l.pid").strip()
    os.kill(int(first), signal.SIGKILL)
    fppd.wait_for(lambda: (ptp.read("ptp4l.pid") or "").strip() not in ("", first) and ptp.running(),
                  timeout=75, interval=1, what="the watchdog to start a new ptp4l")


def test_status_while_ptp4l_starts_and_stops(fppd, ptp):
    """/aes67/status asked for from three clients without pause while
    applies turn PTP on and off six times (each starting or stopping
    ptp4l): every request is answered, and under TSan nothing races.

    Regression: b7ea428a9. Status (and the self-test) read ptp4l's PID and
    pidfd on HTTP threads with no lock while the apply started and stopped
    ptp4l -- closing the pidfd under a reader that could then poll a closed,
    or reused, descriptor. The race shows under TSan; with ASan this only
    checks every request is answered."""
    import threading
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    stop = threading.Event()
    errors = []

    def poll():
        while not stop.is_set():
            try:
                fppd.get("/aes67/status")
            except Exception as e:
                errors.append(repr(e))
                return
    threads = [threading.Thread(target=poll) for _ in range(3)]
    for t in threads:
        t.start()
    try:
        for i in range(6):
            write_config(fppd, ptpEnabled=i % 2 == 1)
            apply(fppd)
    finally:
        stop.set()
        for t in threads:
            t.join(30)
    assert not errors, errors


@pytest.mark.parametrize("stop", ["apply", "shutdown"])
def test_a_ptp4l_that_ignores_sigterm_is_killed(fppd, ptp, stop):
    """ptp4l doesn't exit when asked to (one stuck in a driver). Turning PTP
    off with an "AES67 Apply" kills it, and the Apply finishes; and stopping
    fppd kills it and still exits, cleanly, in good time. Left behind it
    would go on as a clock on the network, and hold the PTP ports against
    the next fppd's."""
    ptp.ignore_term()
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    fppd.wait_for(ptp.running, timeout=30, what="ptp4l to be started")
    time.sleep(0.5)  # its trap is set just after its pid is written
    t = time.monotonic()
    if stop == "apply":
        write_config(fppd, ptpEnabled=False)
        apply(fppd)
    else:
        fppd.exit_expected = True
        rc = fppd.stop(timeout=45)
        assert rc == 0 and not fppd.sanitizer_reports(), f"fppd exited with {rc}\n{fppd.tail()}"
    took = time.monotonic() - t
    assert not ptp.running(), "ptp4l was left running"
    assert took > 2.5, f"precondition: ptp4l ignored SIGTERM (gone in {took:.1f} s)"
    assert took < 25, f"took {took:.0f} s"


def test_a_ptp4l_that_dies_during_the_lock_wait_does_not_hold_the_streams(fppd, ptp):
    """ptp4l dies while an "AES67 Apply" waits up to 30 s for it to lock: the
    streams are started right away, as nothing is left to wait for, and the
    status and a warning say they were not started on a locked clock."""
    import signal
    import threading
    ptp.keep_name()
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    ptp.answer(port_state="UNCALIBRATED", gm_present="true", master_offset=5000000)
    write_config(fppd, ptpLockWaitMs=30000, ptpDomain=4)
    done = threading.Thread(target=apply, args=(fppd,))
    done.start()
    fppd.wait_for(lambda: "waiting for PTP — UNCALIBRATED" in fppd.log(), timeout=20,
                  what="the apply to wait for the lock")
    t = time.monotonic()
    os.kill(int(ptp.read("ptp4l.pid")), signal.SIGKILL)
    done.join(60)
    took = time.monotonic() - t
    assert took < 20, f"the streams waited {took:.0f} s for a ptp4l that was gone"
    assert ptp_status(fppd)["lockedAtStart"] is False
    assert NO_LOCK in warnings(fppd)


def test_fppd_stops_while_an_apply_waits_for_the_lock(fppd, ptp):
    """fppd is stopped while an "AES67 Apply" waits up to 30 s for ptp4l to
    lock: the wait ends and fppd exits. The wait looked for a flag that is set
    only after the HTTP server has gone, which waits for the Apply's request,
    so the stop took the whole 30 s.

    Regression: 25fc95e06."""
    import threading
    ptp.answer(port_state="LISTENING", gm_present="false")
    write_config(fppd)
    start(fppd, ptp)
    ptp.answer(port_state="UNCALIBRATED", gm_present="true", master_offset=5000000)
    write_config(fppd, ptpLockWaitMs=30000, ptpDomain=4)

    def ask():
        try:
            fppd.command("AES67 Apply", timeout=60)
        except Exception:
            pass  # fppd may go before it answers

    asked = threading.Thread(target=ask)
    asked.start()
    fppd.wait_for(lambda: "waiting for PTP — UNCALIBRATED" in fppd.log(), timeout=20,
                  what="the apply to wait for the lock")
    t = time.monotonic()
    fppd.exit_expected = True
    rc = fppd.stop(timeout=60)
    took = time.monotonic() - t
    asked.join(30)
    assert rc == 0 and not fppd.sanitizer_reports(), f"fppd exited with {rc}\n{fppd.tail()}"
    assert not ptp.running(), "ptp4l was left running"
    assert took < 15, f"fppd took {took:.0f} s to stop"


def test_the_self_test_says_whose_clock_the_streams_run_on(fppd, ptp):
    """/aes67/test names the grandmaster: the one this box follows, with the
    address it announces from; one behind a boundary clock; this box itself
    when it holds the role; and with PTP off, that it is off."""
    gm = "AA-BB-CC-FF-FE-DD-EE-FF"

    def clock():
        t = {t["test"]: t for t in fppd.get("/aes67/test", timeout=30)["tests"]}["ptp_grandmaster"]
        return t["passed"], t["message"]

    def says(*parts):
        return fppd.wait_for(lambda: (c := clock()) and all(p in c[1] for p in parts) and c, timeout=20,
                             interval=0.5, what=f"the self-test to say {parts}")
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.ddeeff", master_offset=100)
    write_config(fppd, ptpDomain=5)
    start(fppd, ptp)
    fppd.wait_for(lambda: "PTP announce listener thread started" in fppd.log(), timeout=10,
                  what="the Announce listener")
    # Again until heard: the listener's socket is opened just after that line.
    fppd.wait_for(lambda: announce("127.0.0.6", gm, 1, domain=5) or "via boundary clock 127.0.0.6" in clock()[1],
                  timeout=20, interval=0.5, what="the boundary clock's address")
    announce("127.0.0.5", gm, 0, domain=5)
    ok, message = says(gm, " at 127.0.0.5", "SLAVE", "domain 5")
    assert ok and "holds the role" not in message, message
    ptp.answer(port_state="MASTER", gm_present="false")
    assert says("this node holds the role", "MASTER")[0]
    write_config(fppd, ptpEnabled=False)
    apply(fppd)
    assert says("PTP is disabled")[0]


def sdp_of(packet):
    """The SDP in a SAP announcement, or None for a deletion."""
    return None if packet[0] & 0x04 else packet[packet.index(b"\0", 8) + 1:].decode()


def test_a_new_grandmaster_is_announced_to_the_receivers(fppd, audio, ptp):
    """A SAP-announcing sender following one grandmaster is announced with
    that clock's identity. When another takes over, a new announcement goes
    out within seconds, not at the next half minute, naming the new clock
    under a higher session version; receivers refuse a stream whose clock
    is not the one they are locked to."""
    from capture import UdpCapture
    from test_aes67_sdp_identity import SAP_SENDER
    from test_aes67_wire import start_sender
    from test_output_protocols import default_route_interface

    def announced(cap, clock):
        """The last announcement naming `clock`: (when, version), or None."""
        found = [(t, int(sdp.split("\r\n")[1].split()[2])) for t, _, _, p in cap.snapshot()
                 if (sdp := sdp_of(p)) and f"ts-refclk:ptp=IEEE1588-2008:{clock}:" in sdp]
        return found[-1] if found else None
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.000001", master_offset=100)
    with UdpCapture(9875, iface=default_route_interface()) as cap:
        start_sender(fppd, audio, env=ptp.env(), instances=SAP_SENDER)
        first = fppd.wait_for(lambda: announced(cap, "AA-BB-CC-FF-FE-00-00-01"), timeout=20,
                              what="the stream to be announced")
        ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.000002", master_offset=100)
        t = time.monotonic()
        second = fppd.wait_for(lambda: announced(cap, "AA-BB-CC-FF-FE-00-00-02"), timeout=20,
                               what="the new grandmaster to be announced")
    assert second[0] - t < 20 and second[1] > first[1], f"versions {first[1]}, then {second[1]}"


def test_the_streams_run_with_the_ptp_and_sap_ports_taken(fppd, audio, ptp):
    """Another program on this box holds the PTP and SAP ports for itself
    (another AES67 daemon, say): the sender still streams, its status
    answers with the grandmaster but no address for it, and fppd stops
    cleanly."""
    from rtp_capture import RtpCapture
    from test_aes67_sdp_identity import SAP_SENDER
    from test_aes67_wire import start_sender, window
    ptp.answer(port_state="SLAVE", gm_present="true", gm_identity="aabbcc.fffe.ddeeff", master_offset=100)
    held = []
    try:
        for port in (320, 9875):
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.bind(("0.0.0.0", port))
            held.append(s)
        with RtpCapture(5004) as cap:
            start_sender(fppd, audio, env=ptp.env(), instances=SAP_SENDER)
            pk = window(cap, 2)
        fppd.wait_for(lambda: "bind to port 320 failed" in fppd.log() and "SAP recv: bind failed" in fppd.log(),
                      timeout=10, what="both ports to be refused (precondition)")
        announce("127.0.0.5", "AA-BB-CC-FF-FE-DD-EE-FF", 0)
        st = fppd.get("/aes67/status")
    finally:
        for s in held:
            s.close()
    assert len(pk) > 1700, f"{len(pk)} packets in 2 s"
    assert st["ptp"]["grandmasterId"] == "AA-BB-CC-FF-FE-DD-EE-FF" and not st["ptp"]["grandmasterAddress"], st["ptp"]
    assert not st.get("discoveredStreams"), st
