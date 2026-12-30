"""The fppd fixture's own check that no fppd of a scenario crashed. A crash on a
thread other than the main one can leave no other trace: fppd's crash handler
takes the signal, so the sanitizer reports nothing, and the main thread can exit
with 0 while the handler still waits for gdb."""

import os
import re
import signal
import subprocess
import sys

import pytest

from fppd import sanitizer

# Each scenario below is run by a pytest of its own, with this suite's conftest,
# so that the fixture failing it is a result here and not a failure.
# crashthread.so crashes a thread of fppd's; a gdb that sleeps keeps the crash
# handler busy while the main thread stops.
SCENARIO = '''
import os
import signal

import pytest

import shims


@pytest.fixture(autouse=True)
def off_network_guard():
    """Not the conftest's: what this fppd sends off the network is left for the
    outer run's to list."""


def start_and_crash(fppd):
    bindir = os.path.join(fppd.media, "tmp", "bin")
    fppd.write("tmp/bin/gdb", "#!/bin/sh\\nexec sleep 25\\n")
    os.chmod(os.path.join(bindir, "gdb"), 0o755)
    crash = os.path.join(fppd.media, "tmp", "crash")
    fppd.start(preload=[shims.build("crashthread.c", libs=("-lpthread",))],
               extra_env={"CRASHTHREAD_FILE": crash, "PATH": f"{bindir}:{os.environ['PATH']}"})
    open(crash, "w").close()
    fppd.wait_for(lambda: "Crash handler called" in fppd.log(), what="the crash handler")


def stop_with_0(fppd):
    rc = fppd.stop()
    assert rc == 0, f"exit {rc}, so this proves nothing: the crash shows without the log\\n{fppd.tail()}"
    assert not fppd.sanitizer_reports(), "a sanitizer report, so this proves nothing"


def test_scenario(fppd):
'''

STOPPED_BY_THE_FIXTURE = '''
    start_and_crash(fppd)
'''

STOPPED_BY_THE_SCENARIO = '''
    start_and_crash(fppd)
    stop_with_0(fppd)
    fppd.exit_expected = True
'''

IN_AN_EARLIER_RUN = '''
    start_and_crash(fppd)
    stop_with_0(fppd)
    os.killpg(fppd.proc.pid, signal.SIGKILL)  # the crash handler's helpers, still waiting for gdb
    log = os.path.join(fppd.media, "logs", "fppd.log")
    os.rename(log, log + ".1")
    fppd.start()
'''

EXPECTED = '''
    fppd.crash_expected = signal.SIGSEGV
    start_and_crash(fppd)
    stop_with_0(fppd)
    fppd.exit_expected = True
'''

# The SIGSEGV of the first fppd is expected, the SIGABRT of the second is not.
ANOTHER_SIGNAL_TOO = EXPECTED + '''
    os.killpg(fppd.proc.pid, signal.SIGKILL)
    fppd.start()
    fppd.proc.send_signal(signal.SIGABRT)
    fppd.proc.wait(timeout=150)  # the crash handler gives gdb up to 40 s
'''

ALREADY_DEAD = '''
    fppd.start()
    fppd.proc.send_signal(signal.SIGABRT)
    fppd.proc.wait(timeout=150)
'''

# As when the main thread waits to join the thread that crashed.
DOES_NOT_STOP = '''
    start_and_crash(fppd)
    def stop():
        raise TimeoutError("fppd did not exit")
    fppd.stop = stop
'''

SANITIZER_REPORT = '''
    start_and_crash(fppd)
    fppd.write(f"logs/asan.{fppd.proc.pid}", "a report")
'''

A_LOG_VANISHES = '''
    fppd.start()
    fppd.proc.kill()
    fppd.proc.wait(timeout=60)
    def crashes():
        raise FileNotFoundError("fppd.log.1 is gone")
    fppd.crashes = crashes
'''

THE_SCENARIO_FAILS = '''
    start_and_crash(fppd)
    assert not "the scenario's own failure"
'''

A_KNOWN_BUG = THE_SCENARIO_FAILS + '''

pytestmark = pytest.mark.xfail(strict=True, raises=AssertionError, reason="a known bug")
'''

not_under_tsan = pytest.mark.skipif(sanitizer() == "tsan",
                                    reason="the crash handler is signal-unsafe by design")


def logged(line):
    return "2026-01-01 00:00:00.000 fppd(71) [General] fppd.cpp:946: " + line


