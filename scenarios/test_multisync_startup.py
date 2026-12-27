"""What MultiSync's discovery and configured-output bookkeeping cost fppd's
startup: a scan of devices that never finish answering, an output hostname
that no longer resolves, and how often co-universes.json is re-read for the
ranges map. And what a MultiSync socket that can't be opened costs the
player's own show, at startup and later.
"""

import collections
import os
import re
import shutil
import subprocess
import sys
import time

import pytest

import shims
from capture import UdpCapture
from ddp import DdpReceiver
from fake_devices import device_network
from fseq import unique_frames
from multisync import PORT, parse_sync
from show import CHANNELS, install, playlist, status


def main_loop_after(fppd):
    """Seconds from fppd's start to "Starting main processing loop"."""
    fppd.wait_for(lambda: "Starting main processing loop" in fppd.log(), timeout=60,
                  interval=0.2, what="fppd to reach its main loop")
    return time.monotonic() - fppd.started


def test_a_scan_of_devices_that_never_answer_does_not_hold_startup(fppd):
    """An HTTP discovery scan (MultiSyncHTTPSubnets) of eight FPP-looking
    devices that serve their front page and then never answer the
    detector's /api/system/info: fppd reaches its main loop as quickly as
    without them, and its API answers meanwhile.

    Regression: ecc7fa3df. Discover() ran the scan inline on the main loop
    at startup, with each answering device's detector making blocking curl
    calls one after another: 30 s each here, so fppd sat four minutes short
    of its main loop, outputs and schedule not running.
    """
    addresses = [f"10.88.0.{i}" for i in range(10, 18)]
    server = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hanging_device_server.py")
    with device_network(addresses) as run:
        p = run(sys.executable, "-I", server, ",".join(addresses))
        assert p.stdout.readline().strip() == "ready", "the hanging device server did not start"
        fppd.settings(MultiSyncHTTPSubnets=",".join(addresses))
        fppd.start()
        took = main_loop_after(fppd)
        assert took < 20, f"fppd reached its main loop {took:.0f} s after starting"
        assert fppd.get("/fppd/status", timeout=5)["status_name"]


GONE = "fpp-test-output.invalid"


def universes_to(address, n=2):
    return {"channelOutputs": [{
        "type": "universes", "enabled": 1, "startChannel": 1, "channelCount": 510 * n,
        "universes": [{"active": 1, "description": "", "id": i + 1, "startChannel": 510 * i + 1,
                       "size": 510, "type": 1, "address": address, "priority": 0,
                       "monitor": 0, "deDuplicate": 0, "channelCount": 510}
                      for i in range(n)]}]}


def test_an_output_hostname_is_looked_up_once_at_startup(fppd):
    """Two E1.31 universes sent to a hostname that doesn't resolve: fppd
    looks the name up once while it starts, however many places need it --
    a failed lookup is remembered too. (countgai.c fails the lookup at once
    and records who asked; a real resolver takes seconds to fail one.) Not
    counted: libcurl resolving the name itself, on its own resolver thread,
    for HTTP discovery's probe of the configured address.

    Regression: dff716566. Nothing remembered a lookup: MultiSync's range
    map, its sync destinations and each UDP output resolved the name again,
    all on the main thread, and a dead name cost a resolver timeout every
    time -- 23 s of a 26 s start on a player with two such hostnames.
    """
    log = os.path.join(fppd.media, "tmp", "countgai.log")
    fppd.write("config/co-universes.json", universes_to(GONE))
    fppd.start(preload=[shims.build("countgai.c")],
               extra_env={"COUNTGAI_NAME": GONE, "COUNTGAI_FILE": log})
    main_loop_after(fppd)
    time.sleep(3)
    lookups = readers(log, first_field=True)
    mine = [s for s in lookups if "libcurl" not in s]
    assert mine, "fppd never looked the name up, so this proves nothing:\n" + "\n\n".join(lookups)
    assert len(mine) == 1, f"{len(mine)} lookups of one name:\n" + "\n\n".join(mine)


