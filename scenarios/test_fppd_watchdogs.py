"""fppd's two watchdogs: the one over its main loop, which restarts a fppd
whose loop has stopped, and the crash handler's, which kills a fppd whose
crash handling has wedged. Each is shown against a wedge that would last
for ever without it."""

import ctypes
import fcntl
import os
import platform
import re
import signal
import subprocess
import time

import pytest

import shims
from fppd import describe_rc, sanitizer
from test_playlist_entries import pause, playlist, status

STALL_RESUME = "/run/fppd/stall_resume"


def tgkill(pid, tid, sig):
    nr = {"x86_64": 234, "aarch64": 131}[platform.machine()]
    libc = ctypes.CDLL(None, use_errno=True)
    assert libc.syscall(nr, pid, tid, sig) == 0, os.strerror(ctypes.get_errno())


def test_a_stalled_main_loop_is_restarted_and_the_show_resumes(fppd):
    """With the main loop stuck (life_mainstall.so holds its epoll_wait()),
    the API still answers and says the loop is stalled, fppd logs every
    thread's state and exits once MainLoopStallRestartTimeout has passed,
    and the fppd started after it (systemd's Restart=always) picks the
    playlist back up.

    Regression: 313224740. Nothing watched the main loop: the API kept
    answering "playing" while sync packets, the command socket (so "Restart
    FPPD" too) and media went unserviced, and only a power cycle got the
    box back."""
    os.makedirs(os.path.dirname(STALL_RESUME), exist_ok=True)
    if os.path.exists(STALL_RESUME):
        os.remove(STALL_RESUME)
    stall = os.path.join(fppd.media, "tmp", "stall")
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(300)]))
    fppd.settings(MainLoopStallTimeout="2", MainLoopStallRestartTimeout="8")
    try:
        fppd.start(preload=[shims.build("life_mainstall.c")], extra_env={"LIFE_STALL_FILE": stall})
        fppd.command("Start Playlist", "Show", "false", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=10,
                      what="the playlist to start")
        time.sleep(1)  # a pass of the loop sees it playing
        open(stall, "w").close()
        fppd.wait_for(lambda: os.path.exists(stall + ".held"), timeout=10,
                      what="the main loop to stall")
        fppd.wait_for(lambda: any("main loop is stalled" in w
                                  for w in fppd.get("/fppd/status", timeout=5).get("warnings", [])),
                      timeout=10, interval=0.5, what="the API to say the main loop is stalled")
        try:
            rc = fppd.proc.wait(timeout=90)
        except subprocess.TimeoutExpired:
            raise AssertionError(f"fppd still running 90 s into a main-loop stall\n{fppd.tail()}")
        fppd.exit_expected = True
        assert rc == 1, f"fppd exited with {describe_rc(rc)}, not the watchdog's exit(1)\n{fppd.tail()}"
        reports = fppd.sanitizer_reports()
        assert not reports, "sanitizer report:\n" + "\n".join(r[:8000] for r in reports)
        log = fppd.log()
        assert "Main loop watchdog: no main loop iteration" in log, fppd.tail()
        assert "exiting so a clean fppd is started" in log, fppd.tail()
        # Every thread's state, the stalled main thread's among them.
        assert "thread states" in log and re.search(rf"\btid {fppd.proc.pid}\s", log), fppd.tail()

        os.remove(stall)
        fppd.exit_expected = False
        fppd.start()
        fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("playlist") == "Show"
                      and status(fppd).get("status_name") == "playing",
                      timeout=20, interval=0.5, what="the new fppd to resume the playlist")
        assert "killed by the main-loop watchdog" in fppd.log()
    finally:
        if os.path.exists(STALL_RESUME):
            os.remove(STALL_RESUME)


