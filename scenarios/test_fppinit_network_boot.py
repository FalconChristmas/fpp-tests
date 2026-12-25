"""fppinit's network bring-up at boot: the DHCP server's lease settings and a
pending lease reset, a hostapd that won't stop, Wi-Fi power saving, and a
USB network adapter whose USB link has died.

Run in the fppinit sandbox (fppinit.py). What is checked is what fppinit
decides -- the files it writes and the commands it runs, as the stubs
record them -- not what a kernel or a radio then does with them.
"""

import contextlib
import os
import re
import subprocess
import time

import pytest

from fppinit import MEDIA, Link, fppinit  # noqa: F401 -- the fixture
from test_fppinit import assert_clean

LEASE_DIR = "/var/lib/systemd/network/dhcp-server-lease"


def interface_file(**fields):
    return "".join(f'{k}="{v}"\n' for k, v in fields.items())


def run(sb, action, *args, net=False, timeout=300):
    """fppinit <action> in the sandbox, its media directory also at
    /home/fpp/media, where fppinit read it before FPP_MEDIA_DIR (e930dec80):
    these fixes' parents are older. net: in a network namespace of its own,
    so the box has no network but what the scenario fakes."""
    argv = ["/opt/fpp/src/fppinit", action, *args]
    return sb._run((["unshare", "--net"] if net else []) + argv, timeout=timeout, media_home=True)


def with_config_dirs(sb):
    """The directories setupNetwork writes into, which the container image
    may not have (fppinit writes the files, it doesn't make the dirs), and
    none of the files a configured machine's own fppinit wrote there: each
    run would find them no longer wanted, a change of the network config."""
    for d in ("/etc/wpa_supplicant", "/etc/systemd/network", "/etc/hostapd"):
        sb.root_file(d + "/.fpp-test", "")
    sb.clear("/etc/systemd/network/10-*.network", "/etc/wpa_supplicant/wpa_supplicant-wl*.conf",
             "/etc/hostapd/hostapd.conf")


def test_a_dhcp_server_interface_keeps_its_leases_for_eight_hours(fppinit):
    """An interface that runs a DHCP server gets a [DHCPServer] section
    that persists its leases and hands them out for 8 hours.

    Regression: a1f1ec93e. The section set only the pool, so the leases
    took systemd's 1 hour default."""
    with_config_dirs(fppinit)
    fppinit.write("config/interface.eth0",
                  interface_file(INTERFACE="eth0", PROTO="static", ADDRESS="192.168.40.1",
                                 NETMASK="255.255.255.0", DHCPSERVER="1"))
    assert_clean(run(fppinit, "setupNetwork", net=True))
    net = fppinit.written("/etc/systemd/network/10-eth0.network")
    assert net is not None and "[DHCPServer]" in net, net
    server = net.split("[DHCPServer]", 1)[1]
    for line in ("PersistLeases=yes", "DefaultLeaseTimeSec=8h", "MaxLeaseTimeSec=8h"):
        assert line + "\n" in server, net


PROXY_FILE = "config/dhcp-proxy-config.conf"


def test_a_dhcp_server_interface_gets_proxy_rules_for_its_subnet(fppinit):
    """The control: a static interface running the DHCP server gets the
    rewrite rules that proxy /proxy/<host> to the players on its subnet, and
    Apache is reloaded to take them."""
    with_config_dirs(fppinit)
    fppinit.service("apache2", active=True)
    fppinit.write("config/interface.eth0",
                  interface_file(INTERFACE="eth0", PROTO="static", ADDRESS="192.168.40.1",
                                 NETMASK="255.255.255.0", DHCPSERVER="1"))
    assert_clean(run(fppinit, "setupNetwork", net=True))
    rules = fppinit.media_file(PROXY_FILE)
    assert "RewriteRule ^192.168.40.([0-9:]*)$  http://192.168.40.$1/" in rules, rules
    assert "systemctl reload-or-restart apache2" in fppinit.calls(), fppinit.calls()


