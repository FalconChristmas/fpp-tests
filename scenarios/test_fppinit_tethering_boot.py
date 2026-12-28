"""fppinit's network setup and tethering decisions in cases that need no
Wi-Fi hardware: no config directory, a fresh install that enables
tethering, and a cable that is plugged in.

Run in the fppinit sandbox (fppinit.py), in a network namespace of its own
where a scenario says so: what is checked is the files written, not what
an access point then does.
"""

import os
import shutil

import pytest

from fppinit import MEDIA, Link, fppinit  # noqa: F401 -- the fixture
from test_fppinit import assert_clean
from test_fppinit_network_boot import network_ports, run, with_config_dirs

HOSTAPD_CONF = "/etc/hostapd/hostapd.conf"
TETHER_NETWORK = "/etc/systemd/network/10-wlan0.network"


def test_setup_network_with_no_config_directory_completes(fppinit):
    """With no config directory in the media directory at all, setupNetwork
    still finishes instead of throwing from the directory iterator.

    Regression: 76ae6a363. A fresh install has no config directory yet,
    and the exception ended fppinit before the rest of its boot."""
    with_config_dirs(fppinit)
    shutil.rmtree(os.path.join(fppinit.media, "config"))
    fppinit.settings(bootDelay="0")
    r = run(fppinit, "setupNetwork", net=True)
    assert_clean(r)
    assert "filesystem error" not in r.stdout + r.stderr, r.stdout[-2000:]


def test_enabled_tethering_with_no_interface_files_writes_the_access_point(fppinit):
    """EnableTethering=1 on a box with no interface config files (a fresh
    install) still gets a hostapd.conf and a .network file with a DHCP
    server for the tether interface.

    Regression: a55f6341d (its setupNetwork half; boot runs setupNetwork alone,
    the setupNetwork action goes on to tether). The tether files were only written from an
    interface config, so a fresh install never offered its access point."""
    with_config_dirs(fppinit)
    shutil.rmtree(os.path.join(fppinit.media, "config"))
    fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="wlan0")
    network_ports(fppinit, wlan0="wifi")
    # "start" sets the network up from the config alone: setupNetwork's own
    # action goes on to the tethering step, which writes the same files.
    fppinit.root_file("/etc/ssh/.fpp-test", "")
    assert_clean(run(fppinit, "start", net=True))
    assert "interface=wlan0" in (fppinit.written(HOSTAPD_CONF) or ""), fppinit.written(HOSTAPD_CONF)
    net = fppinit.written(TETHER_NETWORK) or ""
    assert "Name=wlan0" in net and "DHCPServer=yes" in net, net
    assert "Address=192.168.8.1/24" in net, net


@pytest.mark.parametrize("saved, want", [
    ({}, ("FPP", "Christmas", "US")),
    ({"TetherSSID": "Lights", "TetherPSK": "longenough", "WifiRegulatoryDomain": "DE"}, ("Lights", "longenough", "DE")),
    ({"TetherSSID": "Lights", "TetherPSK": ""}, ("Lights", "Christmas", "US")),
    ({"TetherSSID": "", "TetherPSK": "longenough"}, ("FPP", "longenough", "US")),
    ({"WifiRegulatoryDomain": ""}, ("FPP", "Christmas", "US")),
], ids=["none_saved", "all_set", "empty_password", "empty_name", "empty_country"])
def test_a_cleared_tether_setting_uses_its_default(fppinit, saved, want):
    """The access point's name, password and country, as the Network page saves
    them, and the country given to the Wi-Fi driver. A cleared field, saved as
    "", stands for the default as much as one never saved.

    Regression, the empty ones: 4fc3c89ea6 (fpp#3356). hostapd.conf got two
    quote characters for a value, too short for a password."""
    with_config_dirs(fppinit)
    fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="wlan0", **saved)
    network_ports(fppinit, wlan0="wifi")
    assert_clean(run(fppinit, "setupNetwork", net=True))
    conf = dict(l.partition("=")[::2] for l in (fppinit.written(HOSTAPD_CONF) or "").splitlines())
    assert tuple(conf.get(k) for k in ("ssid", "wpa_passphrase", "country_code")) == want, conf
    regions = [c for c in fppinit.calls() if "iw reg set" in c]
    assert regions and all(c.endswith(f"iw reg set {want[2]}") for c in regions), regions


