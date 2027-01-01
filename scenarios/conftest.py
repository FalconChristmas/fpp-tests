import os
import re
import shutil

import pytest

from fppd import Fppd, FppdCrashed


@pytest.fixture
def fppd(request):
    """A fresh media directory and an fppd that is not started yet.

    Write any config the scenario needs, then call fppd.start(). On teardown
    fppd must still be alive, must stop cleanly, must have produced no
    sanitizer report, and must not have logged a crash -- a scenario passes
    only if all four hold. A scenario that has stopped fppd and checked that
    itself sets fppd.exit_expected, which leaves only the last; one that
    crashes fppd on purpose sets fppd.crash_expected to the signal.
    """
    tree = os.environ.get("FPP_TREE")
    if not tree:
        pytest.exit("FPP_TREE is not set; run the suite through run.sh")
    f = Fppd(tree)
    teardown_failed = False
    try:
        yield f
        if f.proc is not None and not test_failed(request):
            teardown_failed = True
            failure = None
            if not f.exit_expected:
                try:
                    f.check_alive()
                    rc = f.stop()
                    reports = f.sanitizer_reports()
                    assert not reports, "sanitizer report:\n" + "\n".join(r[:8000] for r in reports)
                    assert rc == 0, f"fppd exited with {rc} on SIGTERM\n{f.tail()}"
                except Exception as e:
                    failure = e
            # A crash comes first: it can be why fppd died, or didn't stop in
            # time, and nothing above says so. Or nothing above failed.
            try:
                crashes = f.crashes()
            except Exception as e:  # a log that can't be read, say
                if failure:
                    raise failure from e
                raise
            if crashes:
                raise FppdCrashed(crash_message(crashes) + (
                    f"\n\nThe fixture also found: {type(failure).__name__}: {failure}" if failure else ""))
            if failure:
                raise failure
            teardown_failed = False
    finally:
        if teardown_failed or test_failed(request):
            try:
                f.backtrace()
            except Exception as e:  # never mask the real failure
                print(f"could not take a backtrace: {e}")
            # Stop fppd before copying its media directory: a copy taken
            # while it still writes there can trip over files that vanish.
            f.kill()
            if test_failed(request):
                try:
                    crashes = f.crashes()
                    if crashes:  # shown with the scenario's own failure
                        print(crash_message(crashes))
                except Exception as e:  # never mask the real failure
                    print(f"could not look for a crash: {e}")
            if os.environ.get("FPP_TESTS_ARTIFACTS"):
                try:
                    save_artifacts(f, request.node.nodeid)
                except Exception as e:  # never mask the real failure
                    print(f"could not save artifacts: {e}")
        f.cleanup()


_GUARD = "/tests/scripts/net_guard.py"


def _guarded():
    """run.sh installs scripts/net_guard.py in the container before pytest
    starts; run-local.sh needs none (each fppd is in a loopback-only network
    namespace)."""
    import subprocess
    try:
        return subprocess.run(["nft", "list", "table", "inet", "fpp_tests_guard"],
                              capture_output=True).returncode == 0
    except OSError:  # no nft (a device)
        return False


def _take_off_network():
    import subprocess
    out = subprocess.run(["python3", _GUARD, "take"], capture_output=True, text=True, check=True).stdout
    return [l for l in out.splitlines() if l.strip()]


@pytest.fixture(autouse=True)
def off_network_guard(request):
    """Lists what a scenario's fppd sent past the container's Docker networks:
    a MultiSync packet, an output's data or a request to an address that is
    on some developer's own network -- or a show's.  scripts/net_guard.py sent
    it nowhere, so the scenario ran as on a network with nothing at that
    address; it goes to off-network.txt beside the run's results.  New
    scenarios should not add to it: an address that must answer nothing is one
    of the documentation ranges (192.0.2.0/24, 198.51.100.0/24,
    203.0.113.0/24), which the guard does not list."""
    if not _guarded():
        yield
        return
    _take_off_network()  # anything before this scenario is not its doing
    yield
    stopped = _take_off_network()
    if stopped and os.environ.get("FPP_TESTS_ARTIFACTS"):
        with open(os.path.join(os.environ["FPP_TESTS_ARTIFACTS"], "off-network.txt"), "a") as f:
            f.writelines(f"{request.node.nodeid}\t{l}\n" for l in stopped)