def test_an_interface_that_gets_its_address_by_dhcp_gets_no_proxy_rule(fppinit):
    """An interface set to DHCP with the DHCP server also ticked (an
    Advanced save, a restored backup, a hand-edited file) runs no DHCP
    server, so it gets no proxy rule and Apache is left alone.

    Regression: 6f74fa6f3. The rule was written before PROTO was looked at,
    from the empty ADDRESS of a DHCP interface: "RewriteRule
    ^.([0-9:]*)$ http://.$1/", a junk rule in dhcp-proxy-config.conf, and
    an Apache reload on every boot."""
    with_config_dirs(fppinit)
    fppinit.service("apache2", active=True)
    fppinit.write("config/interface.eth0",
                  interface_file(INTERFACE="eth0", PROTO="dhcp", DHCPSERVER="1"))
    assert_clean(run(fppinit, "setupNetwork", net=True))
    rules = fppinit.media_file(PROXY_FILE) if fppinit.media_exists(PROXY_FILE) else ""
    assert "RewriteRule" not in rules, rules
    assert "systemctl reload-or-restart apache2" not in fppinit.calls(), fppinit.calls()


def test_a_pending_lease_reset_clears_the_dhcp_servers_leases_at_boot(fppinit):
    """Reset Config's network area leaves config/dhcpLeaseResetPending; the
    next boot's start step removes systemd-networkd's lease files and the
    marker, and leaves alone what isn't a lease.

    Regression: a1f1ec93e. Nothing cleared the leases, which survive a
    reboot since Debian 13 keeps them on disk, so a reset box went on
    handing old clients their old addresses."""
    with_config_dirs(fppinit)
    fppinit.write("config/dhcpLeaseResetPending", "1\n")
    for name in ("eth0", "wlan0"):
        fppinit.root_file(f"{LEASE_DIR}/{name}", '{"Leases":[]}\n')
    assert_clean(run(fppinit, "start", net=True))
    assert not fppinit.media_exists("config/dhcpLeaseResetPending"), "the marker was left"
    left = [n for n in ("eth0", "wlan0") if fppinit.written(f"{LEASE_DIR}/{n}") is not None]
    assert not left, f"lease files left behind: {left}"


def test_a_hostapd_that_will_not_stop_is_killed_and_setup_goes_on(fppinit):
    """Leaving tethering (a hostapd config is left over and hostapd is
    running) with a hostapd whose stop never finishes: setupNetwork gives
    the stop 10 s, kills hostapd, and returns.

    Regression: ffebdfa3d. The stop was waited for without a bound, so
    fppinit -- and the Network page's Restart Network request that runs
    it -- hung for as long as hostapd did."""
    with_config_dirs(fppinit)
    fppinit.root_file("/etc/hostapd/hostapd.conf", "interface=wlan0\n")
    fppinit.settings(EnableTethering="2")
    fppinit.service("hostapd", enabled=True, active=True)
    fppinit.stop_hang("hostapd", 3600)
    began = time.monotonic()
    try:
        r = run(fppinit, "setupNetwork", net=True, timeout=90)
    except subprocess.TimeoutExpired:
        pytest.fail(f"setupNetwork still hadn't returned after 90 s; calls: {fppinit.calls()}")
    took = time.monotonic() - began
    assert_clean(r)
    calls = fppinit.calls()
    assert [c for c in calls if c.startswith("systemctl") and "stop hostapd" in c], \
        f"hostapd was never stopped, so this proves nothing: {calls}"
    assert [c for c in calls if c.startswith("systemctl kill") and "SIGKILL" in c and "hostapd" in c], \
        f"hostapd was never killed: {calls}"
    assert took < 60, f"setupNetwork took {took:.0f} s"


IW = "#!/bin/sh\nprintf '%s\\n' \"iw $*\" >> /fppinit-calls.log\n"


@contextlib.contextmanager
def wireless_dummies(*names):
    """Dummy interfaces named like Wi-Fi adapters, each with an IPv4 and an
    IPv6 address, so getifaddrs() lists each one three times."""
    made = []
    try:
        for i, name in enumerate(names):
            r = subprocess.run(["ip", "link", "add", name, "type", "dummy"], capture_output=True, text=True)
            if r.returncode:
                pytest.skip(f"cannot add a dummy interface: {r.stderr.strip()}")
            made.append(name)
            subprocess.run(["ip", "addr", "add", f"10.254.{70 + i}.1/24", "dev", name], check=True)
            subprocess.run(["ip", "-6", "addr", "add", f"fd00:254:{70 + i}::1/64", "dev", name, "nodad"],
                           check=True)
            subprocess.run(["ip", "link", "set", name, "up"], check=True)
        yield
    finally:
        for name in made:
            subprocess.run(["ip", "link", "del", name], capture_output=True)


