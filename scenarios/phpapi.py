"""FPP's web API (www/api) from PHP's own web server, for a scenario that
needs a save made by the web UI's code, with no Apache: run.sh's image has
only php-cli. The specs in web/ cover the pages and the real server."""

import contextlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

import pytest

PORT = 8099

# etc/apache2.site sends /api/<path> to api/index.php the same way.
ROUTER = """<?php
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$_GET['uri'] = $_REQUEST['uri'] = substr($path, 4);
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/api/index.php';
chdir('%s/www/api');
require 'index.php';
"""


class Api:
    def __init__(self, proc, log):
        self.proc, self.log = proc, log

    def request(self, method, path, body=None):
        """The answer, or None if the server died giving it."""
        data = body if body is None or isinstance(body, bytes) else (
            body if isinstance(body, str) else json.dumps(body)).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{PORT}/api{path}", data=data, method=method,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read().decode()
        except urllib.error.HTTPError as e:
            raise AssertionError(f"{method} {path}: {e.code} {e.read().decode()[:500]}\n{self.errors()}") from None
        except (urllib.error.URLError, ConnectionError, OSError):
            return None

    def errors(self):
        with open(self.log, errors="replace") as f:
            return f.read()[-3000:]

    def died(self):
        try:
            self.proc.wait(timeout=1)
            return True
        except subprocess.TimeoutExpired:
            return False


@contextlib.contextmanager
def php_api(fppd, extra_env=None):
    """The API on `fppd`'s media directory (fppd itself need not run)."""
    if not shutil.which("php"):
        pytest.skip("php is not installed")
    with open(os.path.join(fppd.tree, "www", "media_root.txt"), "w") as f:
        f.write(fppd.media)
    work = tempfile.mkdtemp(prefix="phpapi-")
    router = os.path.join(work, "router.php")
    with open(router, "w") as f:
        f.write(ROUTER % fppd.tree)
    log = os.path.join(work, "log")
    out = open(log, "w")
    env = dict(os.environ, **(extra_env or {}))
    proc = subprocess.Popen(["php", "-d", "short_open_tag=1", "-S", f"127.0.0.1:{PORT}", router],
                            cwd=work, stdout=out, stderr=subprocess.STDOUT, env=env, start_new_session=True)
    try:
        api = Api(proc, log)
        import socket
        deadline = time.monotonic() + 15
        while True:
            with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", PORT), 1):
                break
            assert proc.poll() is None and time.monotonic() < deadline, f"php did not start: {api.errors()}"
            time.sleep(0.05)
        yield api
    finally:
        # with whatever a request left running, which would hold the port
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()
        out.close()
        shutil.rmtree(work, ignore_errors=True)
