"""The System Health Check's network and time checks (scripts/healthCheck,
the Troubleshooting page and crash report's version, and
scripts/healthCheckSSE, the streamed one), and the LAN gateway fallback
time source that the boot (fppinit setupNetwork) and the NTP server
setting (SetNTPServer) add to chrony's config.

The health checks run from the tree with ping, netstat, timedatectl,
pgrep, chronyc, curl and getent replaced by stand-ins answering as the
case needs (the scenario has no internet and no chrony). The gateway
fallback runs in the fppinit sandbox (fppinit.py) in a network namespace
whose default route is a real one, read with the real ip.
"""

import os
import subprocess
import time

import pytest

from fppinit import fppinit  # noqa: F401 -- the fixture

TREE = os.environ.get("FPP_TREE", "")

STUBS = {
    # reachable when the address is in $REACHABLE
    "ping": 'for a; do last=$a; done\n'
            'printf "ping %s\\n" "$*" >> "$CALLS"\n'
            'case " $REACHABLE " in *" $last "*) exit 0 ;; esac\nexit 1\n',
    "netstat": 'cat "$ROUTES"\n',
    "timedatectl": 'echo "$NTPSYNC"\n',
    "pgrep": 'case "$*" in *chronyd*) [ -n "$CHRONYD" ] && { echo 4242; exit 0; }; exit 1 ;;\n'
             '  *fppd*) [ -n "$FPPD_PID" ] && { echo "$FPPD_PID"; exit 0; }; exit 1 ;; esac\nexit 1\n',
    "chronyc": 'echo "Last offset     : ${CHRONY_OFFSET:-+0.000012345} seconds"\n',
    # $APIJSON, when set, is what the API answers
    "curl": 'printf "curl %s\\n" "$*" >> "$CALLS"\n[ -n "$APIJSON" ] && { printf "%s" "$APIJSON"; exit 0; }\nexit 7\n',
    # answers unless $NODNS is set
    "getent": '[ -n "$NODNS" ] && exit 2\necho "140.82.112.3    github.com"\n',
}


def run_checks(tmp_path, script, cut, calls, **env):
    """Run the functions of scripts/<script> (everything before the line
    starting with `cut`, where its main sequence begins), then the shell
    code `calls`, with the stand-ins first on PATH. Returns stdout."""
    bindir = tmp_path / "bin"
    bindir.mkdir(exist_ok=True)
    for name, body in STUBS.items():
        (bindir / name).write_text("#!/bin/sh\n" + body)
        (bindir / name).chmod(0o755)
    with open(os.path.join(TREE, "scripts", script)) as f:
        src = f.read()
    assert cut in src, f"no {cut!r} in {script}"
    scripts = tmp_path / "scripts"
    scripts.mkdir(exist_ok=True)
    if not (scripts / "common").exists():
        (scripts / "common").symlink_to(os.path.join(TREE, "scripts", "common"))
    # common puts /bin and /usr/bin first on PATH; the stand-ins go back in
    # front once it has.
    (scripts / script).write_text(src[:src.index(cut)] + f'\nPATH="{bindir}:$PATH"\n' + calls + "\n")
    routes = tmp_path / "routes"
    routes.write_text(env.pop("routes", ""))
    full = dict(os.environ, FPPDIR=TREE, CALLS=str(tmp_path / "calls"), ROUTES=str(routes))
    full.update({"REACHABLE": "", "NTPSYNC": "yes", "CHRONYD": "", **env})
    r = subprocess.run(["bash", str(scripts / script)], capture_output=True, text=True,
                       timeout=60, env=full)
    return r.stdout + r.stderr


def sse_events(out):
    import json
    return {e["id"]: e for e in (json.loads(l[6:]) for l in out.splitlines() if l.startswith("data: {"))}


ROUTE_HEADER = ("Kernel IP routing table\n"
                "Destination     Gateway         Genmask         Flags   MSS Window  irtt Iface\n")