def test_boot_turns_off_wifi_power_saving_once_per_adapter(fppinit):
    """postNetwork turns 802.11 power saving off on every wireless
    interface, with one iw call per interface though each has an IPv4 and
    an IPv6 address as well as its link.

    Regression: 06d70729c. disableWLANPowerManagement() was never called,
    so power saving stayed at whatever the driver chose; and it walked
    getifaddrs() entry by entry, one per address family, so it would have
    run iw up to three times for each adapter."""
    fppinit.root_file("/usr/sbin/iw", IW)
    fppinit.settings(bootDelay="0", EnableTethering="2")
    with wireless_dummies("wlan0", "wlan1"):
        r = run(fppinit, "postNetwork")
    assert_clean(r)
    power = [c for c in fppinit.calls() if c.startswith("iw ") and "power_save off" in c]
    assert sorted(power) == ["iw dev wlan0 set power_save off", "iw dev wlan1 set power_save off"], \
        f"{power}; all calls: {fppinit.calls()}"


# A USB Wi-Fi adapter on port 1-1 whose link has died below the driver: its
# netdev is there, without carrier, and the kernel log is full of -EPROTO
# against the port.
USB_DEVICE = "/tmp/fpp-usb/usb1/1-1/1-1:1.0"


def wedged_adapter(sb, log_port="1-1"):
    """wlan0 on USB port 1-1, configured as a Wi-Fi client, with no carrier;
    the box has no other network (the run is in a network namespace of its
    own). The kernel log has USB protocol errors against `log_port`."""
    sb.root_file(USB_DEVICE + "/uevent", "DEVTYPE=usb_interface\n")
    sb.fake_path("/sys/class/net", {
        "lo/carrier": "1\n", "lo/flags": "0x9\n",
        "wlan0/carrier": "0\n", "wlan0/flags": "0x1003\n", "wlan0/wireless/.keep": "",
        "wlan0/device": Link(USB_DEVICE),
    })
    sb.fake_path("/sys/bus/usb/drivers/usb", {"bind": "", "unbind": ""})
    errors = "".join(f"[   {12 + i}.000000] usb {log_port}: device descriptor read/64, error -71\n"
                     for i in range(8))
    sb.root_file("/usr/bin/dmesg", "#!/bin/sh\ncat <<'EOF'\n" + errors + "EOF\n")
    sb.write("config/interface.wlan0",
             interface_file(INTERFACE="wlan0", PROTO="dhcp", SSID="TestNet", PSK="testpass123"))
    sb.settings(bootDelay="0")


def boot(sb, action="postNetwork", *args):
    return run(sb, action, *args, net=True)


def reboots(sb):
    return [c for c in sb.calls() if c.startswith("systemctl") and "reboot" in c]


def usb_resets(sb):
    """Ports written to the usb driver's unbind/bind, the re-enumeration the
    reboot replaced (c33c76e64)."""
    return (sb.faked("/sys/bus/usb/drivers/usb", "unbind") + sb.faked("/sys/bus/usb/drivers/usb", "bind")).split()


@pytest.mark.parametrize("case", ["wedged", "errors-on-another-port", "tethering"])
def test_a_wedged_usb_wifi_adapter_reboots_the_box(fppinit, case):
    """A USB Wi-Fi adapter with no carrier, no other network, and USB
    protocol errors against its own port in this boot's kernel log: the
    boot's postNetwork step asks for a forced reboot, without waiting for
    it, and counts the attempt in /var/tmp. With the errors against another
    port, or with tethering configured (no upstream network is expected),
    it doesn't.

    Regression: 06b8205c0. The recovery unbound and rebound the adapter on
    the usb driver, which on a real wedge fails its descriptor reads every
    time; the box stayed unreachable until someone power cycled it."""
    wedged_adapter(fppinit, log_port="2-1" if case == "errors-on-another-port" else "1-1")
    if case == "tethering":
        fppinit.settings(EnableTethering="1", TetherInterface="wlan0")
    r = boot(fppinit)
    assert_clean(r)
    if case != "wedged":
        assert not reboots(fppinit), f"{case}: rebooted: {fppinit.calls()}"
        return
    assert [c for c in reboots(fppinit) if "--force --force reboot" in c], \
        f"no forced reboot was asked for; resets {usb_resets(fppinit)}; calls: {fppinit.calls()}\n" \
        + r.stdout[-2000:]
    count = fppinit.written("/var/tmp/fpp-usbnet-wedge-reboots")
    assert count is not None and count.split()[0] == "1", count