def test_an_empty_tether_interface_uses_the_adapter_there_is(fppinit):
    """TetherInterface saved as "" is no choice: the access point goes on the
    one Wi-Fi adapter of the box, whatever it is called.

    Regression: 4fc3c89ea6 (fpp#3356). It was read as a name of two quote
    characters, and wlan0 used in its place, there or not."""
    with_config_dirs(fppinit)
    fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="")
    network_ports(fppinit, wlan1="wifi")
    fppinit.stub_output("iw", "link", "Not connected.\n")
    assert_clean(run(fppinit, "setupNetwork", net=True))
    assert "interface=wlan1" in (fppinit.written(HOSTAPD_CONF) or "").splitlines(), fppinit.written(HOSTAPD_CONF)


def tether_on_a_wired_box(sb, carrier):
    with_config_dirs(sb)
    sb.settings(bootDelay="0", TetherInterface="wlan0")
    network_ports(sb, wlan0="wifi", eth0="wired")
    sb.fake_path("/sys/class/net", {
        "lo/carrier": "1\n", "lo/flags": "0x9\n",
        "eth0/carrier": f"{carrier}\n", "eth0/flags": "0x1003\n", "eth0/device": Link("/tmp/fpp-dev/eth0"),
        "wlan0/carrier": "0\n", "wlan0/flags": "0x1003\n", "wlan0/device": Link("/tmp/fpp-dev/wlan0"),
        "wlan0/wireless/.keep": ""})
    r = run(sb, "setupNetwork", net=True)
    assert_clean(r)
    return r


def test_tethering_waits_for_a_wired_port_with_a_cable(fppinit):
    """A box with no address yet but a wired port with carrier does not bring
    up the tether access point (a lease is on its way); with no cable
    plugged in, it does.

    Regression: 4d165cf8d. Tethering came up on every boot that was
    quicker than DHCP, and a box on a wired network lost it to an AP."""
    tether_on_a_wired_box(fppinit, carrier=0)
    assert fppinit.written(HOSTAPD_CONF), "with no cable, tethering was not enabled, so this proves nothing"

    r = tether_on_a_wired_box(fppinit, carrier=1)
    assert not fppinit.written(HOSTAPD_CONF), f"tethering was enabled with a cable plugged in:\n{r.stdout[-2000:]}"
    assert "has link, not enabling tethering" in r.stdout


def test_a_dhcp_interface_does_not_take_its_hostname_from_the_lease(fppinit):
    """The .network file for a DHCP interface says UseHostname=false, and
    so does the default one the image ships: FPP owns the hostname.

    Regression: 516c4fbdf. networkd set the hostname from the lease through
    systemd-hostnamed and polkit, ~21 s of a BeagleBone's boot to set a
    name FPP had already written."""
    with_config_dirs(fppinit)
    fppinit.write("config/interface.eth0", "INTERFACE=\"eth0\"\nPROTO=\"dhcp\"\n")
    fppinit.settings(bootDelay="0")
    assert_clean(run(fppinit, "setupNetwork", net=True))
    net = fppinit.written("/etc/systemd/network/10-eth0.network") or ""
    assert "[DHCPv4]" in net and "UseHostname=false" in net, net
    with open(os.path.join(fppinit.tree, "etc/systemd/network/50-default.network")) as f:
        assert "UseHostname=false" in f.read()


def announcing(sb, address_after=None, also=""):
    """Run announceIP on a box whose eth0 gets 10.99.0.2 `address_after`
    seconds in (None: no address, ever), with stand-ins for flite and
    pw-play that note what they were given; returns the run. `also` is
    shell, each command ended with &&, to set up other interfaces first."""
    sb.root_file("/usr/bin/flite", f"#!/bin/sh\necho \"flite $*\" >> {MEDIA}/tmp/announced\n")
    sb.root_file("/usr/bin/pw-play", f"#!/bin/sh\necho \"pw-play $*\" >> {MEDIA}/tmp/announced\n")
    sb.root_file("/run/fppd/.keep", "")
    add = "ip addr add 10.99.0.2/24 dev eth0"
    later = f"(sleep {address_after}; {add}) &" if address_after is not None else ""
    return sb._run(["unshare", "--net", "sh", "-c",
                    also + "ip link add eth0 type veth peer name eth0p && ip link set eth0 up && " + later +
                    " exec /opt/fpp/src/fppinit announceIP"], timeout=120, media_home=True)