def sse_network_chain(tmp_path, **env):
    """healthCheckSSE's network and time chain, as the script runs it."""
    with open(os.path.join(TREE, "scripts", "healthCheckSSE")) as f:
        src = f.read()
    chain = src[src.index("# Network chain order"):src.index("# Storage")]
    return sse_events(run_checks(tmp_path, "healthCheckSSE", "# Run all health checks", chain, **env))


def test_one_unreachable_gateway_of_two_warns_and_the_checks_go_on(tmp_path):
    """With two default gateways, one answering, the streamed health check
    warns (multiple gateways, 1 of 2 reachable) and still checks internet
    access, DNS and the time; with neither answering the gateway check
    fails and the rest are skipped.

    Regression: 758f5d0ad. Two gateways failed the gateway check outright,
    only the first one was pinged, and the internet, DNS and NTP checks
    were all skipped.
    """
    routes = ROUTE_HEADER + ("0.0.0.0         10.9.0.1        0.0.0.0         UG        0 0          0 eth0\n"
                             "0.0.0.0         10.9.1.1        0.0.0.0         UG        0 0          0 wlan0\n")
    ev = sse_network_chain(tmp_path, routes=routes, REACHABLE="10.9.1.1 1.1.1.1")
    assert ev["gateway"]["status"] == "warn", ev
    assert ev["gateway_ping"]["status"] == "warn", ev
    assert ev["gateway_ping"]["message"] == "1 of 2 gateways reachable", ev
    for later in ("internet", "dns", "ntp"):
        assert ev.get(later, {}).get("status") == "pass", f"{later} not checked: {ev}"

    ev = sse_network_chain(tmp_path, routes=routes, REACHABLE="1.1.1.1")
    assert ev["gateway_ping"]["status"] == "fail", ev
    assert "internet" not in ev, ev


def test_internet_access_is_a_ping_to_a_public_resolver(tmp_path):
    """The Troubleshooting health check finds internet access by pinging
    1.1.1.1, 8.8.8.8 or 9.9.9.9 -- an address, as DNS may not work --
    and reports it missing when none answers.

    Regression: c2e0c272c (#2180). The check fetched a web page from one
    fixed server address (then a second), so a server moving or refusing
    the request read as no internet on a box that had it.
    """
    calls = "HC_Internet"
    out = run_checks(tmp_path, "healthCheck", "# Main Health Check routines here", calls,
                     REACHABLE="8.8.8.8")
    assert "Internet connectivity confirmed." in out, out[-2000:]
    out = run_checks(tmp_path, "healthCheck", "# Main Health Check routines here", calls)
    assert "Internet connectivity check unsuccessful." in out, out[-2000:]


@pytest.mark.parametrize("script", ["healthCheck", "healthCheckSSE"])
def test_a_clock_ntp_never_synchronized_is_not_reported_as_synchronized(tmp_path, script):
    """When the system says NTP is not synchronized, the time check says so
    (a warning while chronyd runs, a failure when it doesn't) instead of
    passing; when it is synchronized the offset decides as before.

    Regression: 48a937466 (#2736, part B). The check looked only at the
    daemon's last offset, which on a box that had never reached a time
    server was 0, so it reported the time synchronized.
    """
    if script == "healthCheck":
        cut, calls = "# Main Health Check routines here", "HC_NTPOffset"
        def result(out):
            return out
    else:
        cut, calls = "# Run all health checks", "HC_NTPOffset"
        def result(out):
            return sse_events(out)["ntp"]["message"]
    running = result(run_checks(tmp_path, script, cut, calls, NTPSYNC="no", CHRONYD="1"))
    assert "NTP daemon not synchronized" in running, running
    stopped = result(run_checks(tmp_path, script, cut, calls, NTPSYNC="no"))
    assert "NTP daemon not running" in stopped, stopped
    synced = result(run_checks(tmp_path, script, cut, calls, NTPSYNC="yes", CHRONYD="1"))
    assert "not synchronized" not in synced and "not running" not in synced, synced


