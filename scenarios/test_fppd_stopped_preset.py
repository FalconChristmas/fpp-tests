"""The FPPD_STOPPED command preset: what fppd runs as it goes down, to switch
off a projector or an amplifier relay, say."""

import http.server
import os
import threading
import time

import pytest


class Hits:
    """An HTTP server that lists the paths asked of it."""

    def __enter__(self):
        self.paths = []
        paths = self.paths

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                paths.append(self.path)
                self.send_response(200)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def command(name, *args, preset="FPPD_STOPPED"):
    return {"name": preset, "command": name, "args": list(args), "presetSlot": 0}


def script(fppd):
    """A user script that leaves a file behind; returns that file."""
    done = os.path.join(fppd.media, "tmp", "stopped-ran")
    path = fppd.write("scripts/off.sh", f"#!/bin/sh\necho \"$1\" >> {done}\n")
    os.chmod(path, 0o755)
    return done


def test_a_stopping_fppd_runs_its_stopped_presets_script(fppd):
    """A Run Script in FPPD_STOPPED runs once when fppd is told to stop, and
    not before. Coverage, not a red check."""
    done = script(fppd)
    fppd.write("config/commandPresets.json", {"commands": [command("Run Script", "off.sh", "bye", "")]})
    fppd.start()
    assert not os.path.exists(done), "FPPD_STOPPED ran while fppd was starting"
    assert fppd.stop() == 0
    fppd.exit_expected = True
    # The script is its own process, and may outlive fppd by a moment.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and not (os.path.exists(done) and os.path.getsize(done)):
        time.sleep(0.1)
    assert os.path.exists(done) and open(done).read() == "bye\n", fppd.tail()


@pytest.mark.parametrize("when", ["trigger", pytest.param("stop", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="a request is only sent from the main loop, which has ended; CurlManager::cancelAll() drops it"))])
def test_a_url_in_the_stopped_preset_is_asked_for(fppd, when):
    """A URL command in FPPD_STOPPED reaches its server. trigger is the
    control: the same command in a preset triggered while fppd runs."""
    with Hits() as web:
        fppd.write("config/commandPresets.json", {"commands": [
            command("URL", web.url + "/stopped", "GET", ""),
            command("URL", web.url + "/triggered", "GET", "", preset="Now")]})
        fppd.start()
        if when == "trigger":
            fppd.command("Trigger Command Preset", "Now")
            fppd.wait_for(lambda: web.paths, timeout=10, what="the URL to be asked for")
            assert web.paths == ["/triggered"]
        else:
            assert fppd.stop() == 0
            fppd.exit_expected = True
            assert web.paths == ["/stopped"], f"asked for {web.paths} by the time fppd had stopped\n{fppd.tail()}"