def run_scenario(tmp_path, body):
    """Run SCENARIO with this body under the suite's conftest: (exit code, output)."""
    here = os.path.dirname(os.path.abspath(__file__))
    path = tmp_path / "test_inner.py"
    path.write_text(SCENARIO + body)
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    env = dict(os.environ, FPP_TESTS_ARTIFACTS=str(artifacts),
               PYTHONPATH=os.pathsep.join(filter(None, [here, os.environ.get("PYTHONPATH")])))
    for name in ("CI", "BUILD_NUMBER"):  # with these pytest shows a failure's whole message twice
        env.pop(name, None)
    r = subprocess.run([sys.executable, "-m", "pytest", "-p", "no:cacheprovider", "-p", "conftest",
                        "--rootdir", str(tmp_path), str(path)],
                       cwd=tmp_path, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=240)
    return r.returncode, r.stdout


CRASHED = "FppdCrashed: fppd crashed"
SEGV, ABRT = "signal=11 (SIGSEGV", "signal=6 (SIGABRT"


def also_found(out):
    """What the fixture says it found besides the crash (as shown, not in the
    source line that says it)."""
    return re.findall(r"The fixture also found: (\w+: .*)", out)


@not_under_tsan
@pytest.mark.parametrize("body", [STOPPED_BY_THE_FIXTURE, STOPPED_BY_THE_SCENARIO, IN_AN_EARLIER_RUN],
                         ids=["stopped by the fixture", "stopped by the scenario", "in an earlier run"])
def test_a_crash_on_another_thread_fails_the_scenario(tmp_path, body):
    """A thread of fppd's gets a SIGSEGV and fppd still exits with 0 and no
    sanitizer report: the scenario passes, and then fails in the fixture, which
    shows the crash handler's line and found nothing else. So it does when the
    scenario stopped fppd itself, and when the fppd that crashed was an earlier
    one, whose log has been renamed since."""
    rc, out = run_scenario(tmp_path, body)
    assert rc == 1 and "1 passed, 1 error" in out, out[-6000:]
    assert CRASHED in out and SEGV in out, out[-6000:]
    assert not also_found(out), out[-6000:]


@not_under_tsan
def test_a_scenario_that_expects_the_crash_passes(tmp_path):
    """The same crash with fppd.crash_expected set to its signal: nothing fails."""
    rc, out = run_scenario(tmp_path, EXPECTED)
    assert rc == 0 and "1 passed" in out and "error" not in out.splitlines()[-1], out[-6000:]


@not_under_tsan
def test_a_crash_with_another_signal_than_the_expected_one_fails(tmp_path):
    """A scenario that expects a SIGSEGV gets it, and then a SIGABRT too: it
    fails for the second, and only that one is shown."""
    rc, out = run_scenario(tmp_path, ANOTHER_SIGNAL_TOO)
    assert rc == 1 and "1 passed, 1 error" in out, out[-6000:]
    assert CRASHED in out and ABRT in out and SEGV not in out, out[-6000:]


@not_under_tsan
@pytest.mark.parametrize("body, line, other", [
    (ALREADY_DEAD, ABRT, "FppdDied: fppd exited with status 255"),
    (DOES_NOT_STOP, SEGV, "TimeoutError: fppd did not exit"),
    (SANITIZER_REPORT, SEGV, "AssertionError: sanitizer report:"),
], ids=["fppd is dead", "fppd does not stop", "a sanitizer report"])
def test_the_crash_is_reported_ahead_of_what_else_the_fixture_found(tmp_path, body, line, other):
    """fppd crashed and another of the fixture's checks fails as well: the
    crash is what the scenario fails with, and the other is added to it."""
    rc, out = run_scenario(tmp_path, body)
    assert rc == 1 and "1 passed, 1 error" in out, out[-6000:]
    assert CRASHED in out and line in out, out[-6000:]
    assert also_found(out) == [other], out[-6000:]


def test_a_log_that_cannot_be_read_does_not_hide_what_else_was_found(tmp_path):
    """fppd is dead, and the look for a crash then fails on a log that is gone:
    the scenario still fails with how fppd died."""
    rc, out = run_scenario(tmp_path, A_LOG_VANISHES)
    assert rc == 1 and "1 passed, 1 error" in out, out[-6000:]
    assert "FppdDied: fppd exited with signal SIGKILL" in out and "fppd.log.1 is gone" in out, out[-6000:]


@not_under_tsan
def test_a_scenario_that_fails_itself_mentions_the_crash(tmp_path):
    """The scenario fails and fppd had crashed: its own failure is the one
    reported, and the crash is in the output shown with it."""
    rc, out = run_scenario(tmp_path, THE_SCENARIO_FAILS)
    assert rc == 1 and "1 failed" in out.splitlines()[-1] and "error" not in out.splitlines()[-1], out[-6000:]
    assert "the scenario's own failure" in out and CRASHED not in out, out[-6000:]
    shown = out.partition("Captured stdout teardown")[2]
    assert "fppd crashed" in shown and SEGV in shown, out[-6000:]