GATEWAY = "192.168.40.254"
CHRONY = "/etc/chrony/chrony.conf"
BASE_CONF = "pool falconplayer.pool.ntp.org iburst minpoll 8 maxpoll 12\nallow all\nlocal stratum 10\n"

# A network namespace whose default route goes through GATEWAY, set up with
# the real ip before the command runs.
WITH_ROUTE = ("ip link add fpptest0 type veth peer name fpptest1 && ip link set fpptest1 up && "
              "ip addr add 192.168.40.2/24 dev fpptest0 && ip link set fpptest0 up && "
              f"ip route add default via {GATEWAY} && ")


def in_routed_netns(sb, command, **kw):
    r = sb._run(["unshare", "--net", "sh", "-c", WITH_ROUTE + command], **kw)
    if "fpptest0" in r.stderr and "RTNETLINK" in r.stderr:
        pytest.skip(f"no veth pair here: {r.stderr.strip()[-300:]}")
    return r


def gateway_lines(conf):
    return [l for l in (conf or "").splitlines() if l.startswith(f"server {GATEWAY} ")]


def test_boot_adds_the_lan_gateway_as_a_fallback_time_source(fppinit):
    """setupNetwork at boot adds the default gateway to chrony's config as a
    fallback time server, once (a config that has it is left alone), and
    has chrony pick it up.

    Regression: 48a937466 (#2736, part A). Behind a double NAT that drops
    NTP to the internet, the pool was the only source and the clock never
    synchronized, though the LAN gateway usually answers NTP.
    """
    for d in ("/etc/wpa_supplicant", "/etc/systemd/network", "/etc/hostapd"):
        fppinit.root_file(d + "/.fpp-test", "")
    fppinit.root_file(CHRONY, BASE_CONF)
    r = in_routed_netns(fppinit, "exec /opt/fpp/src/fppinit setupNetwork", timeout=300)
    conf = fppinit.written(CHRONY)
    assert len(gateway_lines(conf)) == 1, f"{conf!r}\n{(r.stdout + r.stderr)[-2000:]}"
    assert conf.startswith(BASE_CONF), conf
    assert any("chrony" in c and ("restart" in c or "reload" in c) for c in fppinit.calls()), fppinit.calls()

    fppinit.root_file(CHRONY, conf)
    in_routed_netns(fppinit, "exec /opt/fpp/src/fppinit setupNetwork", timeout=300)
    again = fppinit.written(CHRONY)
    assert again is None or len(gateway_lines(again)) == 1, again


def test_saving_the_ntp_server_keeps_the_lan_gateway_fallback(fppinit):
    """Saving the NTP server setting (SetNTPServer) rewrites chrony's source
    line and adds the default gateway as a fallback server, once.

    Regression: 48a937466 (#2736, part A), the settings half: without it a
    save dropped back to the pool alone until the next boot.
    """
    fppinit.root_file(CHRONY, BASE_CONF)
    php = ("php -d short_open_tag=1 -r 'include \"/opt/fpp/www/common/settings.php\"; "
           "SetNTPServer(\"10.1.2.3\"); SetNTPServer(\"10.1.2.3\");'")
    r = in_routed_netns(fppinit, php, timeout=120)
    conf = fppinit.written(CHRONY)
    out = r.stdout + r.stderr
    assert conf and "server 10.1.2.3 iburst" in conf and "pool " not in conf, f"{conf!r}\n{out[-2000:]}"
    assert len(gateway_lines(conf)) == 1, f"{conf!r}\n{out[-2000:]}"


HC_MAIN = "# Main Health Check routines here"