def readers(trace_file, first_field=False):
    """For each call a shim recorded (readtrace.c, countgai.c), the names of
    the functions on its call stack (addr2line, so inlined and file-local
    functions count too). first_field: each line starts with a thread name."""
    if not os.path.exists(trace_file):
        return []
    with open(trace_file) as f:
        lines = [line.split() for line in f if line.strip()]
    heads = [line.pop(0) if first_field else "" for line in lines]
    stacks = [[fr.split("@") for fr in line] for line in lines]
    names = {}
    if shutil.which("addr2line"):
        by_obj = collections.defaultdict(set)
        for stack in stacks:
            for obj, off, _ in stack:
                by_obj[obj].add(off)
        for obj, offs in by_obj.items():
            offs = sorted(offs)
            out = subprocess.run(["addr2line", "-a", "-f", "-i", "-C", "-e", obj, *("0x" + o for o in offs)],
                                 capture_output=True, text=True).stdout.splitlines()
            cur, k = None, 0
            for line in out:
                if re.fullmatch(r"0x[0-9a-f]+", line):
                    cur, k = (obj, "%x" % int(line, 16)), 0
                    names[cur] = []
                elif cur is not None:
                    if k % 2 == 0:  # function, then file:line, per (inlined) frame
                        names[cur].append(line)
                    k += 1
    result = []
    for head, stack in zip(heads, stacks):
        funcs = [head] if head else []
        for obj, off, sym in stack:
            funcs.append(sym if sym != "-" else os.path.basename(obj))
            funcs.extend(names.get((obj, off), []))
        result.append(" | ".join(funcs))
    return result


def test_the_output_ranges_map_is_built_once_at_startup(fppd):
    """MultiSync's map of configured output ranges (the channel ranges it
    lists for non-FPP remotes) is built from co-universes.json once while
    fppd starts, not again when the channel outputs start watching the same
    file. readtrace.c records the call stack of every read of the file.

    Regression: 6611378ae. Each watcher "primed" itself by firing every
    callback on the file, so the channel outputs' registration re-ran
    MultiSync's reload: a second read of the file and, before dff716566
    cached lookups, a second blocking lookup of every output hostname in it.

    The map is 53185d08f's cache, built when the file is watched: without it
    there is no startup build at all (the list rebuilt it on every request,
    which this does not check).
    """
    trace = os.path.join(fppd.media, "tmp", "readtrace.log")
    fppd.write("config/co-universes.json", universes_to("10.20.30.90"))
    fppd.start(preload=[shims.build("readtrace.c")],
               extra_env={"READTRACE_SUFFIX": "/co-universes.json", "READTRACE_FILE": trace})
    main_loop_after(fppd)
    time.sleep(1)
    reads = readers(trace)
    multisync = [r for r in reads if "ReloadConfiguredOutputRanges" in r]
    outputs = [r for r in reads if "ReloadChannelOutputsForFile" in r or "InitializeChannelOutputs" in r]
    assert outputs, "the channel outputs' read wasn't seen, so the trace proves nothing:\n" + "\n".join(reads)
    assert len(multisync) == 1, f"{len(multisync)} builds of the ranges map:\n" + "\n\n".join(multisync)


REMOTE = "127.0.0.2"
STEP_MS = 50


def socket_warnings(fppd):
    return [w for w in status(fppd).get("warnings", []) if w.startswith("MultiSync: could not")]


def assert_full_rate(shown, lookup, seconds):
    """`shown`, the (time, frame) a receiver got in `seconds`, is the
    sequence at 20 fps: every frame, in order, with no pause."""
    got = [(t, lookup.get(d[:CHANNELS])) for t, d in shown]
    assert len(got) >= seconds * 1000 / STEP_MS - 5, f"{len(got)} frames in {seconds} s of a 20 fps show"
    steps = [(a, b) for (_, a), (_, b) in zip(got, got[1:]) if a is None or b != a + 1]
    assert not steps, f"frames dropped or repeated: {steps[:5]}"
    longest = max(b - a for (a, _), (b, _) in zip(got, got[1:]))
    assert longest < 0.25, f"the lights stood still for {longest:.2f} s"