def test_the_ip_announcement_is_its_own_action_and_waits_for_the_address(fppinit):
    """announceIP speaks the box's addresses -- also when the DHCP lease lands
    a few seconds after it started -- and says so when there is none; boot's
    postNetwork no longer runs flite itself.

    Regressions: ca64544e2 (the announcement moved from postNetwork into
    announceIP, run by its own unit after PipeWire) and 174a54698 (the
    announcement gave up at once when the address was not there yet)."""
    assert_clean(announcing(fppinit, address_after=3))
    said = fppinit.media_file("tmp/announced") if fppinit.media_exists("tmp/announced") else ""
    assert "flite" in said and "I Have Found The Following I P Addresses" in said and "10.99.0.2" in said, \
        f"announced: {said!r}"
    assert "pw-play" in said, said

    os.unlink(os.path.join(fppinit.media, "tmp", "announced"))
    fppinit.settings(bootDelay="0")
    fppinit.root_file("/usr/bin/flite", f"#!/bin/sh\necho \"flite $*\" >> {MEDIA}/tmp/announced\n")
    r = fppinit._run(["unshare", "--net", "sh", "-c",
                      "ip link add eth0 type veth peer name eth0p && ip link set eth0 up && ip addr add 10.99.0.2/24 dev eth0 && "
                      "exec /opt/fpp/src/fppinit postNetwork"], timeout=200, media_home=True)
    assert_clean(r)
    assert not fppinit.media_exists("tmp/announced"), "postNetwork announced the address itself"


def test_the_ip_announcement_leaves_out_the_tether_addresses(fppinit):
    """announceIP speaks the address of the real network, and neither the USB
    gadget's (whatever its address) nor the hotspot's 192.168.8.1 on a wireless
    interface: nobody on the show's network can reach those, and they are the
    same on every box.

    Regression: c2517366e. fpp_boot spoke every address but the loopback; it
    is FPPINIT_Network.cpp's buildIPAnnounceString() now."""
    tether = ("ip link add usb0 type veth peer name usb0p && ip link set usb0 up && "
              "ip addr add 10.99.7.7/24 dev usb0 && "
              "ip link add wlan0 type veth peer name wlan0p && ip link set wlan0 up && "
              "ip addr add 192.168.8.1/24 dev wlan0 && ")
    assert_clean(announcing(fppinit, address_after=0, also=tether))
    said = fppinit.media_file("tmp/announced") if fppinit.media_exists("tmp/announced") else ""
    assert "10.99.0.2" in said, f"announced: {said!r}"
    spoken = [a for a in ("10.99.7.7", "192.168.8.1") if a in said]
    assert not spoken, f"the tether addresses {spoken} were announced: {said!r}"


def test_a_vpn_tunnel_address_does_not_stop_the_fallback_access_point(fppinit):
    """A box with no cable and no network, whose VPN client still holds an
    address on its tunnel (tailscale0, 100.64.1.2), brings up the tether
    access point: a tunnel's address says nothing about a real uplink.

    Regression: fpp e6c170524. Every interface but usb* and lo counted
    as a connection, so a box with Tailscale, WireGuard or similar running
    never offered its fallback access point once it lost its network."""
    with_config_dirs(fppinit)
    fppinit.settings(bootDelay="0", TetherInterface="wlan0")
    network_ports(fppinit, wlan0="wifi", eth0="wired")
    fppinit.fake_path("/sys/class/net", {
        "lo/carrier": "1\n", "lo/flags": "0x9\n",
        "eth0/carrier": "0\n", "eth0/flags": "0x1003\n", "eth0/device": Link("/tmp/fpp-dev/eth0"),
        "wlan0/carrier": "0\n", "wlan0/flags": "0x1003\n", "wlan0/device": Link("/tmp/fpp-dev/wlan0"),
        "wlan0/wireless/.keep": ""})
    # the tunnel, with its address, in the namespace fppinit runs in
    script = ("ip link set lo up && ip link add tailscale0 type dummy && "
              "ip addr add 100.64.1.2/32 dev tailscale0 && ip link set tailscale0 up && "
              "exec /opt/fpp/src/fppinit setupNetwork")
    r = fppinit._run(["unshare", "--net", "sh", "-c", script], timeout=300, media_home=True)
    if r.returncode and "RTNETLINK" in r.stdout + r.stderr:
        pytest.skip(f"cannot add a dummy interface here: {(r.stdout + r.stderr)[-300:]}")
    assert_clean(r)
    assert fppinit.written(HOSTAPD_CONF), \
        f"the tunnel's address counted as a connection and tethering stayed off:\n{r.stdout[-2000:]}"