def test_a_stale_stall_snapshot_does_not_resume_a_show(fppd):
    """A stall snapshot left by an fppd that was not restarted right away is
    not this show any more: the next fppd removes it and does not start the
    playlist it names.  On Linux it sits in tmpfs, but an fppd that systemd
    gave up restarting (five fast restarts) and that someone starts by hand
    hours later found it all the same; on macOS it is in /var/tmp, which a
    reboot does not clear.  test_a_stalled_main_loop_is_restarted_and_the_show_resumes
    is the control: a fresh one is still used.

    Fix: "fix(macos): close platform gaps in outputs, audio, fonts and the
    UI" in fpp (ApplyStallResumeState in fppd.cpp, STALL_RESUME_MAX_AGE_S)."""
    os.makedirs(os.path.dirname(STALL_RESUME), exist_ok=True)
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(300)]))
    with open(STALL_RESUME, "w") as f:
        f.write("Show\n0\n0\n0\n")
    old = time.time() - 3600
    os.utime(STALL_RESUME, (old, old))
    try:
        fppd.start()
        fppd.wait_for(lambda: not os.path.exists(STALL_RESUME), timeout=20,
                      what="fppd to consume the snapshot")
        time.sleep(3)
        st = status(fppd)
        assert st.get("status_name") != "playing", f"a stale snapshot resumed the show: {st}"
        assert "killed by the main-loop watchdog" not in fppd.log(), fppd.tail()
    finally:
        if os.path.exists(STALL_RESUME):
            os.remove(STALL_RESUME)


# The crash handler is not async-signal-safe, by design: test_crash_reports.py.
@pytest.mark.skipif(sanitizer() == "tsan", reason="the crash handler is signal-unsafe by design")
def test_a_crash_handler_wedged_on_the_log_still_exits(fppd):
    """fppd takes a fatal signal while another of its threads is stuck inside
    a write to fppd.log (life_logstall.so: storage that stopped answering),
    holding the log's locks. The crash handler needs them -- to log, and to
    flush every stream before it exits -- and waits; its watchdog kills the
    process two minutes in, so systemd can start a fresh one.

    Regression: 60c1e7ac4. Nothing bounded the crash handler: fppd hung in
    it for ever, systemd saw it running, and Restart=always never fired.
    The main-loop watchdog is turned off, so it can't end the wedge
    instead."""
    stall = os.path.join(fppd.media, "tmp", "logstall")
    fppd.settings(MainLoopStallTimeout="0")
    fppd.start(preload=[shims.build("life_logstall.c")], extra_env={"LIFE_LOGSTALL_FILE": stall})
    open(stall, "w").close()
    try:
        fppd.command("No Such Command", timeout=3)  # logged on an HTTP thread, which wedges
    except Exception:
        pass
    fppd.wait_for(lambda: os.path.exists(stall + ".held"), timeout=10,
                  what="a thread to wedge in a log write")
    started = time.monotonic()
    fppd.crash_expected = signal.SIGABRT
    tgkill(fppd.proc.pid, fppd.proc.pid, signal.SIGABRT)
    try:
        rc = fppd.proc.wait(timeout=170)
    except subprocess.TimeoutExpired:
        raise AssertionError(f"the crash handler was still running 170 s after the signal\n{fppd.tail()}")
    took = time.monotonic() - started
    fppd.exit_expected = True
    assert rc == -signal.SIGALRM, \
        f"fppd exited with {describe_rc(rc)} after {took:.0f} s, not by the crash handler's watchdog\n{fppd.tail()}"
    assert 100 <= took <= 150, f"the crash handler's watchdog fired {took:.0f} s in"


def test_a_main_loop_stall_names_the_call_it_is_stuck_in(fppd):
    """The main-loop watchdog's stall line names the call the loop last
    entered -- here 'epoll/callbacks', where life_mainstall.so holds it --
    and so does its line once the loop moves again.

    Regression: ca86a06a3. The watchdog said only that there had been no
    iteration for so many seconds; a stalled main thread that gdb couldn't
    unwind past one bare libc frame left no clue which call it was in.
    """
    stall = os.path.join(fppd.media, "tmp", "stall")
    fppd.settings(MainLoopStallTimeout="2", MainLoopStallRestartTimeout="120")
    fppd.start(preload=[shims.build("life_mainstall.c")], extra_env={"LIFE_STALL_FILE": stall})
    time.sleep(1)
    open(stall, "w").close()
    fppd.wait_for(lambda: os.path.exists(stall + ".held"), timeout=10, what="the main loop to stall")
    fppd.wait_for(lambda: "Main loop watchdog: no main loop iteration" in fppd.log(), timeout=30,
                  interval=0.5, what="the watchdog's stall line")
    os.remove(stall)
    fppd.wait_for(lambda: "Main loop watchdog: loop resumed" in fppd.log(), timeout=30,
                  interval=0.5, what="the watchdog's resumed line")
    log = fppd.log()
    stalled = [l for l in log.splitlines() if "Main loop watchdog: no main loop iteration" in l]
    resumed = [l for l in log.splitlines() if "Main loop watchdog: loop resumed" in l]
    assert all("stalled in 'epoll/callbacks'" in l for l in stalled), stalled
    assert all("(was in 'epoll/callbacks')" in l for l in resumed), resumed