def test_a_carrier_change_handler_never_resets_a_wedged_adapter(fppinit):
    """With the same dead adapter, `fppinit checkForTether wlan0` -- which
    networkd-dispatcher runs on every carrier change -- neither reboots nor
    re-enumerates anything, while the boot's postNetwork step does reset
    it (the control: this is a signature the recovery acts on).

    Regression: 25772b274. The re-enumeration was reachable from every
    caller of waitForInterfacesUp(), checkForTether included; a reset is a
    carrier change, so the dispatcher reset the adapter again every few
    seconds for as long as the box was up."""
    wedged_adapter(fppinit)
    fppinit.settings(EnableTethering="2")
    fppinit.service("fpp_postnetwork", active=True)
    for _ in range(2):
        assert_clean(boot(fppinit, "checkForTether", "wlan0"))
        assert not reboots(fppinit), f"checkForTether rebooted: {fppinit.calls()}"
        assert not usb_resets(fppinit), f"checkForTether re-enumerated USB {usb_resets(fppinit)}"
    assert_clean(boot(fppinit))
    assert reboots(fppinit) or usb_resets(fppinit), \
        f"postNetwork didn't reset the adapter either, so this proves nothing: {fppinit.calls()}"


def network_ports(sb, **ports):
    """/sys/class/net with lo and the given ports, each a real device:
    name="wired" (no carrier yet) or "wifi" (an adapter, no carrier)."""
    net = {"lo/carrier": "1\n", "lo/flags": "0x9\n"}
    for name, kind in ports.items():
        sb.root_file(f"/tmp/fpp-dev/{name}/uevent", "")
        net.update({f"{name}/carrier": "0\n", f"{name}/flags": "0x1003\n",
                    f"{name}/device": Link(f"/tmp/fpp-dev/{name}")})
        if kind == "wifi":
            net[f"{name}/wireless/.keep"] = ""
    sb.fake_path("/sys/class/net", net)


@contextlib.contextmanager
def carrier_after(sb, port, seconds):
    """Give `port` carrier `seconds` after the next run starts, as a cable
    that takes that long to autonegotiate does."""
    import glob
    import threading
    stop = threading.Event()

    def link():
        began = time.monotonic()
        while not stop.is_set():
            files = glob.glob(f"{sb.dir}/run-*/fake-0/{port}/carrier")
            if files and time.monotonic() - began >= seconds:
                with open(max(files, key=os.path.getmtime), "w") as f:
                    f.write("1\n")
                return
            time.sleep(0.05)
    t = threading.Thread(target=link, daemon=True)
    t.start()
    try:
        yield
    finally:
        stop.set()
        t.join()


def test_a_wired_port_still_negotiating_is_waited_for(fppinit):
    """A wired port without carrier may still be autonegotiating: the wait
    for the network does not write it off once the interfaces have held
    still, and when carrier comes 5.5 s in, it goes on to wait for the
    address.

    Regression: 83a24f448. A wired port with no carrier 4 s after the
    interfaces settled was taken for no cable, so a Pi 5 against a gigabit
    switch (carrier at 3-5 s) started tethering, then tore it down when
    DHCP landed."""
    with_config_dirs(fppinit)
    network_ports(fppinit, eth0="wired")
    fppinit.settings(bootDelay="0")
    with carrier_after(fppinit, "eth0", 5.5):
        r = run(fppinit, "setupNetwork", net=True)
    assert_clean(r)
    out = r.stdout + r.stderr
    assert "nothing can get an address" not in out, out[-3000:]
    assert "seconds for network interfaces to have link" in out, \
        f"the wait gave up before eth0 got carrier:\n{out[-3000:]}"