@not_under_tsan
def test_a_known_bugs_xfail_does_not_hide_a_crash(tmp_path):
    """A scenario marked xfail(raises=AssertionError) fails as expected, and
    fppd had crashed: the crash is an error, not one more expected failure."""
    rc, out = run_scenario(tmp_path, A_KNOWN_BUG)
    assert rc == 1 and "1 xfailed, 1 error" in out, out[-6000:]
    assert CRASHED in out and SEGV in out, out[-6000:]


@pytest.mark.parametrize("line, crash", [
    ("Crash handler called in thread 71:  signal=11 (SIGSEGV: Segmentation fault) addr=(nil) si_code=-6", True),
    ("Crash handler called in thread 71:  signal=7 (SIGBUS: Bus error) addr=0x1000 si_code=2", True),
    ("Crash handler called:  11", True),
    ('#5  0x1 in _log (format="Crash handler called in thread %u:  signal=%d (SIG%s: %s) addr=%p")', False),
    ("Crash handler called in thread 71:  signal=10 (SIGUSR1: User defined signal 1) addr=0x1 si_code=0", False),
    ("Crash handler called in thread 71:  signal=3 (SIGQUIT: Quit) addr=0x1 si_code=0", False),
], ids=["SIGSEGV", "SIGBUS", "before 5ac878d97", "the format string", "SIGUSR1", "SIGQUIT"])
def test_which_of_the_handlers_lines_are_a_crash(fppd, line, crash):
    """SIGUSR1 and SIGQUIT ask a running fppd for a stack dump, which the crash
    handler makes: not a crash. Nor is its format string, quoted in a stack gdb
    wrote. Any other signal is one."""
    line = logged(line)
    fppd.write("logs/fppd.log", f"{logged('before')}\n{line}\n{logged('after')}\n")
    assert fppd.crashes() == ([f"{line}\nafter"] if crash else [])


def test_the_crashed_threads_stack_is_shown(fppd):
    """gdb writes the stacks of all threads after the line: what is shown is the
    crashed thread's, from the fault on."""
    line = logged("Crash handler called in thread 71:  signal=11 (SIGSEGV: Segmentation fault) addr=(nil) si_code=1")
    crashed = 'Thread 2 (Thread 0x7f01 (LWP 71) "FPP-UDPWork"):'
    stacks = [
        "Stack: ", "[New LWP 71]", "",
        'Thread 3 (Thread 0x7f02 (LWP 72) "other"):', "#0  poll ()", "",
        crashed, "#0  waitpid ()", "#1  handleCrash ()", "#2  0x1 in <signal handler called> ()", "#3  Broken::run ()", "",
        'Thread 1 (Thread 0x7f03 (LWP 70) "fppd"):', "#0  epoll_wait ()", ""]
    fppd.write("logs/fppd.log", "\n".join([line, *map(logged, stacks)]))
    assert fppd.crashes() == ["\n".join([line, crashed, "#2  0x1 in <signal handler called> ()", "#3  Broken::run ()"])]


def test_only_the_expected_signal_is_accepted(fppd):
    """crash_expected takes one signal; a crash with another is still returned."""
    lines = [logged(f"Crash handler called in thread 71:  signal={s:d} ({s.name}: x) addr=(nil) si_code=1")
             for s in (signal.SIGBUS, signal.SIGSEGV)]
    fppd.write("logs/fppd.log", "\n".join(lines))
    fppd.crash_expected = signal.SIGBUS
    assert fppd.crashes() == [lines[1]]


def test_a_crash_that_is_only_on_stdout_outlives_a_restart(fppd):
    """A line fppd couldn't write to its log goes to its stdout, which the next
    start() overwrites: start() looks first, and what was seen is kept."""
    line = logged("Crash handler called in thread 71:  signal=11 (SIGSEGV: Segmentation fault) addr=(nil) si_code=1")
    fppd.write("logs/fppd.stdout", line + "\n")
    assert fppd.crashes() == [line]
    fppd.write("logs/fppd.stdout", "")
    assert fppd.crashes() == [line]


def test_a_start_looks_for_a_crash_before_it_overwrites_stdout(fppd):
    """As above, with a real start()."""
    line = logged("Crash handler called in thread 71:  signal=11 (SIGSEGV: Segmentation fault) addr=(nil) si_code=1")
    fppd.write("logs/fppd.stdout", line + "\n")
    fppd.start()
    with open(os.path.join(fppd.media, "logs", "fppd.stdout")) as f:
        assert line not in f.read(), "start() kept the old stdout, so this proves nothing"
    assert fppd.crashes() == [line]
    fppd.crash_expected = signal.SIGSEGV