def test_failed(request):
    return any(getattr(request.node, "rep_" + when, None) is not None and
               getattr(request.node, "rep_" + when).failed for when in ("setup", "call"))


def crash_message(crashes):
    return "fppd crashed (its crash handler's lines in fppd.log):\n" + "\n\n".join(crashes)


def save_artifacts(f, nodeid):
    """Keep a failed scenario's media directory (logs, sanitizer reports and
    the config it ran with) where run.sh can hand it back to the host."""
    name = re.sub(r"[^A-Za-z0-9_.-]+", "_", nodeid)
    dest = os.path.join(os.environ["FPP_TESTS_ARTIFACTS"], name)
    shutil.rmtree(dest, ignore_errors=True)
    shutil.copytree(f.media, dest, symlinks=True, ignore_dangling_symlinks=True,
                    dirs_exist_ok=True)


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "host_pru: drives the real PRUs (the real_pru fixture), so it runs only "
        "under run-local.sh --host-pru, which the PRU scenarios that need them hidden can't share")
    config.addinivalue_line(
        "markers", "host_cape: needs the cape's real signed EEPROM and its real pinmux as well "
        "(the real_cape fixture), so it runs only under run-local.sh --host-pru --host-i2c "
        "--host-pinctrl")
    config.addinivalue_line(
        "markers", "fppinit_board(board): the fppinit fixture runs that board's build of fppinit "
        "(pi, bb64 or bbb), made in the container; elsewhere it needs the board")
    config.addinivalue_line(
        "markers", "fpp11: about something only FPP 11 has; skipped on a tree that is not FPP 11")


def is_fpp11():
    """Whether the tree under test is FPP 11: it has the front door. Not its
    version: until FPP 11 is on master, both say 10.x-master."""
    tree = os.environ.get("FPP_TREE", "")
    assert os.path.isdir(os.path.join(tree, "src")), f"no fpp tree at FPP_TREE ({tree!r})"
    return os.path.isdir(os.path.join(tree, "src/frontdoor"))


def pytest_collection_modifyitems(config, items):
    """Mark what asks for real_pru, so a device run can take those in a pass
    of their own (-m host_pru) and the rest without them (-m "not host_pru").
    The ones that ask for real_cape also need the real I2C bus and pinmux
    (-m host_cape), a pass of its own again."""
    for item in items:
        names = getattr(item, "fixturenames", ())
        if "real_pru" in names:
            item.add_marker(pytest.mark.host_pru)
        if "real_cape" in names:
            item.add_marker(pytest.mark.host_cape)
    fpp11 = [item for item in items if item.get_closest_marker("fpp11")]
    if fpp11 and not is_fpp11():
        for item in fpp11:
            item.add_marker(pytest.mark.skip(reason="FPP 11 only"))


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_makereport(item, call):
    rep = yield
    setattr(item, "rep_" + rep.when, rep)
    return rep


@pytest.fixture
def audio(fppd):
    """A PipeWire null sink for fppd to play into (start it before fppd),
    and fppd's settings pointed at it."""
    from audio import SINK, AudioServer, HostAudio
    if os.environ.get("FPP_TESTS_HOST_AUDIO"):
        server = HostAudio()
        fppd.settings(MediaBackend="pipewire-simple", PipeWireSinkName=server.sink,
                      volume=server.volume)
        yield server
        return
    if not shutil.which("pipewire") or not shutil.which("wireplumber"):
        pytest.skip("PipeWire and WirePlumber are not installed")
    server = AudioServer()
    fppd.settings(MediaBackend="pipewire-simple", PipeWireSinkName=SINK, volume="100")
    try:
        yield server
    finally:
        server.close()