def test_a_board_with_nothing_to_get_an_address_stops_waiting_early(fppinit):
    """With no wired port and no Wi-Fi adapter configured as a client (a
    Wi-Fi adapter that can only be the tether AP), the wait for the network
    ends once the interfaces have held still for a few seconds, rather than
    after half its timeout (7 s for setupNetwork).

    Regression: f61c30ec7. Such a board, which can only ever tether, sat
    out the wait for link before tethering came up."""
    with_config_dirs(fppinit)
    network_ports(fppinit, wlan0="wifi")
    fppinit.settings(bootDelay="0")
    r = run(fppinit, "setupNetwork", net=True)
    assert_clean(r)
    out = r.stdout + r.stderr
    m = re.search(r"No network interfaces with link detected after waiting for (\d+) ms", out)
    assert m, f"the wait for link did not give up:\n{out[-3000:]}"
    assert "nothing can get an address" in out, out[-3000:]
    assert int(m.group(1)) <= 5000, f"waited {m.group(1)} ms for a link nothing could get"


def test_a_skipped_boot_delay_ends_at_once(fppinit):
    """A fixed boot delay shows a countdown (tmp/boot_delay) and ends
    within moments of the UI asking to skip it (tmp/boot_delay_skip), which
    it removes along with the countdown.

    Regression: 12f1affaa. The delay slept in 30 s chunks and looked for
    the skip only between them, so Skip in the UI took up to 30 s.

    Regression: 5a47c9d99. The "Sleeping for" message printed the delay
    with %s, and fppinit crashed on any fixed boot delay."""
    import threading
    fppinit.settings(bootDelay="30")
    delay = os.path.join(fppinit.media, "tmp", "boot_delay")
    skip = os.path.join(fppinit.media, "tmp", "boot_delay_skip")
    took = []

    def press_skip():
        began = time.monotonic()
        while not os.path.exists(delay):
            if time.monotonic() - began > 60:
                return
            time.sleep(0.05)
        time.sleep(1)
        open(skip, "w").close()
        pressed = time.monotonic()
        while os.path.exists(skip) and time.monotonic() - pressed < 60:
            time.sleep(0.05)
        took.append(time.monotonic() - pressed)
    t = threading.Thread(target=press_skip, daemon=True)
    t.start()
    r = run(fppinit, "postNetwork", net=True)
    t.join()
    assert_clean(r)
    assert took, f"no boot delay countdown was shown, so this proves nothing:\n{r.stdout[-3000:]}"
    assert took[0] < 3, f"the boot delay took {took[0]:.1f} s to act on the skip"
    assert not os.path.exists(delay), "the countdown was left for the UI to show"


def test_no_boot_delay_clears_a_stale_countdown(fppinit):
    """With the boot delay off (0), the boot clears a countdown and a skip
    request left from before, so the UI shows no delay.

    Regression: 12f1affaa. bootDelay 0 left both files, and the UI went on
    showing a boot delay warning."""
    fppinit.settings(bootDelay="0")
    fppinit.write("tmp/boot_delay", "1767225600,30")
    fppinit.write("tmp/boot_delay_skip", "")
    assert_clean(run(fppinit, "postNetwork", net=True))
    left = [f for f in ("tmp/boot_delay", "tmp/boot_delay_skip") if fppinit.media_exists(f)]
    assert not left, f"left behind: {left}"


