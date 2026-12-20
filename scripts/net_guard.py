#!/usr/bin/env python3
"""Keep a test container's traffic on its own Docker networks.

    net_guard.py install    before anything under test starts
    net_guard.py take       print what was stopped since the last take, then forget it

A test fppd is a real FPP: it sends MultiSync sync packets and FPP commands to
the remotes it is given or has found, pings, and follows any address a test
hands it.  A Docker network keeps broadcast and multicast to itself, but a
packet to any other address is routed out through the host to the
developer's own network -- where a show may be running (a test's "Test Start"
once put a show's controllers into test mode).

This sends nowhere, in the container's network namespace, every packet whose
next hop is the container's default gateway: everything bound off its Docker
networks.  It goes to a dummy interface that discards it, so the sender sees
what a real network with nothing at that address gives it (a UDP send that
succeeds, a TCP connect never answered) -- not an error no network gives.
The container's own networks, any it is joined to later (on-link, so their
next hop is the destination itself), loopback, the gateway itself (the Docker
host), and the DNS servers it was given still work.  Off-link IPv6 is dropped
the same way.

Each stopped destination is recorded (address, protocol, port; address only
for what is neither TCP nor UDP, such as the ICMP echo fppd sends its
outputs' hosts), so a run can say which test tried to reach the outside --
web/tests/fixtures.ts and scenarios/conftest.py fail a test whose TCP or UDP
was stopped.  The documentation ranges (RFC 5737,
RFC 3849) are dropped without a record: they are routed nowhere on any
network, so tests that need an address that answers nothing use them.
"""
import ipaddress
import json
import subprocess
import sys

TABLE = "fpp_tests_guard"
QUIET4 = "192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24"
QUIET6 = "2001:db8::/32"


def nft(script):
    subprocess.run(["nft", "-f", "-"], input=script, text=True, check=True)


def default_gateways(family="-4"):
    out = subprocess.run(["ip", family, "-j", "route", "show", "default"], capture_output=True, text=True, check=True).stdout
    return sorted({r["gateway"] for r in json.loads(out or "[]") if r.get("gateway")})


def nameservers():
    v4, v6 = [], []
    try:
        for line in open("/etc/resolv.conf"):
            parts = line.split()
            if len(parts) >= 2 and parts[0] == "nameserver":
                a = ipaddress.ip_address(parts[1].split("%")[0])
                (v4 if a.version == 4 else v6).append(str(a))
    except OSError:
        pass
    return v4, v6


MARK = "0x46505047"     # "FPPG"
ROUTE_TABLE = "4650"
DUMMY = "fpp-guard0"


def ip(*args, check=True):
    return subprocess.run(["ip", *args], capture_output=True, text=True, check=check)


def rules(gws, gws6, dns4, dns6, action):
    """The checks, ending in `action` (mark for rerouting, or drop) for what
    goes off the container's networks."""
    final = action if action == "drop" else f"{action} accept"  # a mark does not end the chain
    out = ["    oif lo accept"]
    if gws:
        out.append(f"    ip daddr {{ {', '.join(gws)} }} accept")
    if gws6:
        out.append(f"    ip6 daddr {{ {', '.join(gws6)} }} accept")
    if dns4:
        out.append(f"    ip daddr {{ {', '.join(dns4)} }} meta l4proto {{ tcp, udp }} th dport 53 accept")
    if dns6:
        out.append(f"    ip6 daddr {{ {', '.join(dns6)} }} meta l4proto {{ tcp, udp }} th dport 53 accept")
    # Multicast and broadcast stay on the Docker network: no bridge forwards them.
    out += [
        "    ip daddr { 224.0.0.0/4, 255.255.255.255 } accept",
        "    ip6 daddr { ::1, fe80::/10, ff00::/8 } accept",
        f"    ip daddr {{ {QUIET4} }} {final}",
        f"    ip6 daddr {{ {QUIET6} }} {final}",
    ]
    if gws:
        gw = ", ".join(gws)
        out += [
            f"    rt ip nexthop {{ {gw} }} meta l4proto {{ tcp, udp }} add @off4 {{ ip daddr . meta l4proto . th dport }}",
            f"    rt ip nexthop {{ {gw} }} meta l4proto != {{ tcp, udp }} add @other4 {{ ip daddr }}",
            f"    rt ip nexthop {{ {gw} }} {final}",
        ]
    # IPv6 leaves only by a default route, which a Docker network rarely has
    # (then nothing can: the send fails with ENETUNREACH, as it always did).
    # Everything else is on a link of the container's own -- a test's device
    # on a ULA, say.
    if gws6:
        gw = ", ".join(gws6)
        out += [
            f"    rt ip6 nexthop {{ {gw} }} meta l4proto {{ tcp, udp }} add @off6 {{ ip6 daddr . meta l4proto . th dport }}",
            f"    rt ip6 nexthop {{ {gw} }} {final}",
        ]
    return out