def test_the_resumed_line_names_the_call_that_stalled(fppd):
    """The main loop stalls outside its wait: the scheduler reloads
    schedule.json, which this test holds locked, as a save that got stuck
    would. The stall line names 'scheduler', and so does the line once the
    loop moves again.

    Regression: 275928882 (fpp#3500). The resumed line named whatever call
    the loop was in when the watchdog next looked, up to two seconds after
    it moved on. That is nearly always
    'epoll/callbacks', where a healthy loop waits, so the scenario above,
    which stalls it there, could not tell the two apart."""
    fppd.write("config/schedule.json", [])
    fppd.settings(MainLoopStallTimeout="2", MainLoopStallRestartTimeout="120")
    fppd.start()
    time.sleep(1)

    def lines():
        """The calls named by the stall lines and by the resumed lines."""
        log = fppd.log()
        return (re.findall(r"Main loop watchdog: no main loop iteration for \d+ seconds, stalled in '([^']*)'", log),
                re.findall(r"Main loop watchdog: loop resumed \(was in '([^']*)'\)", log))

    def all_resumed():
        stalled, resumed = lines()
        return (stalled, resumed) if len(stalled) == len(resumed) else None

    # A stall while fppd started, on a slow machine: the watchdog logs no
    # second one until it has said that the first is over. It can take over
    # 40 s to say so, as gdb's stack dump comes first.
    fppd.wait_for(all_resumed, timeout=60, interval=0.5, what="an earlier stall to end")
    with open(os.path.join(fppd.media, "config", "schedule.json")) as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        fppd.post("/fppd/schedule", {"command": "reload"})
        fppd.wait_for(lambda: "scheduler" in lines()[0], timeout=30, interval=0.5,
                      what="the watchdog to say the loop is stalled in the scheduler")
    stalled, resumed = fppd.wait_for(all_resumed, timeout=60, interval=0.5, what="the watchdog's resumed line")
    assert resumed == stalled


def test_a_restart_timeout_turned_off_while_running_holds(fppd):
    """MainLoopStallRestartTimeout set to 0 in the settings file of a running
    fppd, to keep a stalled player alive for a look: fppd says so, a stall
    well past the old timeout no longer ends it, and the playlist is still
    playing when the loop moves again.
    test_a_stalled_main_loop_is_restarted_and_the_show_resumes is the
    control: at 8 s, left alone, it is restarted.

    The timeouts used to be read once at startup, so this change was
    silently ignored. Coverage, not a red check."""
    stall = os.path.join(fppd.media, "tmp", "stall")
    settings = os.path.join(fppd.media, "settings")
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(300)]))
    fppd.settings(MainLoopStallTimeout="2", MainLoopStallRestartTimeout="8")
    fppd.start(preload=[shims.build("life_mainstall.c")], extra_env={"LIFE_STALL_FILE": stall})
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=10, what="the playlist to start")

    with open(settings) as f:
        text = f.read()
    assert 'MainLoopStallRestartTimeout = "8"' in text, text
    with open(settings + ".new", "w") as f:
        f.write(text.replace('MainLoopStallRestartTimeout = "8"', 'MainLoopStallRestartTimeout = "0"'))
    os.replace(settings + ".new", settings)
    fppd.wait_for(lambda: "restart timeout changed to 0 seconds (restart disabled)" in fppd.log(),
                  timeout=15, interval=0.5, what="the watchdog to take the new timeout")

    open(stall, "w").close()
    fppd.wait_for(lambda: os.path.exists(stall + ".held"), timeout=10, what="the main loop to stall")
    held = time.monotonic()
    stalled = "fppd main loop is stalled"
    fppd.wait_for(lambda: any(stalled in w for w in status(fppd).get("warnings", [])),
                  timeout=30, interval=0.5, what="the stall warning")
    # gdb's stack dump comes between the warning and the restart check, and
    # is bounded at 30 s.
    while time.monotonic() - held < 40:
        fppd.check_alive()
        time.sleep(1)
    os.remove(stall)
    fppd.wait_for(lambda: "Main loop watchdog: loop resumed" in fppd.log(), timeout=20, what="the loop to resume")
    fppd.wait_for(lambda: not any(stalled in w for w in status(fppd).get("warnings", [])),
                  timeout=10, interval=0.5, what="the stall warning to clear")
    assert status(fppd).get("status_name") == "playing", status(fppd)