@pytest.mark.parametrize("off, want", [
    (0, "aligned to the browser"),
    (20 * 60, "more than 10 mins different"),
    (-20 * 60, "more than 10 mins different"),
    (6 * 3600, "significantly different"),
])
def test_the_browser_time_check_warns_past_10_minutes_and_fails_past_4_hours(tmp_path, off, want):
    """The date/time check against the browser's clock passes within 10
    minutes, warns beyond that, and fails beyond 4 hours.

    Regression: 713679369. The warning branch sat inside the failure one
    with its comparisons reversed, so 10 minutes to 4 hours off passed, and
    past 4 hours it warned instead of failing."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_DateTime",
                     BROWSER_TIME=str(int(time.time()) - off))
    assert want in out, out[-2000:]


def test_the_health_check_lists_fppds_warnings(tmp_path):
    """The FPPD Warnings item lists the warnings fppd has up, from
    www/warnings.json, with their count, and says so when there are none.

    Regression: 2e712086e (the check's introduction)."""
    fake = tmp_path / "fpp"
    (fake / "www").mkdir(parents=True)
    (fake / "www" / "warnings.json").write_text('["Disk nearly full", "MQTT Disconnected"]')
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_Warnings", FPPDIR=str(fake))
    assert "2 FPPD WARNINGS: Disk nearly full,MQTT Disconnected" in out, out[-2000:]
    (fake / "www" / "warnings.json").write_text("[]")
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_Warnings", FPPDIR=str(fake))
    assert "No Warnings Found" in out, out[-2000:]


def test_the_health_check_says_when_the_fppd_executable_is_missing(tmp_path):
    """With no src/fppd in the tree the FPPD item says the executable is
    missing and needs a rebuild, rather than only that fppd isn't running.

    Regression: 9bcb69eef."""
    fake = tmp_path / "fpp"
    (fake / "src").mkdir(parents=True)
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_FPPD", FPPDIR=str(fake))
    assert "FPPD executable is missing. Rebuild required." in out, out[-2000:]


def test_an_fppd_that_does_not_answer_is_not_reported_running(tmp_path):
    """An fppd process whose API doesn't answer (starting, stopping or hung)
    is a warning, not "FPPD is running"; one that answers is still a pass.

    Regression: ea9f65aec. The check passed whenever pgrep found a process,
    so an fppd whose restart hung behind a thread stuck in a driver was
    reported running while every page's banner said it was stopped."""
    fake = tmp_path / "fpp"
    (fake / "src").mkdir(parents=True)
    with open("/bin/true", "rb") as f:
        (fake / "src" / "fppd").write_bytes(f.read())
    (fake / "src" / "fppd").chmod(0o755)
    # Not a live pid, so no thread of it is stuck in the kernel.
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_FPPD", FPPDIR=str(fake), FPPD_PID="999999")
    assert "FPPD (PID 999999) is running but not responding" in out, out[-2000:]
    # The control: an fppd that answers its API is running.
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_FPPD", FPPDIR=str(fake), FPPD_PID="999999",
                     APIJSON='{"version": "x"}')
    assert "FPPD is running at PID 999999" in out, out[-2000:]


@pytest.mark.parametrize("status, label", [(1, "Pass"), (2, "Warning"), (0, "Fail")])
def test_the_text_report_labels_each_status(tmp_path, status, label):
    """Run without --php (the copy a crash report carries in
    logs/healthCheck.log), each item reads Pass, Warning or Fail by its
    status.

    Regression: c9ddc60bf. The Warning label sat inside the Fail branch,
    where a warning's status never reaches, so warnings read "Pass" (since
    3259a36ac, which added the script and this report: its Pass and Fail
    cases are red against master without scripts/healthCheck)."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN,
                     f'PrintItemHead "fpp-tests item"; STATUS={status}; '
                     f'STATUSSTR="fpp-tests status"; PrintItemFoot')
    assert f"{label} - fpp-tests status" in out, out[-2000:]


def test_the_dns_check_asks_getent(tmp_path):
    """External DNS passes when getent resolves github.com and fails when it
    can't, without pinging anything.

    Regression: c80497f2d. The check pinged github.com and read ping's error
    text, which took as long as the ping."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_DNS")
    assert "DNS lookup of github.com was successful" in out, out[-2000:]
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_DNS", NODNS="1")
    assert "Unable to query github.com via DNS" in out, out[-2000:]
    assert not (tmp_path / "calls").exists(), (tmp_path / "calls").read_text()