# ---------------------------------------------------------------------------
# Leaving the fallback access point when the Wi-Fi network comes back
# ---------------------------------------------------------------------------

HOME_SCAN = ("BSS 11:22:33:44:55:66(on wlan0)\n\tfreq: 5180.0\n\tSSID: HomeNet\n"
             "BSS 22:33:44:55:66:77(on wlan0)\n\tfreq: 2437.0\n\tSSID: Neighbour\n")
RETURN_TIMER = "fpp-tether-return"


def on_the_fallback_access_point(sb, scan=HOME_SCAN, stations="", link="Not connected.\n", **settings):
    """A player whose Wi-Fi client didn't connect, so it is the tether AP
    (hostapd running) with its client config, network HomeNet, put away."""
    with_config_dirs(sb)
    sb.settings(bootDelay="0", TetherInterface="wlan0", **settings)
    sb.write("config/interface.wlan0",
             'INTERFACE="wlan0"\nPROTO="dhcp"\nSSID="HomeNet"\nPSK="secret123"\n')
    network_ports(sb, wlan0="wifi")
    sb.service("hostapd", enabled=True, active=True)
    sb.stub_output("iw", "station", stations)
    sb.stub_output("iw", "scan", scan)
    sb.stub_output("iw", "link", link)


def check(sb):
    r = run(sb, "checkTetherReturn", net=True)
    assert_clean(r)
    return r


def fppd_log(sb):
    try:
        with open(os.path.join(sb.media, "logs", "fppd.log")) as f:
            return f.read()
    except FileNotFoundError:
        return ""


def scans(sb):
    return [c for c in sb.calls() if c.startswith("iw ") and " scan" in c]


def test_a_fallback_access_point_watches_for_its_wifi_network(fppinit):
    """The tether AP brought up because nothing connected starts a timer
    that runs "fppinit checkTetherReturn" every minute; one turned on by
    the setting (Enabled) doesn't, as there is nothing to go back to.

    Feature: fpp ec208746e."""
    tether_on_a_wired_box(fppinit, carrier=0)
    starts = [c for c in fppinit.calls() if c.startswith("systemd-run ")]
    assert any(f"--unit={RETURN_TIMER}" in c and c.endswith("checkTetherReturn") for c in starts), starts
    assert any("--on-unit-active=60" in c for c in starts), starts

    with_config_dirs(fppinit)
    fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="wlan0")
    fppinit.root_file("/etc/ssh/.fpp-test", "")
    assert_clean(run(fppinit, "start", net=True))
    assert fppinit.written(HOSTAPD_CONF), "the Enabled AP wasn't brought up, so this proves nothing"
    assert not [c for c in fppinit.calls() if c.startswith("systemd-run ")], fppinit.calls()


