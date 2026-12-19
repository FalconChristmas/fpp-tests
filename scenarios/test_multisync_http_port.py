"""The web UI port in MultiSync: a player whose web server is not on port 80
(a desktop install) says so in its pings (v5), and the other players use that
port for every HTTP request they make to it and list it as "port" in
/fppd/multiSyncSystems, which is where the web UI (and its PHP) gets it to
build its URLs to other players.

Pings are sent over loopback, as in test_multisync_systems.py.

Feature: 4d9a9d239 ("feat(multisync): the web UI can run on a port other than 80").
"""

import contextlib

from capture import UdpCapture
from multisync import PORT, ping_packet
from test_multisync_systems import interface, remotes, send, wait_listed


def port_of(fppd, address):
    return next((s.get("port") for s in remotes(fppd) if s["address"] == address), None)


def test_a_ping_reports_the_web_ui_port(fppd):
    """A v5 ping's port is listed with the system; a ping without the field
    (v4, an FPP that predates it) means 80, as does a v5 ping saying 0. A
    system that never said anything else is on 80."""
    fppd.start()

    send(ping_packet("10.20.30.50", "desktop", version=5, port=8080))
    send(ping_packet("10.20.30.51", "older-pi", version=4))
    wait_listed(fppd, "10.20.30.50")
    wait_listed(fppd, "10.20.30.51")
    assert port_of(fppd, "10.20.30.50") == 8080, remotes(fppd)
    assert port_of(fppd, "10.20.30.51") == 80, remotes(fppd)

    send(ping_packet("10.20.30.50", "desktop", version=5, port=8443))
    fppd.wait_for(lambda: port_of(fppd, "10.20.30.50") == 8443, timeout=5,
                  what="a changed port to replace the old one")

    for kw, expected in (({"version": 4}, 80),
                         ({"version": 5, "port": 8080}, 8080),
                         ({"version": 5, "port": 0}, 80)):
        send(ping_packet("10.20.30.50", "desktop", **kw))
        fppd.wait_for(lambda: port_of(fppd, "10.20.30.50") == expected, timeout=5,
                      what=f"port {expected} after a ping with {kw}: {remotes(fppd)}")


def test_this_player_announces_its_web_ui_port(fppd):
    """With HTTPPort set, fppd's pings are v5 and carry that port, and its own
    entry lists it. Changing the setting while fppd runs changes both."""
    fppd.settings(HTTPPort="8081")
    with contextlib.ExitStack() as stack:
        stack.enter_context(interface("10.77.0.1"))
        fppd.start()
        cap = stack.enter_context(UdpCapture(PORT, "127.0.0.3"))

        def ping_back():
            n = len(cap.snapshot())
            send(ping_packet("10.20.30.55", "asker", discover=True), src="127.0.0.3")
            fppd.wait_for(lambda: [p for _, _, _, p in cap.snapshot()[n:] if p[4:5] == b"\x04"],
                          timeout=5, interval=0.1, what="a ping back")
            return next(p for _, _, _, p in cap.snapshot()[n:] if p[4:5] == b"\x04")

        def local_port():
            return next(s["port"] for s in fppd.get("/fppd/multiSyncSystems")["systems"]
                        if s.get("local") and s["address"] == "10.77.0.1")

        reply = ping_back()
        assert reply[7] == 5, f"ping version {reply[7]}"
        assert int.from_bytes(reply[5:7], "little") == 361, reply[5:7]
        assert int.from_bytes(reply[366:368], "big") == 8081, reply[366:368]
        assert local_port() == 8081

        fppd.settings(HTTPPort="80")
        fppd.wait_for(lambda: local_port() == 80, timeout=10,
                      what="the setting change to reach the local entry")
        assert int.from_bytes(ping_back()[366:368], "big") == 80


def test_remote_info_is_fetched_from_its_reported_port(fppd):
    """fppd fetches an FPP remote's /api/system/info and /api/cape from the
    port the remote's pings report; nothing is listening on 80 there."""
    from fake_devices import fake_devices, page, requests_seen
    remote = "10.88.0.2"
    with fake_devices({remote: {
        "/": page("<html></html>"),
        "/api/system/info": page({"HostDescription": "on-8080", "IPs": [remote]}),
        "/api/cape": page({"name": "c", "id": "cape-8080"}),
    }}, port=8080):
        fppd.start()
        send(ping_packet(remote, "desktop-remote", version=5, type_id=0x70, mode=0x08, port=8080))
        wait_listed(fppd, remote)
        s = fppd.wait_for(lambda: next((r for r in remotes(fppd) if r["address"] == remote
                                        and "capeInfo" in r), None),
                          timeout=40, interval=0.5, what="the remote's info to be fetched")
        seen = requests_seen(remote, 8080)
    assert s.get("systemInfo", {}).get("HostDescription") == "on-8080", s
    assert s["port"] == 8080, s
    assert any(r.startswith("GET /api/system/info") for r in seen), seen