def test_the_same_default_gateway_listed_twice_is_one_gateway(tmp_path):
    """netstat listing one default route twice is a single gateway, not the
    "multiple gateways" failure.

    Regression: bfb1e20b2."""
    route = "0.0.0.0         10.0.0.1        0.0.0.0         UG        0 0          0 eth0\n"
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_CheckGateways",
                     routes=ROUTE_HEADER + route + route)
    assert "A single gateway was found." in out, out[-2000:]


def test_only_the_first_of_two_default_gateways_is_pinged(tmp_path):
    """The text health check's Default Gateway item names and pings the first
    default route alone.

    Regression: 4166b93d8. With two routes, the address it took was both of
    them, a line each."""
    routes = (ROUTE_HEADER
              + "0.0.0.0         10.0.0.1        0.0.0.0         UG        0 0          0 eth0\n"
              + "0.0.0.0         10.0.0.2        0.0.0.0         UG        0 0          0 wlan0\n")
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_PingGateway", routes=routes, REACHABLE="10.0.0.1")
    assert "Default Gateway (10.0.0.1)" in out, out[-2000:]
    pings = (tmp_path / "calls").read_text()
    assert "10.0.0.1" in pings and "10.0.0.2" not in pings, pings


def fpp_system(hostname, uuid, address, last_seen=100, type_id=14, local=0, type="Raspberry Pi 3 B+"):
    return ('{"address":"%s","capeInfo":{"present":false},"fppMode":2,"hostname":"%s","lastSeen":%d,'
            '"local":%d,"type":"%s","typeId":%d,"uuid":"%s"}' % (address, hostname, last_seen, local, type, type_id, uuid))


def fpp_systems(*systems):
    """/api/fppd/multiSyncSystems as fppd answers it: one line, keys in order,
    objects nested in each system."""
    return '{"Status":"OK","systems":[' + ",".join(fpp_system(*s) for s in systems) + "]}"


# name: (systems, names reported as shared)
HOSTNAMES = {
    "one-device-two-addresses": ([("FPP", "M1-a", "10.0.0.1"), ("FPP", "M1-a", "fe80::1%eth0")], ""),
    "two-called-fpp": ([("FPP", "M1-a", "10.0.0.1"), ("fpp", "M1-b", "10.0.0.2")], "FPP"),
    "two-called-something-else": ([("Garage", "M1-a", "10.0.0.1"), ("Garage", "M1-b", "10.0.0.2")], "Garage"),
    "two-names-shared": ([("FPP", "M1-a", "10.0.0.1"), ("FPP", "M1-b", "10.0.0.2"),
                          ("Garage", "M1-c", "10.0.0.3"), ("Garage", "M1-d", "10.0.0.4")], "FPP, Garage"),
    "renamed-then-a-new-fpp": ([("FPP", "M1-a", "10.0.0.1", 100), ("Porch", "M1-a", "10.0.0.1", 200),
                                ("FPP", "M1-b", "10.0.0.2", 200)], ""),
    "local-name-beats-an-old-row": ([("FPP", "M1-a", "10.0.0.1", 200), ("Porch", "M1-a", "10.0.0.1", 100, 14, 1),
                                     ("FPP", "M1-b", "10.0.0.2", 200)], ""),
    "row-named-by-its-address": ([("Garage", "M1-a", "10.0.0.1"), ("Garage", "M1-b", "10.0.0.2", 100),
                                  ("10.0.0.2", "M1-b", "10.0.0.2", 200, 0)], "Garage"),
    "other-controllers": ([("F16", "MH-a", "10.0.0.1", 100, 136), ("F16", "MH-b", "10.0.0.2", 100, 136)], ""),
    "no-uuid-of-its-own": ([("Garage", "MAC:aa", "10.0.0.1"), ("Garage", "", "fe80::1%eth0"),
                            ("Garage", "Unknown", "10.0.0.2")], ""),
    "markup-in-a-name": ([("<b>x", "M1-a", "10.0.0.1"), ("<b>x", "M1-b", "10.0.0.2")], "?b?x"),
    # JSON escapes, so fppd reports a tab, a newline, a quote and a backslash
    "control-characters-in-a-name": ([(r"a\tb\nc\"d\\e*", "M1-a", "10.0.0.1"),
                                      (r"a\tb\nc\"d\\e*", "M1-b", "10.0.0.2")], "a?b?c?d?e?"),
}