def test_the_wifi_network_back_in_range_takes_the_player_off_the_access_point(fppinit):
    """On the fallback AP, with the configured network in a scan from AP
    mode (a directed probe, so a hidden network answers too), the check
    writes the Wi-Fi client config back and stops the AP; once the client
    connects, the timer stops and the log says what happened.

    Feature: fpp ec208746e."""
    on_the_fallback_access_point(fppinit, link="Connected to 11:22:33:44:55:66 (on wlan0)\n")
    check(fppinit)
    sc = scans(fppinit)
    assert sc and "ap-force" in sc[0] and "ssid HomeNet" in sc[0], sc
    wpa = fppinit.written("/etc/wpa_supplicant/wpa_supplicant-wlan0.conf") or ""
    assert 'ssid="HomeNet"' in wpa, wpa
    calls = fppinit.calls()
    assert "systemctl stop hostapd.service" in " ".join(calls), calls
    assert f"systemctl stop {RETURN_TIMER}.timer" in calls, calls
    log = fppd_log(fppinit)
    assert 'Wi-Fi network "HomeNet" is in range again' in log, log[-2000:]
    assert "Left the access point" in log, log[-2000:]
    assert not os.path.exists(os.path.join(fppinit.media, "tmp", "tetherReturn"))


def test_a_failed_join_brings_the_access_point_back_and_backs_off(fppinit):
    """When the network is in range but the client can't join it (a changed
    password), the AP comes back and the next try waits 5 minutes: a check
    a minute later doesn't scan or touch the AP.

    Feature: fpp ec208746e."""
    on_the_fallback_access_point(fppinit, link="Not connected.\n")
    check(fppinit)
    calls = " | ".join(fppinit.calls())
    stop = calls.find("systemctl stop hostapd.service")
    assert stop >= 0, calls
    assert "reload-or-restart hostapd.service" in calls[stop:], f"the AP didn't come back: {calls}"
    assert "trying again in 5 minutes" in fppd_log(fppinit), fppd_log(fppinit)[-2000:]
    with open(os.path.join(fppinit.media, "tmp", "tetherReturn")) as f:
        assert f.read().split()[0] == "1"

    fppinit.service("hostapd", enabled=True, active=True)
    check(fppinit)
    assert not scans(fppinit), fppinit.calls()
    assert not any("hostapd" in c and "stop" in c for c in fppinit.calls()), fppinit.calls()


@pytest.mark.parametrize("why", ["a device is on the AP", "the network is not in range"])
def test_the_access_point_stays_and_the_check_says_nothing(fppinit, why):
    """With a device connected to the AP (someone may be setting the player
    up through it) nothing is scanned or changed; with the network not in a
    scan nothing changes either. Neither writes to fppd.log: the check runs
    every minute.

    Feature: fpp ec208746e."""
    if why == "a device is on the AP":
        on_the_fallback_access_point(fppinit, stations="Station aa:bb:cc:dd:ee:ff (on wlan0)\n\tinactive time:\t10 ms\n")
    else:
        on_the_fallback_access_point(fppinit, scan="BSS 22:33:44:55:66:77(on wlan0)\n\tSSID: Neighbour\n")
    before = fppd_log(fppinit)
    r = check(fppinit)
    assert (scans(fppinit) == []) == (why == "a device is on the AP"), fppinit.calls()
    assert fppinit.written("/etc/wpa_supplicant/wpa_supplicant-wlan0.conf") is None
    assert not any("hostapd" in c for c in fppinit.calls() if not c.startswith("systemctl is-")), fppinit.calls()
    assert fppd_log(fppinit) == before, fppd_log(fppinit)[len(before):]
    assert r.stdout.strip() == "", r.stdout


@pytest.mark.parametrize("why", ["the AP is now Enabled", "the AP was left another way"])
def test_the_check_stops_its_timer_when_there_is_no_fallback_ap(fppinit, why):
    """Tethering set to Enabled (or Disabled), or the AP already gone (the
    network applied from the UI), stops the timer without scanning.

    Feature: fpp ec208746e."""
    if why == "the AP is now Enabled":
        on_the_fallback_access_point(fppinit, EnableTethering="1")
    else:
        on_the_fallback_access_point(fppinit)
        fppinit.service("hostapd", enabled=False, active=False)
    check(fppinit)
    assert f"systemctl stop {RETURN_TIMER}.timer" in fppinit.calls(), fppinit.calls()
    assert not scans(fppinit), fppinit.calls()


def hostapd_restarts(sb):
    """The calls that restart or reload hostapd. A plain start is not one:
    on a running hostapd it does nothing, and it merges with a start or
    restart already queued."""
    return [c for c in sb.calls()
            if c.startswith("systemctl ") and c.endswith(" hostapd.service")
            and any(v in c.split() for v in ("restart", "reload-or-restart", "reload", "try-restart"))]