@pytest.mark.parametrize("check", ["show_and_sync", pytest.param("warning_clears", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: nothing takes the MultiSync socket warning down once the socket opens"))])
def test_a_control_socket_that_cannot_open_costs_only_the_sync(fppd, check):
    """A player that hasn't sent any MultiSync yet runs out of descriptors
    (co_net_failsock.c) and is asked for a command on a remote: the warning
    names the control socket, nothing is sent, and the player's own lights
    go on at full rate. The next command after sockets open again reaches the
    remote -- and the warning should come down, which it doesn't.

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(1200, CHANNELS)
    lookup = {f: i for i, f in enumerate(frames)}
    flag = os.path.join(fppd.media, "tmp", "failsock")

    def ask(name):
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True, "multisyncHosts": REMOTE,
                               "args": [name, "Value", "1", "1", "0", "100", ""]})

    def reached(name):
        return [p for _, _, _, p in cap.snapshot() if p[4:5] == b"\x06" and name.encode() + b"\0" in p]

    with DdpReceiver(CHANNELS) as rx, UdpCapture(PORT, REMOTE) as cap:
        install(fppd, frames, step_ms=STEP_MS)
        fppd.settings(MultiSyncRemotes=REMOTE)
        fppd.start(preload=[shims.build("co_net_failsock.c")], extra_env={"CO_FAILSOCK_FLAG": flag})
        fppd.command("Start Playlist", "Show", "false", "false")
        assert rx.wait_frames(20), "the show never started"
        assert not socket_warnings(fppd)
        open(flag, "w").close()
        since = time.monotonic()
        ask("Lost")
        fppd.wait_for(lambda: socket_warnings(fppd) == ["MultiSync: could not open control socket"],
                      timeout=5, what="the warning about the control socket")
        time.sleep(max(0.0, since + 3 - time.monotonic()))
        os.unlink(flag)
        ask("Found")
        fppd.wait_for(lambda: reached("Found"), timeout=5, what="a command to reach the remote again")
        time.sleep(1)
        during = [(t, d) for t, d in rx.snapshot(since=since) if t < since + 4]
    assert not reached("Lost"), "a command was sent with no socket to send it on"
    assert_full_rate(during, lookup, 4)
    if check == "warning_clears":
        assert not socket_warnings(fppd), "the socket is open and in use, and the warning is still up"


def test_a_playlist_sync_with_no_control_socket_still_plays_here(fppd, audio):
    """A plugin's SyncPlaylistToMS() that also sends to the remotes, on a
    player with MultiSync off whose control socket can't be opened: the
    entry's sequence and song play here all the same, moving on to another
    entry stops them and plays its own, and none of it is sent. Once the
    socket opens, the next call's packets reach the remote.

    Coverage, not a red check: no fix is behind it."""
    import plugin_build
    from audio import write_tone_wav
    flag = os.path.join(fppd.media, "tmp", "failsock")
    shows = {}
    for n, name in enumerate(("A", "B")):
        frames = unique_frames(600, CHANNELS, first=n * 1000)
        shows[name] = {f: i for i, f in enumerate(frames)}
        install(fppd, frames, seq=f"{name}.fseq", playlist_name=name, step_ms=STEP_MS)
        write_tone_wav(os.path.join(fppd.media, "music", f"{name}.wav"), 30)
        fppd.write(f"playlists/{name}.json", playlist(name, [{
            "type": "both", "enabled": 1, "playOnce": 0, "sequenceName": f"{name}.fseq", "mediaName": f"{name}.wav"}]))
    plugin_build.build_and_install(fppd, "syncplaylistplugin.cpp", "fpp-sync")
    fppd.settings(MultiSyncRemotes=REMOTE)

    with DdpReceiver(CHANNELS) as rx, UdpCapture(PORT, REMOTE) as cap:
        def sync(name, ms):
            """Sync to `name` at `ms`: the lights show it from there, or a
            little after, and its song plays."""
            first = ms // STEP_MS
            since = time.monotonic()
            assert str(fppd.command("fpp-sync SyncSend", str(ms), "0", name)) == "ok"
            fppd.wait_for(lambda: status(fppd).get("current_song") == f"{name}.wav", timeout=10,
                          what=f"{name}.wav to play")
            at = fppd.wait_for(lambda: rx.last() and max(0, shows[name].get(rx.last()[:CHANNELS], 0) - first + 1),
                               timeout=10, what=f"{name}.fseq at frame {first}") + first - 1
            took = time.monotonic() - since
            assert at <= first + took * 1000 / STEP_MS + 5, f"{name}.fseq is at frame {at} after {took:.1f} s"
            assert took < 4, f"{name}.fseq took {took:.1f} s to get to frame {first}"

        def sent():
            return [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s]

        fppd.start(preload=[shims.build("co_net_failsock.c")], extra_env={"CO_FAILSOCK_FLAG": flag})
        fppd.wait_for(lambda: "fpp-sync SyncSend" in {c["name"] for c in fppd.get("/commands")},
                      timeout=15, interval=0.25, what="the plugin to load")
        open(flag, "w").close()
        sync("A", 5000)
        sync("B", 10000)
        assert socket_warnings(fppd) == ["MultiSync: could not open control socket"]
        assert not sent(), f"sent with no socket: {sent()}"
        os.unlink(flag)
        sync("A", 5000)
        time.sleep(0.5)
        got = {(s.action, s.filename) for s in sent()}
    fppd.command("Stop Now")
    for action, name in (("stop", "B.fseq"), ("open", "A.fseq"), ("start", "A.fseq"),
                         ("stop", "B.wav"), ("open", "A.wav"), ("start", "A.wav"), ("sync", "A.wav")):
        assert (action, name) in got, f"{action} {name} never reached the remote: {sorted(got)}"


@pytest.mark.parametrize("which", [None, *(pytest.param(w, marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: fppd exits at startup when a MultiSync socket can't be opened"))
    for w in ("receive", "broadcast", "control"))])
def test_a_multisync_socket_that_cannot_open_at_startup_does_not_stop_the_show(fppd, which):
    """The player's own show runs, with a warning that names the socket, when
    one of MultiSync's three sockets can't be opened as fppd starts
    (co_net_failsock.c fails that one: they open in this order). None: they
    all open, the show runs and there is no warning.

    Today fppd exits with status 1, and systemd starts it again into the
    same failure, five times. (test_startup.py's
    test_failed_startup_exits_cleanly uses that exit, by holding the port, to
    check that a startup that gives up ends cleanly; a fix here means it
    needs another way to make startup fail.)

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(400, CHANNELS)
    lookup = {f: i for i, f in enumerate(frames)}
    env = {}
    if which:
        flag = os.path.join(fppd.media, "tmp", "failsock")
        open(flag, "w").close()
        env = {"CO_FAILSOCK_FLAG": flag, "CO_FAILSOCK_THREAD": "fppd",
               "CO_FAILSOCK_SKIP": str(("receive", "broadcast", "control").index(which))}
    install(fppd, frames, step_ms=STEP_MS)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
    with DdpReceiver(CHANNELS) as rx:
        try:
            fppd.start(preload=[shims.build("co_net_failsock.c")], extra_env=env)
        except AssertionError:
            fppd.exit_expected = True  # it is gone: nothing left for the fixture to stop
            log_name = {"receive": "Error opening Receive socket", "control": "Error opening MultiSync socket",
                        "broadcast": "Error opening MultiSync broadcast socket"}
            if log_name.get(which, "?") not in fppd.log() or fppd.proc.returncode != 1 or fppd.sanitizer_reports():
                raise RuntimeError("fppd died of something else:\n" + fppd.tail())
            raise
        if which:
            os.unlink(flag)
        assert socket_warnings(fppd) == ([f"MultiSync: could not open {which} socket"] if which else [])
        fppd.command("Start Playlist", "Show", "false", "false")
        assert rx.wait_frames(20), "the show never started"
        since = time.monotonic()
        time.sleep(3)
        during = [(t, d) for t, d in rx.snapshot(since=since) if t < since + 3]
    assert_full_rate(during, lookup, 3)