@pytest.mark.parametrize("script", ["healthCheck", "healthCheckSSE"])
@pytest.mark.parametrize("systems, shared", HOSTNAMES.values(), ids=HOSTNAMES)
def test_the_hostname_check_warns_about_a_name_two_devices_share(tmp_path, script, systems, shared):
    """The hostname check warns when two FPP devices have one hostname,
    whatever the case, and counts a device with several addresses, or one
    still listed under its old name, once. Only the streamed check says which
    name: the text one goes in diagnostic reports.

    Regression: 036132a96 (FalconChristmas/fpp#3210). It counted rows named
    FPP, a row per address."""
    if script == "healthCheck":
        out = run_checks(tmp_path, script, HC_MAIN, 'getSetting() { echo stage; }; HC_HostName',
                         APIJSON=fpp_systems(*systems))
        want = ("Warning - More than one FPP device has the same hostname" if shared
                else "Pass - Hostname is set to other than the default")
        assert want in out, out[-2000:]
        assert "Garage" not in out and "10.0.0." not in out, out[-2000:]
    else:
        out = run_checks(tmp_path, script, "# Run all health checks", 'getSetting() { echo stage; }; HC_HostName',
                         APIJSON=fpp_systems(*systems))
        ev = sse_events(out)["hostname"]
        assert ev["status"] == ("warn" if shared else "pass"), ev
        assert ev["message"] == (f"Duplicate: {shared}" if shared else "stage"), ev
        assert ("restart FPPD" in " ".join(ev.get("details", []))) == bool(shared), ev


def test_the_hostname_check_lists_the_devices_sharing_a_name(tmp_path):
    """The streamed check's details have a line per device with its IPv4
    addresses (any other only if it has none), and say which is this one."""
    out = run_checks(tmp_path, "healthCheckSSE", "# Run all health checks", 'getSetting() { echo FPP; }; HC_HostName',
                     APIJSON=fpp_systems(("FPP", "M1-a", "10.0.0.1", 100, 14, 1), ("FPP", "M1-a", "fe80::1%eth0"),
                                         ("fpp", "M1-b", "10.0.0.2"), ("fpp", "M1-b", "10.0.1.2"),
                                         ("FPP", "M1-c", "fe80::3%eth0"),
                                         ("FPP", "M1-e", "169.254.1.5"), ("Porch", "M1-d", "10.0.0.4")))
    details = sse_events(out)["hostname"]["details"]
    assert sorted(details[:4]) == ["FPP: 10.0.0.1 (Raspberry Pi 3 B+, this device)",
                                   "FPP: 10.0.0.2, 10.0.1.2 (Raspberry Pi 3 B+)",
                                   "FPP: 169.254.1.5 (Raspberry Pi 3 B+)",
                                   "FPP: fe80::3%eth0 (Raspberry Pi 3 B+)"], details
    assert "10.0.0.4" not in " ".join(details), details


@pytest.mark.parametrize("script", ["healthCheck", "healthCheckSSE"])
@pytest.mark.parametrize("reply", ["", "<html>not json", '{"systems":null}', "[]"])
def test_the_hostname_check_survives_a_bad_reply(tmp_path, script, reply):
    """No systems, or an answer that isn't JSON, is no shared name, and no
    shell error."""
    cut = HC_MAIN if script == "healthCheck" else "# Run all health checks"
    out = run_checks(tmp_path, script, cut, 'getSetting() { echo stage; }; HC_HostName', APIJSON=reply)
    if script == "healthCheck":
        assert "Pass - Hostname is set to other than the default" in out, out[-2000:]
    else:
        assert sse_events(out)["hostname"]["status"] == "pass", out[-2000:]
    assert "line " not in out, out[-2000:]


