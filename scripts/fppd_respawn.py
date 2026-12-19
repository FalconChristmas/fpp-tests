"""Stop and start a web player's fppd as systemd would on a device, for the
recovery tests (web/tests/recovery-without-fppd.spec.ts). Runs inside a player
web_serve.py started with FPP_TESTS_FPPD_MAY_EXIT, which keeps serving the UI
when fppd exits.

  save              remember how the running fppd was started: its command
                    line, directory and environment (the sanitizer settings,
                    LD_PRELOAD and LD_LIBRARY_PATH the harness gave it)
  stop [--others P] SIGTERM every fppd (or every one but pid P), wait for them
                    to go, and SIGKILL what is left
  start [SECONDS]   start fppd as saved; print "running" once its API answers,
                    or "exited <code>" if it dies first, or "timeout"
  frontdoor PORT    start the tree's front door on PORT running fppd itself
                    (--run-fppd, as the desktop app does), with the saved
                    command line and environment; print its pid
"""

import json
import os
import signal
import subprocess
import sys
import time
import urllib.request

SAVED = "/tmp/fpp-tests-fppd-launch.json"


def fppd_pids():
    out = subprocess.run(["pgrep", "-x", "fppd"], capture_output=True, text=True).stdout
    return sorted(int(p) for p in out.split())


def save():
    pids = fppd_pids()
    if not pids:
        sys.exit("no fppd is running")
    pid = pids[0]
    with open(f"/proc/{pid}/cmdline", "rb") as f:
        argv = [a.decode() for a in f.read().split(b"\0") if a]
    with open(f"/proc/{pid}/environ", "rb") as f:
        env = dict(e.decode().split("=", 1) for e in f.read().split(b"\0") if b"=" in e)
    launch = {"argv": argv, "cwd": os.readlink(f"/proc/{pid}/cwd"), "env": env}
    with open(SAVED, "w") as f:
        json.dump(launch, f)
    print(pid)


def stop(keep=None):
    pids = [p for p in fppd_pids() if p != keep]
    for p in pids:
        try:
            os.kill(p, signal.SIGCONT)
            os.kill(p, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and any(p in fppd_pids() for p in pids):
        time.sleep(0.2)
    for p in pids:
        if p in fppd_pids():
            os.kill(p, signal.SIGKILL)
    print(" ".join(map(str, pids)))


def start(seconds):
    with open(SAVED) as f:
        launch = json.load(f)
    media = open(os.path.join(launch["cwd"], "..", "www", "media_root.txt")).read().strip()
    out = open(os.path.join(media, "logs", "fppd.respawn.stdout"), "a")
    proc = subprocess.Popen(launch["argv"], cwd=launch["cwd"], env=launch["env"],
                            stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                            start_new_session=True)
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        rc = proc.poll()
        if rc is not None:
            print(f"exited {rc}")
            return
        try:
            with urllib.request.urlopen("http://127.0.0.1:32322/fppd/status", timeout=2) as r:
                if r.status == 200:
                    print("running")
                    return
        except Exception:
            pass
        time.sleep(0.25)
    print("timeout")


def frontdoor(port):
    with open(SAVED) as f:
        launch = json.load(f)
    media = open(os.path.join(launch["cwd"], "..", "www", "media_root.txt")).read().strip()
    argv = ["/opt/fpp/src/fpp-frontdoor", "--port", str(port), "--media", media,
            "--php", "unix:/run/php/php8.4-fpm.sock",
            "--run-fppd", launch["argv"][0]]
    for a in launch["argv"][1:]:
        argv += ["--fppd-arg", a]
    out = open(os.path.join(media, "logs", "fpp-frontdoor.%d.log" % port), "a")
    proc = subprocess.Popen(argv, cwd=launch["cwd"], env=launch["env"], stdin=subprocess.DEVNULL,
                            stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
    print(proc.pid)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "save":
        save()
    elif cmd == "stop":
        keep = int(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[2] == "--others" else None
        stop(keep)
    elif cmd == "start":
        start(float(sys.argv[2]) if len(sys.argv) > 2 else 120)
    elif cmd == "frontdoor" and len(sys.argv) > 2:
        frontdoor(int(sys.argv[2]))
    else:
        sys.exit(__doc__)