@pytest.mark.parametrize("port", ["none", "eth0-without-carrier"])
def test_auto_boot_delay_does_not_wait_for_the_time_with_no_network(fppinit, port):
    """In the automatic boot delay mode, a box whose clock is behind its
    image's build date (faketime, as an RTC-less board boots) but that has
    no network that could reach a time server -- no interface at all, or an
    eth0 without carrier -- does not wait for the time, and clears the
    countdown the UI shows.

    Regressions: 8d2298610 (a box with no network sat out the whole
    5-minute wait for the time), 27f686a8d (an interface without carrier
    counted as a network to wait for) and a53f32dd6 (skipping the wait left
    the UI's countdown up)."""
    fppinit.settings(LogLevel="info")  # bootDelay unset: automatic
    fppinit.root_file("/etc/fpp/rfs_version", "v2026-06\n")
    fppinit.write("tmp/boot_delay", "1577836800,auto")
    setup = ""
    if port != "none":
        fppinit.fake_path("/sys/class/net", {"lo/carrier": "1\n", "lo/flags": "0x9\n",
                                             "eth0/carrier": "0\n", "eth0/flags": "0x1003\n"})
        setup = "ip link add eth0 type veth peer name eth0p && ip link set eth0 up && "
    import glob
    lib = glob.glob("/usr/lib/*/faketime/libfaketime.so.1")
    if not lib:
        pytest.skip("no libfaketime")
    # The library itself: the faketime wrapper needs a /dev/shm the sandbox
    # lacks. NO_FAKE_STAT keeps rfs_version's real (2026) timestamp. In an
    # ASan build it comes before the ASan runtime, which ASan refuses unless
    # told not to check (it intercepts nothing ASan does).
    clock = (f"LD_PRELOAD={lib[0]} FAKETIME='@2020-01-01 00:00:00' DONT_FAKE_MONOTONIC=1 NO_FAKE_STAT=1 "
             "ASAN_OPTIONS=\"$ASAN_OPTIONS:verify_asan_link_order=0\"")
    began = time.monotonic()
    r = None
    try:
        r = fppinit._run(["unshare", "--net", "sh", "-c",
                          setup + f"exec env {clock} /opt/fpp/src/fppinit postNetwork"],
                         timeout=150, media_home=True)
    except subprocess.TimeoutExpired:
        pass
    assert r is not None, f"postNetwork was still waiting after 150 s ({port})"
    took = time.monotonic() - began
    assert_clean(r)
    out = r.stdout + r.stderr
    assert took < 90, f"postNetwork took {took:.0f} s with no network ({port}):\n{out[-3000:]}"
    assert "Waiting until system date" not in out, out[-3000:]
    assert not fppinit.media_exists("tmp/boot_delay"), "the countdown was left for the UI to show"


def test_the_time_is_set_once_the_network_has_an_address(fppinit):
    """In the automatic boot delay mode, with the clock behind the image's
    build date, postNetwork waits for an address first and only then asks the
    time server (chrony.conf's first server) for the time: an eth0 that
    gets its address 3 s in is followed by an SNTP query, not skipped.

    Regression: 5a38493b3. The time sync ran before the wait for the
    network, found no interface that could reach a server, and gave up, so
    a box with no RTC started its show with the wrong time.

    Regression: 38f0e5a55. The automatic delay measured the wait from the
    settings file's creation time, not the current time, so a box whose
    clock was behind skipped the quick SNTP set.

    Also 5fc3d79c2, which replaced the wait for the time with the quick
    SNTP set this checks."""
    import glob
    lib = glob.glob("/usr/lib/*/faketime/libfaketime.so.1")
    if not lib:
        pytest.skip("no libfaketime")
    fppinit.settings(LogLevel="info")  # bootDelay unset: automatic
    fppinit.root_file("/etc/fpp/rfs_version", "v2026-06\n")
    fppinit.root_file("/etc/chrony/chrony.conf", "server 10.99.0.2 iburst\n")
    fppinit.root_file("/tmp/sntp-responder.py",
                      "import socket\n"
                      "s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)\n"
                      "s.bind(('0.0.0.0', 123))\n"
                      "while True:\n"
                      "    data, peer = s.recvfrom(512)\n"
                      f"    open('{MEDIA}/tmp/sntp-query', 'a').write('%d\\n' % len(data))\n")
    clock = (f"LD_PRELOAD={lib[0]} FAKETIME='@2020-01-01 00:00:00' DONT_FAKE_MONOTONIC=1 NO_FAKE_STAT=1 "
             "ASAN_OPTIONS=\"$ASAN_OPTIONS:verify_asan_link_order=0\"")
    r = fppinit._run(["unshare", "--net", "sh", "-c",
                      "ip link set lo up && ip link add eth0 type veth peer name eth0p && ip link set eth0 up && ip link set eth0p up && "
                      f"python3 /tmp/sntp-responder.py 2> {MEDIA}/tmp/responder.err & "
                      "(sleep 3; ip addr add 10.99.0.2/24 dev eth0) & "
                      f"exec env {clock} /opt/fpp/src/fppinit postNetwork"], timeout=200, media_home=True)
    assert_clean(r)
    out = r.stdout + r.stderr
    assert "doing a quick SNTP set from 10.99.0.2" in out, out[-3000:]
    err = fppinit.media_file("tmp/responder.err") if fppinit.media_exists("tmp/responder.err") else ""
    assert fppinit.media_exists("tmp/sntp-query"), f"the time server was never asked (responder: {err!r}):\n{out[-1500:]}"