@pytest.mark.parametrize("config", ["no interface config", "an interface config"])
def test_enabled_tethering_starts_the_access_point_once(fppinit, config):
    """With tethering Enabled, the network setup the UI runs (and a boot)
    restarts hostapd at most once, and not at all when nothing changed.

    Regression: fpp 27a93b6a3. setupNetwork restarted it and the tethering step
    straight after restarted it again, about 0.2s apart: the second caught
    hostapd mid-start ("SET SSID error -512") and a Pi 4 radio couldn't start
    an AP again until a reboot. The tethering step also rewrote the .network
    file setupNetwork had built from the interface config, so every later
    setup restarted the AP again."""
    def setup():
        with_config_dirs(fppinit)
        fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="wlan0")
        if config == "an interface config":
            fppinit.write("config/interface.wlan0",
                          'INTERFACE="wlan0"\nPROTO="static"\nADDRESS="192.168.8.1"\nNETMASK="255.255.255.0"\n')
        network_ports(fppinit, wlan0="wifi")

    setup()
    fppinit.service("hostapd", enabled=False, active=False)
    assert_clean(run(fppinit, "setupNetwork", net=True))
    conf, net = fppinit.written(HOSTAPD_CONF), fppinit.written(TETHER_NETWORK)
    assert conf and "interface=wlan0" in conf, conf
    assert net and "Address=192.168.8.1/24" in net, net
    assert len(hostapd_restarts(fppinit)) == 1, fppinit.calls()

    # Again, as the UI's next "Restart Network" or a reboot: the files are
    # what the first run left and the AP is up, so it is left alone.
    # A boot is "start" (setupNetwork) and then "postNetwork" (tethering).
    for actions in (["setupNetwork"], ["start", "postNetwork"]):
        setup()
        fppinit.root_file(HOSTAPD_CONF, conf)
        fppinit.root_file(TETHER_NETWORK, net)
        fppinit.root_file("/etc/ssh/.fpp-test", "")
        fppinit.service("hostapd", enabled=True, active=True)
        for action in actions:
            assert_clean(run(fppinit, action, net=True))
            assert fppinit.written(TETHER_NETWORK) in (None, net), f"{action} changed the .network file"
            assert hostapd_restarts(fppinit) == [], f"{action}: {fppinit.calls()}"
        assert any(c.endswith(" hostapd.service") and " start" in c for c in fppinit.calls()), \
            f"{action}: the tethering step didn't run, so this proves nothing: {fppinit.calls()}"


def test_turning_tethering_on_stops_the_wifi_client(fppinit):
    """Tethering turned on over a working Wi-Fi client: the network setup
    stops the client, not just disables it, before it starts the AP.

    Regression: fpp 903ecb135. The client was left running with its old
    network in memory; a few seconds after the AP came up it joined that
    network again and took the radio back."""
    with_config_dirs(fppinit)
    fppinit.settings(bootDelay="0", EnableTethering="1", TetherInterface="wlan0")
    fppinit.write("config/interface.wlan0",
                  'INTERFACE="wlan0"\nPROTO="dhcp"\nSSID="HomeNet"\nPSK="secret123"\n')
    network_ports(fppinit, wlan0="wifi")
    fppinit.root_file("/etc/wpa_supplicant/wpa_supplicant-wlan0.conf",
                      'network={\n\tssid="HomeNet"\n\tpsk="secret123"\n}\n')
    fppinit.service("wpa_supplicant@wlan0", enabled=True, active=True)
    fppinit.service("hostapd", enabled=False, active=False)
    assert_clean(run(fppinit, "setupNetwork", net=True))
    calls = fppinit.calls()
    stop = [i for i, c in enumerate(calls) if c.startswith("systemctl stop") and "wpa_supplicant@wlan0" in c]
    ap = [i for i, c in enumerate(calls) if c in hostapd_restarts(fppinit)]
    assert ap, f"the AP wasn't started, so this proves nothing: {calls}"
    assert stop and stop[0] < ap[0], calls