def test_the_hostname_check_warns_about_the_default_name(tmp_path):
    """HostName is unique warns when this system still has the default name.

    Regression: c9de7a118, which added the check."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, 'getSetting() { echo FPP; }; HC_HostName',
                     APIJSON=fpp_systems(("FPP", "M1-a", "10.0.0.1", 100, 14, 1)))
    assert "Warning - Hostname is set to the default" in out, out[-2000:]


@pytest.mark.parametrize("mounted", [False, True], ids=["not-a-mount", "a-mount"])
def test_the_media_free_space_item_needs_media_to_be_a_mount(tmp_path, mounted):
    """/home/fpp/media free space is only listed when media is a filesystem of
    its own.

    Regression: 1f9696199. It was listed always."""
    bindir = tmp_path / "bin"  # run_checks puts this first on PATH
    bindir.mkdir()
    line = "/dev/sda2 on /home/fpp/media type ext4 (rw)\n" if mounted else "/dev/sda1 on / type ext4 (rw)\n"
    (bindir / "mount").write_text(f"#!/bin/sh\nprintf '{line}'\n")
    (bindir / "df").write_text("#!/bin/sh\necho Filesystem; echo '/dev/sda2 100 42 58 42% /home/fpp/media'\n")
    (bindir / "mount").chmod(0o755)
    (bindir / "df").chmod(0o755)
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_MediaDisk")
    assert ("media free space" in out) == mounted, out[-2000:]
    if mounted:
        assert "only 42% used" in out, out[-2000:]


@pytest.mark.parametrize("offset, want", [
    ("+0.000012345", "Pass - Your time is accurate"),
    ("-0.250000000", "Fail - Your time may be incorrect"),
], ids=["small", "large-and-negative"])
def test_the_ntp_item_fails_a_large_offset_of_either_sign(tmp_path, offset, want):
    """With NTP synchronized, the offset chrony last reported decides the
    Network Time Protocol Offset item: past the limit it fails, however it
    is signed.

    Regression: a85ae2aaf, which added the check."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_NTPOffset", NTPSYNC="yes",
                     CHRONY_OFFSET=offset)
    assert want in out, out[-2000:]


def test_two_different_default_gateways_are_reported(tmp_path):
    """The text health check's Gateway Check fails with two different default
    routes.

    Regression: 55ea7403c, which added the check."""
    routes = (ROUTE_HEADER
              + "0.0.0.0         10.0.0.1        0.0.0.0         UG        0 0          0 eth0\n"
              + "0.0.0.0         10.0.0.2        0.0.0.0         UG        0 0          0 wlan0\n")
    out = run_checks(tmp_path, "healthCheck", HC_MAIN, "HC_CheckGateways", routes=routes)
    assert "Fail - Multiple default gateways were found!" in out, out[-2000:]


def test_the_text_report_lines_its_items_up_at_40_columns(tmp_path):
    """Each item of the text report has its name padded with dots to 40
    columns, so the results line up.

    Regression: 33e7d6fcd."""
    out = run_checks(tmp_path, "healthCheck", HC_MAIN,
                     'PrintItemHead "An item"; STATUS=1; STATUSSTR="fine"; PrintItemFoot')
    assert "An item" + "." * 33 + ": Pass - fine" in out, out[-2000:]


# --- the desktop apps (FPP 11) ---

def desktop_only():
    with open(os.path.join(TREE, "scripts", "common")) as f:
        if "defaultGateways()" not in f.read():
            pytest.skip("this tree's health check is not for the desktop apps")