def install():
    gws = default_gateways()
    gws6 = default_gateways("-6")
    dns4, dns6 = nameservers()
    # What this namespace's own sockets send off its networks goes to a dummy
    # interface, which discards it: a UDP send succeeds and a TCP connect is
    # never answered, as on a network where nothing is at that address.  A
    # drop here instead would fail the send at once (EPERM), which no real
    # network does, and change how the code under test behaves.
    #
    # The dummy gets no address of its own, not even IPv6 link-local: an
    # interface with an IPv6 address makes getaddrinfo(AI_ADDRCONFIG) offer
    # IPv6, so Apache's "Listen 80" would bind [::]:80 as well and take ::1:80
    # from the stand-ins (web/tests/standin-http.ts) -- a player unlike the one
    # the suite was written against.
    if ip("link", "show", DUMMY, check=False).returncode != 0:
        ip("link", "add", DUMMY, "type", "dummy")
    ip("link", "set", DUMMY, "addrgenmode", "none", check=False)
    ip("link", "set", DUMMY, "up")
    for fam in ("-4", "-6"):
        ip(fam, "rule", "del", "fwmark", MARK, check=False)
        r = ip(fam, "rule", "add", "fwmark", MARK, "lookup", ROUTE_TABLE, "priority", "100", check=False)
        if r.returncode == 0:
            ip(fam, "route", "replace", "default", "dev", DUMMY, "table", ROUTE_TABLE, check=fam == "-4")
        elif fam == "-4":
            raise SystemExit(f"net_guard: ip rule: {r.stderr.strip()}")
    lines = [
        f"table inet {TABLE} {{",
        "  set off4 { type ipv4_addr . inet_proto . inet_service; flags dynamic; size 4096; }",
        "  set off6 { type ipv6_addr . inet_proto . inet_service; flags dynamic; size 4096; }",
        "  set other4 { type ipv4_addr; flags dynamic; size 4096; }",
        # A route chain: a mark set here makes the kernel route the packet again.
        "  chain guard_out { type route hook output priority -150; policy accept;",
        *rules(gws, gws6, dns4, dns6, f"meta mark set {MARK}"),
        "  }",
        # Namespaces a test makes inside the container (fake devices) and
        # routes through it: dropped, which their senders cannot tell from a
        # packet lost on the way.
        "  chain guard_fwd { type filter hook forward priority 0; policy accept;",
        *rules(gws, gws6, dns4, dns6, "drop"),
        "  }",
        "}",
    ]
    subprocess.run(["nft", "delete", "table", "inet", TABLE], capture_output=True)
    nft("\n".join(lines) + "\n")
    print(f"net_guard: traffic off this container's networks goes nowhere (gateway {', '.join(gws) or 'none'})", file=sys.stderr)


def take():
    stopped = []
    for s in ("off4", "off6", "other4"):
        r = subprocess.run(["nft", "-j", "list", "set", "inet", TABLE, s], capture_output=True, text=True)
        if r.returncode != 0:
            raise SystemExit(f"net_guard: no guard installed ({r.stderr.strip()})")
        for item in json.loads(r.stdout)["nftables"]:
            for e in (item.get("set") or {}).get("elem", []):
                v = e.get("elem", {}).get("val", e) if isinstance(e, dict) else e
                if isinstance(v, dict) and "concat" in v:
                    addr, proto, port = v["concat"]
                    stopped.append(f"{addr} {proto} {port}")
                else:
                    # Not TCP or UDP (ICMP echo: fppd pings its outputs' hosts).
                    stopped.append(f"{v} other")
        subprocess.run(["nft", "flush", "set", "inet", TABLE, s], check=True)
    for s in sorted(set(stopped)):
        print(s)


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("install", "take"):
        raise SystemExit(__doc__)
    install() if sys.argv[1] == "install" else take()