def networkd_file(sb, name="eth0"):
    """10-<name>.network as {section: [lines]}."""
    text = sb.written(f"/etc/systemd/network/10-{name}.network")
    assert text is not None, f"no network file for {name}"
    sections, lines = {}, None
    for line in text.splitlines():
        if line.startswith("["):
            assert line not in sections, f"two {line} sections:\n{text}"
            lines = sections[line.strip("[]")] = []
        elif line:
            lines.append(line)
    return sections


def test_a_static_address_comes_up_with_its_dns_gateway_and_metric(fppinit):
    """A player with a static address, two DNS servers, a gateway and a
    route metric gets all of them in the networkd file written at boot; a
    second, DHCP, interface gets the DNS servers and no route to that
    gateway.

    No other scenario reads a static interface's route or DNS: a line lost
    here is a player that can't be reached, or can't reach anything, after
    its next boot."""
    with_config_dirs(fppinit)
    fppinit.write("config/dns", 'DNS1="192.168.40.53"\nDNS2="9.9.9.9"\n')
    fppinit.write("config/gateway", 'GATEWAY="192.168.40.254"\n')
    fppinit.write("config/interface.eth0",
                  interface_file(INTERFACE="eth0", PROTO="static", ADDRESS="192.168.40.7",
                                 NETMASK="255.255.252.0", ROUTEMETRIC="200"))
    fppinit.write("config/interface.eth1", interface_file(INTERFACE="eth1", PROTO="dhcp"))
    assert_clean(run(fppinit, "setupNetwork", net=True))
    dns = ["DNS=192.168.40.53", "DNS=9.9.9.9"]
    net = networkd_file(fppinit)
    assert net["Match"] == ["Name=eth0", "Type=ether"], net
    assert [x for x in net["Network"] if x.startswith("DNS=")] == dns, net
    assert [x for x in net["Network"] if x.startswith(("Address=", "DHCP="))] == ["Address=192.168.40.7/22"], net
    assert net["Route"] == ["Gateway=192.168.40.254", "Metric=200"], net
    other = networkd_file(fppinit, "eth1")
    assert [x for x in other["Network"] if x.startswith(("DNS=", "Address=", "DHCP="))] == [*dns, "DHCP=yes"], other
    assert "Route" not in other, other


def test_a_gateway_saved_on_an_interface_becomes_the_players_gateway(fppinit):
    """A config from before the gateway was one setting for the player has
    GATEWAY in the interface's file. The boot moves it to config/gateway,
    keeps every other line of the interface's file, and routes through it;
    the next boot changes neither file. A gateway set for the player is not
    replaced by an interface's.

    Without it an upgraded player with a static address has no way out of
    its own subnet."""
    with_config_dirs(fppinit)
    keep = interface_file(INTERFACE="eth0", PROTO="static", ADDRESS="192.168.40.7")
    rest = interface_file(NETMASK="255.255.255.0", DHCPSERVER="0")
    fppinit.write("config/interface.eth0", keep + 'GATEWAY="192.168.40.1"\n' + rest)
    for _ in range(2):
        assert_clean(run(fppinit, "setupNetwork", net=True))
        assert fppinit.media_file("config/gateway") == 'GATEWAY="192.168.40.1"\n'
        assert fppinit.media_file("config/interface.eth0") == keep + rest
        assert networkd_file(fppinit)["Route"] == ["Gateway=192.168.40.1"]

    fppinit.write("config/interface.eth0", keep + 'GATEWAY="192.168.40.99"\n' + rest)
    assert_clean(run(fppinit, "setupNetwork", net=True))
    assert fppinit.media_file("config/gateway") == 'GATEWAY="192.168.40.1"\n'
    assert networkd_file(fppinit)["Route"] == ["Gateway=192.168.40.1"]
