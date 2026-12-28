"""What fppd publishes over MQTT about the machine it runs on: the retained
system_info topic (board, OS, kernel, cape) and the storage's size and free
space in fppd_status (fpp #3283).

system_info comes from the web server's /api/system/info, which nothing serves
here: a stand-in on the HTTPPort setting answers for it."""

import contextlib
import http.server
import json
import os
import platform
import subprocess
import threading

import pytest

from test_mqtt_broker_state import BASE, connected, publish, retained, through_relay
from test_mqtt_control import PORT

# As /api/system/info?simple=1 answers on the issue's PocketBeagle 2, with
# some of what must not be published.
REPLY = {
    "HostName": "FPP", "HostDescription": "front yard", "uuid": "M2-not-to-be-published",
    "Platform": "BeagleBone 64", "Variant": "PocketBeagle 2 Industrial",
    "SubPlatform": "BeagleBoard.org PocketBeagle2", "OSVersion": "v2026-11 (64bit)",
    "OSRelease": "Debian GNU/Linux 13 (trixie)",
    "capeInfo": {"name": "K8-Pro", "id": "K8-Pro", "version": "4.0", "serialNumber": "not-to-be-published"},
}
WANT = {
    "Platform": "BeagleBone 64", "Variant": "PocketBeagle 2 Industrial",
    "SubPlatform": "BeagleBoard.org PocketBeagle2", "OSVersion": "v2026-11 (64bit)",
    "OSRelease": "Debian GNU/Linux 13 (trixie)", "Kernel": platform.release(),
    "capeInfo": {"name": "K8-Pro", "id": "K8-Pro", "version": "4.0"},
}


@contextlib.contextmanager
def web_server(reply, failures=0):
    """Answers /api/system/info with `reply`, after `failures` 503s (what a
    web server still starting its PHP says). Yields the server; its .asked
    counts the requests for it."""
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            code, body = 404, b"{}"
            if self.path.startswith("/api/system/info"):
                server.asked += 1
                code, body = (503, b"starting") if server.asked <= failures else (200, json.dumps(reply).encode())
            self.send_response(code)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.asked = 0
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


def published(fppd, topic, timeout=20):
    """The topic's retained payload, parsed, once there is one. (retained()
    reads one line, and fppd_status is JSON over many.)"""
    def payload():
        return subprocess.run(["mosquitto_sub", "-h", "127.0.0.1", "-p", PORT, "-q", "1", "--retained-only",
                               "-C", "1", "-W", "2", "-t", f"{BASE}/{topic}"],
                              capture_output=True, text=True, timeout=30).stdout
    return json.loads(fppd.wait_for(payload, timeout=timeout, interval=0.5, what=f"a retained {topic}"))


def test_system_info_is_retained_once_the_web_server_answers(fppd):
    """fppd publishes system_info, retained, with the board, OS, kernel and
    cape and nothing else of the web server's answer (no UUID, no cape serial
    number). A web server that isn't ready yet, as at boot, is asked again.

    Feature: fpp 5451c0b12 (#3283)."""
    with web_server(REPLY, failures=1) as web:
        with through_relay(fppd, HTTPPort=str(web.server_address[1])):
            assert published(fppd, "system_info") == WANT
            assert web.asked == 2


def test_system_info_without_a_cape_has_no_cape_info(fppd):
    """With no cape, system_info leaves capeInfo out.

    Feature: fpp 5451c0b12 (#3283)."""
    reply = {k: v for k, v in REPLY.items() if k != "capeInfo"}
    with web_server(reply) as web:
        with through_relay(fppd, HTTPPort=str(web.server_address[1])):
            assert published(fppd, "system_info") == {k: v for k, v in WANT.items() if k != "capeInfo"}


def test_system_info_is_retained_again_after_a_reconnect(fppd):
    """A broker that lost its retained topics while fppd was cut off (here
    system_info is cleared) has system_info again once fppd reconnects.

    Feature: fpp 5451c0b12 (#3283)."""
    with web_server(REPLY) as web:
        with through_relay(fppd, HTTPPort=str(web.server_address[1])) as relay:
            assert published(fppd, "system_info") == WANT
            relay.cut()
            fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
            publish(f"{BASE}/system_info", "")
            assert retained("system_info") is None
            relay.restore()
            fppd.wait_for(lambda: connected(fppd), timeout=30, interval=0.5, what="fppd to reconnect")
            assert published(fppd, "system_info") == WANT


@contextlib.contextmanager
def mounted(target, *args):
    os.makedirs(target)
    r = subprocess.run(["mount", *args, target], capture_output=True, text=True)
    if r.returncode:
        pytest.skip(f"cannot mount on {target}: {r.stderr.strip()}")
    try:
        yield
    finally:
        subprocess.run(["umount", target], check=True)


def on_a_block_device(*dirs):
    """The first of dirs whose filesystem is on a /dev device."""
    for d in dirs:
        source = subprocess.run(["findmnt", "-n", "-v", "-o", "SOURCE", "-T", str(d)],
                                capture_output=True, text=True).stdout.strip()
        if source.startswith("/dev/"):
            return str(d)
    pytest.skip(f"none of {dirs} is on a block device")


def test_fppd_status_has_disk_space_by_mountpoint(fppd, tmp_path):
    """fppd_status over MQTT has the size and free space of "/" and of each
    mounted block device, by mountpoint. A device mounted while fppd runs
    appears and one unmounted goes; a tmpfs is never listed. The status API,
    which the web UI polls, doesn't have it.

    The "USB drive" is a bind mount of a directory on a block device: the
    container has no loop devices, and to fppd the two look the same.

    Feature: fpp 0e64b8bff (#3283)."""
    drive_source = on_a_block_device(fppd.tree, "/tests", "/var")
    usb, ram = str(tmp_path / "my usb"), str(tmp_path / "ram")

    def disk():
        return published(fppd, "fppd_status").get("disk", {})

    with through_relay(fppd, MQTTStatusFrequency="1"):
        before = disk()
        assert "/" in before, before
        assert usb not in before
        with mounted(ram, "-t", "tmpfs", "tmpfs"), mounted(usb, "--bind", drive_source):
            fppd.wait_for(lambda: usb in disk(), timeout=15, what="the mounted drive in fppd_status")
            now = disk()
            fs = os.statvfs(usb)
            assert ram not in now, now
            assert now[usb]["Total"] == fs.f_blocks * fs.f_frsize
            # other things write to this disk too
            assert abs(now[usb]["Free"] - fs.f_bavail * fs.f_frsize) < 2**30
        fppd.wait_for(lambda: usb not in disk(), timeout=15, what="the unmounted drive to go")
        assert "disk" not in fppd.get("/fppd/status")