@pytest.mark.parametrize("script", ["healthCheck", "healthCheckSSE"])
def test_the_health_check_has_nothing_only_bash_can_parse(script):
    """Windows runs FPP's scripts in busybox's sh, which stops at the first
    array or <<< before running anything: the System Health card stayed
    empty. dash, as strict about those, stands in for it.

    Regression: 69baf55cc."""
    desktop_only()
    r = subprocess.run(["dash", "-n", os.path.join(TREE, "scripts", script)],
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr


WINDOWS_ROUTES = """\
IPv4 Route Table
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.50     35
        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331
        224.0.0.0        240.0.0.0         On-link      192.168.1.50    291
"""
MAC_ROUTES = """\
Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
default            192.168.1.1        UGScg                 en0
default            link#22            UCSIg           bridge100      !
127                127.0.0.1          UCS                   lo0
"""

DESKTOP_STUBS = {
    # busybox's grep has no such option
    "grep": 'for a; do [ "$a" = --binary-files=text ] && [ "$UNAME" = Windows_NT ] && exit 2; done\nexec /usr/bin/grep "$@"\n',
    "uname": 'echo "$UNAME"\n',
    "nslookup.exe": 'echo "Server:  router"\n[ -n "$NODNS" ] || echo "Name:    $1"\n',
    "dscacheutil": '[ -n "$NODNS" ] || echo "name: github.com"\n',
    "w32tm.exe": '[ "$LEAP" = stopped ] && exit 1\necho "Leap Indicator: $LEAP(text)"\n',
}


@pytest.mark.parametrize("uname, routes", [("Windows_NT", WINDOWS_ROUTES), ("Darwin", MAC_ROUTES)],
                         ids=["windows", "macos"])
def test_the_health_check_reads_a_desktops_network(tmp_path, uname, routes):
    """Both desktops' routing tables, name lookups and settings files were
    read with Linux's tools: no gateway, so no other network check either.

    Regression: 69baf55cc."""
    desktop_only()
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name, body in {**STUBS, **DESKTOP_STUBS}.items():
        (bindir / name).write_text("#!/bin/sh\n" + body)
        (bindir / name).chmod(0o755)
    media = tmp_path / "media"
    media.mkdir()
    (media / "settings").write_text('HTTPPort = "8088"\n')
    env = {"UNAME": uname, "FPP_MEDIA_DIR": str(media), "FPP_DESKTOP": "1", "LEAP": "0",
           "FPP_DESKTOP_PATH": f"{bindir}:/usr/bin:/bin", "routes": routes, "FPPD_PID": "4242",
           "REACHABLE": "192.168.1.1 1.1.1.1"}
    calls = ("HC_CheckGateways; HC_PingGateway; HC_Internet; HC_DNS\n"
             "echo \"url $(localWebURL /api/x)\"\n")
    out = run_checks(tmp_path, "healthCheckSSE", "# Run all health checks", calls, **env)
    assert [e["status"] for e in sse_events(out).values()] == ["pass"] * 4, out
    assert "url http://127.0.0.1:8088/api/x" in out, out
    out = run_checks(tmp_path, "healthCheckSSE", "# Run all health checks", "HC_DNS", NODNS="1", **env)
    assert sse_events(out)["dns"]["status"] == "fail", out


@pytest.mark.parametrize("leap, want", [("0", "pass"), ("3", "warn"), ("stopped", "warn")])
def test_the_health_check_reads_windows_time_service(tmp_path, leap, want):
    """w32tm says whether the clock was ever set: leap indicator 3 is never.

    Regression: 69baf55cc."""
    desktop_only()
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name, body in DESKTOP_STUBS.items():
        (bindir / name).write_text("#!/bin/sh\n" + body)
        (bindir / name).chmod(0o755)
    out = run_checks(tmp_path, "healthCheckSSE", "# Run all health checks", "HC_NTPOffset",
                     UNAME="Windows_NT", LEAP=leap, FPP_DESKTOP="1", FPP_MEDIA_DIR=str(tmp_path),
                     FPP_DESKTOP_PATH=f"{bindir}:/usr/bin:/bin")
    assert sse_events(out)["ntp"]["status"] == want, out
