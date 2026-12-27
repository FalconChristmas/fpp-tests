"""MultiSync, both sides: fppd as master (what it announces, captured off the
loopback interface) and as remote (driven by sync packets this test sends)."""

import socket
import time

import pytest

from capture import UdpCapture
from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from multisync import PORT, parse_sync, sync_packet
from show import CHANNELS, ddp_output, install, status
from test_command_socket import send as send_command
from test_multisync_systems import interface

STEP_MS = 50
REMOTE = "127.0.0.2"


def test_master_announces_what_it_plays(fppd):
    """As master, fppd tells its remotes to open and start the sequence,
    keeps them in sync with frame numbers that match its own output, and
    tells them to stop.

    - open, then start, both at frame 0, naming the sequence;
    - sync packets with strictly increasing frames, no more than 10 apart,
      whose seconds field is frame x step time;
    - each sync's frame within 2 of what the master's own lights showed at
      that moment;
    - stop after Stop Now, then blanking.
    """
    frames = unique_frames(400, CHANNELS)
    lookup = {f: i for i, f in enumerate(frames)}
    with UdpCapture(PORT, REMOTE) as cap, DdpReceiver(CHANNELS) as rx:
        install(fppd, frames, step_ms=STEP_MS)
        fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        time.sleep(5)
        fppd.command("Stop Now")
        time.sleep(1.5)
        packets = cap.snapshot()
        wire = [(t, lookup.get(d[:CHANNELS])) for t, d in rx.snapshot()]

    syncs = [s for s in (parse_sync(t, p) for t, _, _, p in packets) if s]
    ours = [s for s in syncs if s.filename == "Show.fseq" and s.file_type == "fseq"]
    actions = [s.action for s in ours]
    assert actions[:2] == ["open", "start"], f"sequence of announcements: {actions[:6]}"
    assert ours[0].frame == 0 and ours[1].frame == 0, ours[:2]
    assert actions[-1] == "stop", f"last announcement was {actions[-1]}"

    beats = [s for s in ours if s.action == "sync"]
    assert len(beats) >= 8, f"only {len(beats)} sync packets in 5 s"
    for a, b in zip(beats, beats[1:]):
        assert b.frame > a.frame, f"sync frames went from {a.frame} to {b.frame}"
        assert b.frame - a.frame <= 10, f"sync gap of {b.frame - a.frame} frames"
    for s in beats:
        assert abs(s.seconds - s.frame * STEP_MS / 1000) < 0.002, \
            f"frame {s.frame} announced as {s.seconds:.3f} s"
        shown = [i for t, i in wire if t <= s.time and i is not None]
        if not shown and s.frame <= 2:
            continue  # sent as playback began, before the first frame reached the wire
        assert shown and abs(shown[-1] - s.frame) <= 2, \
            f"sync said frame {s.frame} while the master showed {shown[-1] if shown else None}"

    stop_at = next(s.time for s in ours if s.action == "stop")
    blanks = [t for t, _, _, p in packets if p[:4] == b"FPPD" and p[4] == 0x03 and t >= stop_at]
    assert blanks, "no blanking packet after stop"


def test_master_announces_back_to_back_sequences(fppd):
    """A master playing one sequence after another announces each: open,
    start, sync packets that begin again from the start of the second,
    and stop, for both.
    """
    from show import playlist, sequence_entry
    for name, first in (("A.fseq", 0), ("B.fseq", 5000)):
        write_fseq(f"{fppd.media}/sequences/{name}", unique_frames(60, CHANNELS, first=first),
                   step_ms=STEP_MS)
    fppd.write("playlists/AB.json", playlist("AB", [
        {"type": "sequence", "enabled": 1, "playOnce": 0, "sequenceName": n} for n in ("A.fseq", "B.fseq")]))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "AB", "false", "false")
        fppd.wait_for(lambda: [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot())
                               if s and s.filename == "B.fseq" and s.action == "stop"],
                      timeout=20, interval=0.2, what="the second sequence's stop")
        syncs = [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s]
    for name in ("A.fseq", "B.fseq"):
        actions = [s.action for s in syncs if s.filename == name]
        assert actions[:2] == ["open", "start"] and actions[-1] == "stop", f"{name}: {actions}"
        beats = [s.frame for s in syncs if s.filename == name and s.action == "sync"]
        assert len(beats) >= 3 and beats[0] <= 10, f"{name}: sync frames {beats}"


def test_remote_follows_its_master(fppd):
    """As remote, fppd plays what sync packets tell it to: it opens and
    starts the sequence, its output follows the master's frame numbers
    (including a jump), and it stops and goes dark on stop."""
    frames = unique_frames(600, CHANNELS)
    lookup = {f: i for i, f in enumerate(frames)}
    write_fseq(f"{fppd.media}/sequences/Show.fseq", frames, step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    def send(action, frame=0):
        sock.sendto(sync_packet(action, "fseq", frame, frame * STEP_MS / 1000, "Show.fseq"),
                    ("127.0.0.1", PORT))

    def shown_since(t):
        return [lookup.get(d[:CHANNELS]) for tt, d in rx.snapshot(since=t)]

    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        assert status(fppd).get("mode_name") == "remote", status(fppd).get("mode_name")
        send("open")
        time.sleep(0.5)
        send("start")
        began = time.monotonic()
        for _ in range(8):
            time.sleep(0.5)
            frame = round((time.monotonic() - began) * 1000 / STEP_MS)
            send("sync", frame)
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=5,
                      what="the remote to report playing")
        assert status(fppd).get("current_sequence") == "Show.fseq", status(fppd)
        now_frame = round((time.monotonic() - began) * 1000 / STEP_MS)
        recent = [i for i in shown_since(time.monotonic() - 0.3) if i is not None]
        assert recent and abs(recent[-1] - now_frame) <= 4, \
            f"remote showing frame {recent[-1] if recent else None}, master at {now_frame}"

        # The master jumps ahead (a seek, or a master restarted mid-show).
        jumped = time.monotonic()
        for k in range(6):
            send("sync", 400 + k * 10)
            time.sleep(0.5)
        later = [i for i in shown_since(jumped + 1.0) if i is not None]
        assert later and min(later) >= 390, \
            f"remote did not follow the jump to frame 400: showed {later[:5]}"

        send("stop")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=10,
                      what="the remote to stop")
        time.sleep(0.5)
        assert not any(rx.last()), "the remote's output was left lit after stop"
    sock.close()


def test_sync_destinations_change_without_a_restart(fppd):
    """Changing the unicast remote list while a sequence plays moves the
    sync packets to the new remote and away from the old one, without
    restarting fppd; a remote given by host name is sent to at its
    address, not broadcast.

    Regression: 3d0f12825 (destinations were built once at startup, and
    host names became 255.255.255.255). Fails on a tree from before it.
    """
    frames = unique_frames(1200, CHANNELS)
    with UdpCapture(PORT) as cap:
        install(fppd, frames, step_ms=STEP_MS)
        fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes="127.0.0.2")
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        time.sleep(2)
        changed = time.monotonic()
        fppd.settings(MultiSyncRemotes="localhost")
        time.sleep(3)
        packets = cap.snapshot()
    syncs = [(t, dst) for t, _, dst, p in packets if parse_sync(t, p)]
    before = {dst for t, dst in syncs if t < changed}
    after = {dst for t, dst in syncs if t > changed + 1.0}
    assert "127.0.0.2" in before, f"sync went to {before} before the change"
    assert "127.0.0.1" in after, f"sync went to {after} after the change to localhost"
    assert "127.0.0.2" not in after, "sync still went to the old remote after the change"


def test_all_known_remotes_take_in_a_remote_found_while_running(fppd):
    """With "send to all known remotes" (MultiSyncUnicast) on, an FPP remote
    that announces itself while fppd runs is listed as a unicast target, and
    a change to the remote list afterwards is taken in, fppd still
    answering.

    Regression: 9d210bbe9 (run with --flavor tsan). A ping from a new remote
    rebuilt the unicast list with the system-list lock held, taking the
    rebuild lock under it, while a settings reload took the two the other
    way round: an ABBA deadlock between the probe threads and the reload,
    which TSan reports as a lock-order inversion once both have run.

    Regression: 3c14514f3. The ping handler held the (non-recursive) socket
    lock across adding the system, and the unicast rebuild that follows
    takes it again: the main loop deadlocked on the first ping from a
    remote, and the next ping was never read.
    """
    from test_multisync_systems import interface, send, wait_listed
    from multisync import ping_packet
    fppd.settings(MultiSyncEnabled="1", MultiSyncUnicast="1", MultiSyncRemotes="127.0.0.2")
    with interface("10.77.0.1"):
        fppd.start()
        send(ping_packet("10.77.0.9", "unicast-peer", mode=0x08))
        wait_listed(fppd, "10.77.0.9")
        # The main loop is still reading packets.
        send(ping_packet("10.77.0.10", "later-peer"))
        wait_listed(fppd, "10.77.0.10")
        fppd.settings(MultiSyncRemotes="127.0.0.3")
        time.sleep(1)
        listed = [s for s in fppd.get("/fppd/multiSyncSystems")["systems"] if s["address"] == "10.77.0.9"]
    assert listed and listed[0]["fppModeString"] == "remote", listed


def test_settings_file_change_to_a_multisync_setting(fppd):
    """The settings file rewritten under a running fppd with a MultiSync
    remote list changed, again and again: MultiSync's listener rebuilds its
    destinations each time. Only a TSan build can tell: it reports the lock
    cycle.

    Regression: e1bee3f47. Listeners ran under the listeners lock, which a
    settings reload takes while it holds the settings lock, and MultiSync's
    listener takes its own lock and then reads a setting: a three-lock
    cycle."""
    frames = unique_frames(400, CHANNELS)
    install(fppd, frames, step_ms=STEP_MS)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes="127.0.0.2")
    fppd.start()
    fppd.command("Start Playlist", "Show", "false", "false")
    for n in range(3, 8):
        time.sleep(1.1)  # a change the file monitor sees as a new write
        fppd.settings(MultiSyncRemotes=f"127.0.0.{n}")
    time.sleep(1.5)
    fppd.get("/fppd/status")


@pytest.mark.parametrize("remotes,end", [
    ("127.0.0.3", ","), ("127.0.0.3,127.0.0.4", ","), ("127.0.0.3,127.0.0.4", "")],
    ids=["one", "two", "two_without_the_closing_comma"])
def test_a_remote_list_told_on_the_command_socket_gets_sync_at_once(fppd, remotes, end):
    """A unicast list changed while a sequence plays takes effect whole and at
    once: every remote on it gets sync, and one no longer on it gets none. The
    web API writes the file and then tells fppd with
    "SetSetting,MultiSyncRemotes,<list>,". Its PipeWire pages leave out the
    closing comma; that case has only the command, not the file.

    Regression: d2a23e0e40. fppd cut the value at its first comma, so of two or
    more remotes only the first got sync until fppd restarted. "one" passes on
    both sides.
    """
    def synced(since):
        return {dst for t, _, dst, p in cap.snapshot() if t > since and parse_sync(t, p)}

    want = set(remotes.split(","))
    with UdpCapture(PORT) as cap:
        install(fppd, unique_frames(1200, CHANNELS), step_ms=STEP_MS)
        fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        fppd.wait_for(lambda: synced(0) == {REMOTE}, timeout=10, what=f"sync to reach {REMOTE}")
        if end:
            fppd.settings(MultiSyncRemotes=remotes)
        send_command(f"SetSetting,MultiSyncRemotes,{remotes}{end}")
        told = time.monotonic() + 0.5  # past a packet already on its way
        time.sleep(2)
        got = synced(told)
    assert got == want, f"sync went to {sorted(got)} once the list was {remotes}"


QUOTED_REMOTES = ["127.0.0.2", "127.0.0.3", "127.0.0.4"]
# As each is stored in the value: the old MultiSync page PUT MultiSyncRemotes as
# a JSON string (the whole list in quotes), and a list typed with its own quotes
# has them on every entry.
QUOTED_LISTS = {
    "whole_list_quoted": '"127.0.0.2,127.0.0.3,127.0.0.4"',
    "each_entry_quoted": '"127.0.0.2","127.0.0.3","127.0.0.4"',
}


@pytest.mark.parametrize("setting", ["MultiSyncRemotes", "MultiSyncExtraRemotes"])
@pytest.mark.parametrize("stored", QUOTED_LISTS.values(), ids=QUOTED_LISTS.keys())
def test_quoted_remote_list_reaches_every_remote(fppd, setting, stored):
    """A remote list stored with quotes in its value syncs every remote on
    it, including the entries the quotes are attached to.

    Regression: 95314fd4c and f34baf9ec. The MultiSync page PUT its list as
    a JSON string from 2021 until 95314fd4c, and once the settings loader
    stopped stripping every quote (e4ada58de), fppd read the first entry as
    "127.0.0.2 and the last as 127.0.0.4" and synced neither. 95314fd4c
    stripped the outer quotes from the whole list first, which turned a list
    with quoted entries into 127.0.0.2","127.0.0.3","127.0.0.4: none of
    those parsed. f34baf9ec strips a quote from each end of each entry.
    """
    frames = unique_frames(400, CHANNELS)
    with UdpCapture(PORT) as cap:
        install(fppd, frames, step_ms=STEP_MS)
        fppd.settings(MultiSyncEnabled="1", **{setting: stored})
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        time.sleep(3)
        packets = cap.snapshot()
    synced = {dst for t, _, dst, p in packets if parse_sync(t, p)}
    missing = [r for r in QUOTED_REMOTES if r not in synced]
    assert not missing, f"no sync packets reached {missing}; they went to {sorted(synced)}"


@pytest.mark.parametrize("stored", QUOTED_LISTS.values(), ids=QUOTED_LISTS.keys())
def test_discover_ping_reaches_every_quoted_extra_remote(fppd, stored):
    """The discover ping fppd sends at startup reaches every host on
    MultiSyncExtraRemotes, whose quotes are stripped by the same rule as the
    sync list's above.

    Regression: f34baf9ec. The discover ping split the list without
    stripping any quotes, so the quoted entries got no discover ping at all,
    while sync packets reached them. (fppd describes itself from a
    non-loopback address, so a dummy interface gives it one.)
    """
    def discovered():
        return {dst for _, _, dst, p in cap.snapshot()
                if len(p) > 8 and p[4] == 0x04 and p[8] == 1}

    with interface("10.77.0.1"), UdpCapture(PORT) as cap:
        fppd.settings(MultiSyncExtraRemotes=stored)
        fppd.start()
        try:
            fppd.wait_for(lambda: set(QUOTED_REMOTES) <= discovered(), timeout=5,
                          what="a discover ping to every extra remote")
        except TimeoutError:
            pass
        got = discovered()
    missing = [r for r in QUOTED_REMOTES if r not in got]
    assert not missing, f"no discover ping reached {missing}; pings went to {sorted(got)}"


def test_empty_list_from_the_old_page_falls_back_to_multicast(fppd):
    """A master with no send method chosen and no remotes multicasts its
    sync packets, and an empty list saved by the old MultiSync page (a bare
    pair of quotes, from PUTting "" as a JSON string) counts as no remotes.

    The quotes counted as a list before 95314fd4c, so that master sent its
    sync packets nowhere. f34baf9ec moved the check from the joined list to
    the parsed one and has to keep this. fppd multicasts on its non-loopback
    interfaces only, so the packets are captured leaving a dummy one.
    """
    frames = unique_frames(400, CHANNELS)
    with interface("10.77.0.1"), UdpCapture(PORT, "239.70.80.80", iface="fpptest0") as cap:
        install(fppd, frames, step_ms=STEP_MS)
        # Unicast to every known remote is on by default: off, nothing is chosen
        fppd.settings(MultiSyncEnabled="1", MultiSyncUnicast="0", MultiSyncRemotes='""')
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        time.sleep(3)
        syncs = [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s]
    assert syncs, "no sync packets were multicast"


def parse_fpp_command(payload):
    """An FPP Command control packet: (host, command, args), or None."""
    if len(payload) < 8 or payload[:4] != b"FPPD" or payload[4] != 6:
        return None
    n = payload[7]
    fields = payload[8:].split(b"\0")
    host, cmd, args = fields[0].decode(), fields[1].decode(), [f.decode() for f in fields[2:2 + n]]
    return host, cmd, args


def variable(fppd, name):
    return (fppd.get("/variables") or {}).get(name, {}).get("value")


def test_master_sends_multisync_commands(fppd):
    """A command flagged MultiSync goes to the remotes as an FPP Command
    packet with its %VAR: values filled in here (a remote can't resolve this
    host's variables): targeted at one host, it is sent to that host and
    not run here; with no host, it is broadcast and run here too."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE, DisableFakeNetworkBridges="1")
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Set Variable", "Src", "Value", "forty-two", "1", "0", "100", "")
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": REMOTE,
                               "args": ["Targeted", "Value", "%VAR:Src%", "1", "0", "100", ""]})
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": "",
                               "args": ["Everyone", "Value", "all", "1", "0", "100", ""]})
        time.sleep(1)
        sent = [c for c in (parse_fpp_command(p) for _, _, _, p in cap.snapshot()) if c]
    assert (REMOTE, "Set Variable", ["Targeted", "Value", "forty-two", "1", "0", "100", ""]) in sent, sent
    assert ("", "Set Variable", ["Everyone", "Value", "all", "1", "0", "100", ""]) in sent, sent
    assert variable(fppd, "Targeted") is None, "a command for another host ran here"
    assert variable(fppd, "Everyone") == "all", "a command for every host didn't run here"


def test_a_multisync_command_too_big_for_a_packet_is_neither_sent_nor_run(fppd):
    """A MultiSync command whose arguments don't fit one packet is refused
    as a whole: no packet goes out, and it doesn't run here either, so this
    host and its remotes can't disagree about what ran. Neither does one
    with more than 255 arguments, whose count doesn't fit its byte.

    Regression: 8b8332e51 (MS-8). The packet was built in a 2048-byte
    buffer, but receivers read 1500 bytes and drop a truncated datagram, so
    the command ran here and nowhere else; past 2048 its arguments were cut
    short; and 300 arguments went out with a count of 44.
    """
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE, DisableFakeNetworkBridges="1")
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": "",
                               "args": ["Big", "Value", "x" * 1600, "1", "0", "100", ""]})
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": "",
                               "args": ["Many", "Value", "y", "1", "0", "100", ""] + ["z"] * 293})
        # The control: one that fits still goes out and runs.
        fppd.post("/command", {"command": "Set Variable", "multisyncCommand": True,
                               "multisyncHosts": "",
                               "args": ["Small", "Value", "s", "1", "0", "100", ""]})
        time.sleep(1)
        packets = [p for _, _, _, p in cap.snapshot()]
    sent = [c for c in (parse_fpp_command(p) for p in packets) if c]
    assert ("", "Set Variable", ["Small", "Value", "s", "1", "0", "100", ""]) in sent, sent
    assert variable(fppd, "Small") == "s"
    oversized = [len(p) for p in packets if len(p) > 1500]
    assert not oversized, f"datagrams longer than a receiver reads: {oversized}"
    assert not [c for c in sent if c[2][:1] in (["Big"], ["Many"])], sent
    assert variable(fppd, "Big") is None, "a command too big to send ran here"
    assert variable(fppd, "Many") is None, "a command with too many arguments ran here"


@pytest.mark.parametrize("entry_type", ["both", "media"])
def test_master_announces_its_media(fppd, audio, entry_type):
    """A master playing media tells its remotes about the media as well:
    open and start naming the file, sync packets whose position advances
    with the clock, and stop when it ends.

    Feature: 4350f65d0 (GStreamer playback sends the media sync packets)."""
    import os
    from audio import write_tone_wav
    from show import playlist
    secs = 5
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), secs)
    entry = {"type": entry_type, "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}
    if entry_type == "both":
        write_fseq(f"{fppd.media}/sequences/Song.fseq", unique_frames(secs * 20, CHANNELS), step_ms=STEP_MS)
        entry["sequenceName"] = "Song.fseq"
    fppd.write("playlists/Song.json", playlist("Song", [entry]))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE, DisableFakeNetworkBridges="1")
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        time.sleep(secs + 3)
        syncs = [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s]
    media = [s for s in syncs if s.file_type == "media"]
    actions = [s.action for s in media]
    assert media and all(s.filename == "Song.wav" for s in media), [(s.action, s.filename) for s in media][:5]
    assert actions[:2] == ["open", "start"], actions[:6]
    assert actions[-1] == "stop", actions[-3:]
    beats = [s for s in media if s.action == "sync"]
    assert len(beats) >= 3, f"only {len(beats)} media sync packets"
    for a, b in zip(beats, beats[1:]):
        assert b.seconds >= a.seconds, f"media position went back: {a.seconds} -> {b.seconds}"
    span = beats[-1].seconds - beats[0].seconds
    took = beats[-1].time - beats[0].time
    assert abs(span - took) < 1.0, f"position moved {span:.2f}s in {took:.2f}s"


def test_remote_counts_what_it_receives(fppd):
    """GET /fppd/multiSyncStats reports, per sending address, how many of
    each sync packet a remote received -- refused ones as errors -- and
    ?reset=1 zeroes them.

    Regression: ea217f439 (run with --flavor tsan). The counters were bumped
    on the main loop outside the stats lock while the API thread read them:
    a data race TSan reports on the read here. So did the sync master's
    address, a string written by the sync-receive path and read for the
    stats with no common lock until 9d210bbe9."""
    write_fseq(f"{fppd.media}/sequences/Show.fseq", unique_frames(100, CHANNELS), step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sent = [("open", "fseq", "Show.fseq")] * 2 + [("start", "fseq", "Show.fseq")] + \
        [("sync", "fseq", "Show.fseq")] * 5 + [("stop", "fseq", "Show.fseq")] + \
        [("open", "media", "Song.wav"), ("sync", "media", "Song.wav"), ("stop", "media", "Song.wav")] + \
        [("open", "fseq", "../Show.fseq")]
    fppd.start()
    for i, (action, kind, name) in enumerate(sent):
        sock.sendto(sync_packet(action, kind, i, i * 0.05, name), ("127.0.0.1", PORT))
        time.sleep(0.05)
    sock.close()
    time.sleep(0.5)

    def mine(stats):
        return [s for s in stats.get("systems", []) if s.get("sourceIP") == "127.0.0.1"]

    got = mine(fppd.get("/fppd/multiSyncStats"))
    assert len(got) == 1, fppd.get("/fppd/multiSyncStats")
    s = got[0]
    want = {"pktSyncSeqOpen": 2, "pktSyncSeqStart": 1, "pktSyncSeqSync": 5, "pktSyncSeqStop": 1,
            "pktSyncMedOpen": 1, "pktSyncMedSync": 1, "pktSyncMedStop": 1, "pktError": 1}
    assert {k: s[k] for k in want} == want, s
    after = mine(fppd.get("/fppd/multiSyncStats?reset=1"))
    assert after and all(after[0][k] == 0 for k in want), after


COUNT_SCRIPT = '#!/bin/sh\necho ran >> "$(dirname "$0")/count.log"\n'


def test_broadcast_command_runs_once_with_two_interfaces(fppd):
    """With MultiSync broadcast on and two interfaces up, a command sent to
    every host runs exactly once here: the sender runs it directly, and the
    broadcast copy that comes back on each interface is dropped as its own.

    Regression: af492df86. faa6774ed remembered one entry per sent packet,
    but a broadcast goes out once per interface and each copy loops back.
    The first echo used up the entry and the others were dispatched, so on
    a box with two interfaces (eth0 and wlan0) every all-hosts command ran
    twice locally. Two dummy interfaces stand in for them here (in Docker
    the container's eth0 makes a third).

    It fails before faa6774ed (MS-2) too, which checked no echo at all:
    every looped-back copy ran the command again, 4 runs here."""
    import os
    import subprocess

    def ip(*args):
        return subprocess.run(["ip", *args], capture_output=True, text=True)

    added = []
    try:
        for name, addr in (("fpptest0", "10.77.0.1/24"), ("fpptest1", "10.78.0.1/24")):
            r = ip("link", "add", name, "type", "dummy")
            if r.returncode:
                pytest.skip(f"cannot add a dummy interface: {r.stderr.strip()}")
            added.append(name)
            ip("addr", "add", addr, "dev", name)
            ip("link", "set", name, "up")
        scripts = os.path.join(fppd.media, "scripts")
        os.makedirs(scripts, exist_ok=True)
        path = os.path.join(scripts, "count.sh")
        with open(path, "w") as f:
            f.write(COUNT_SCRIPT)
        os.chmod(path, 0o755)
        log = os.path.join(scripts, "count.log")

        def runs():
            try:
                with open(log) as f:
                    return len(f.read().split())
            except FileNotFoundError:
                return 0

        fppd.settings(MultiSyncEnabled="1", MultiSyncBroadcast="1")
        fppd.start()
        local = {s["address"] for s in fppd.get("/fppd/multiSyncSystems")["systems"] if s.get("local")}
        assert {"10.77.0.1", "10.78.0.1"} <= local, f"fppd doesn't list both interfaces: {local}"
        for i in range(1, 4):
            fppd.post("/command", {"command": "Run Script", "multisyncCommand": True,
                                   "multisyncHosts": "", "args": ["count.sh", "", ""]})
            fppd.wait_for(lambda: runs() >= i, timeout=10, what=f"command {i} to run")
            time.sleep(1.5)  # every echo has come back and been handled
            assert runs() == i, f"{i} all-hosts commands ran {runs()} times here"
    finally:
        for name in added:
            ip("link", "del", name)


def test_a_send_buffer_that_never_drains_does_not_stall_the_show(fppd):
    """A master whose multicast and broadcast sockets can't send -- the
    interface stopped transmitting and their buffers are full -- keeps its
    own show running: frames keep reaching the controller on time and the
    sync packets are dropped. blocksend.so makes those sends fail with
    EAGAIN when they ask not to wait, and block for 1 s when they don't.

    Regression: 19d4c7899 (#3072). The multicast and broadcast sync sends
    blocked, on the channel output thread and holding the MultiSync socket
    lock: every sync packet stopped the show for as long as the send waited.
    """
    import contextlib

    import shims
    frames = unique_frames(400, CHANNELS)
    with contextlib.ExitStack() as stack:
        # In Docker eth0 is there as well; under run-local.sh this is the
        # only interface fppd sends multicast and broadcast out of.
        stack.enter_context(interface("10.77.0.1"))
        rx = stack.enter_context(DdpReceiver(CHANNELS))
        install(fppd, frames, step_ms=STEP_MS)
        fppd.settings(MultiSyncEnabled="1", MultiSyncMulticast="1", MultiSyncBroadcast="1")
        fppd.start(preload=[shims.build("blocksend.c")], extra_env={"BLOCKSEND_MS": "1000"})
        fppd.wait_for(lambda: "Starting main processing loop" in fppd.log(), timeout=60,
                      what="fppd to finish starting")
        fppd.command("Start Playlist", "Show", "false", "false")
        rx.wait_frames(1, timeout=10)
        time.sleep(6)
        times = [t for t, d in rx.snapshot() if any(d)]
    gaps = [b - a for a, b in zip(times, times[1:])]
    assert len(times) >= 60, f"only {len(times)} frames in 6 s of a 20 fps show"
    assert max(gaps) < 0.25, f"the show stopped for {max(gaps):.2f} s"


@pytest.mark.parametrize("bad", ["fpp-test-gone.invalid", "127.0.0.999"], ids=["unknown_host", "bad_address"])
def test_a_remote_that_cannot_be_resolved_costs_the_others_no_sync(fppd, bad):
    """A remote list with one entry that leads nowhere, a host name that
    doesn't resolve or a mistyped address, between two good ones: both good
    remotes get every sync packet once, from the open to the stop, and
    nothing is tried at 255.255.255.255, which is what a failed address lookup
    reads as (the socket may not broadcast, so that shows as a failed send). (countgai.c fails the name's lookup at once, so nothing waits
    for a real resolver.)

    Coverage, not a red check: no fix is behind it."""
    import contextlib
    import os

    import shims
    good = ["127.0.0.2", "localhost"]  # the list is kept sorted: the bad one is between them
    assert sorted([*good, bad])[1] == bad
    install(fppd, unique_frames(60, CHANNELS), step_ms=STEP_MS)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=",".join([good[0], bad, good[1]]))
    with contextlib.ExitStack() as stack:
        caps = [stack.enter_context(UdpCapture(PORT))]
        if os.path.exists("/sys/class/net/eth0"):  # where a broadcast would leave, in Docker
            caps.append(stack.enter_context(UdpCapture(PORT, iface="eth0")))
        fppd.start(preload=[shims.build("countgai.c")],
                   extra_env={"COUNTGAI_NAME": "fpp-test-gone.invalid",
                              "COUNTGAI_FILE": os.path.join(fppd.media, "tmp", "countgai.log")})
        fppd.command("Start Playlist", "Show", "false", "false")

        def sent():
            got = {}
            for t, _, dst, p in (pkt for cap in caps for pkt in cap.snapshot()):
                s = parse_sync(t, p)
                if s:
                    got.setdefault(dst, []).append((s.action, s.frame))
            return got
        fppd.wait_for(lambda: ("stop", 0) in [(a, 0) for a, _ in sent().get(good[0], [])],
                      timeout=15, what="the sequence's stop to be announced")
        time.sleep(0.5)
        got = sent()
    assert bad in fppd.log(), "the bad entry was never tried, so this proves nothing"
    assert "Unable to send multisync packet" not in fppd.log(), "the bad entry was kept as a destination"
    assert set(got) == {"127.0.0.2", "127.0.0.1"}, f"sync packets went to {sorted(got)}"
    assert got["127.0.0.1"] == got["127.0.0.2"], f"the good remotes were sent different packets: {got}"
    actions = [a for a, _ in got["127.0.0.2"]]
    beats = [f for a, f in got["127.0.0.2"] if a == "sync"]
    assert actions[:2] == ["open", "start"] and actions[-1] == "stop", actions
    assert beats[0] <= 10 and beats[-1] >= 45 and all(0 < b - a <= 10 for a, b in zip(beats, beats[1:])), \
        f"sync frames of a 60-frame show: {beats}"


def test_a_subnet_with_a_bad_mask_lets_no_other_remote_in(fppd):
    """MultiSyncUnicastSubnets with masks that aren't one (too long, empty,
    negative, not a number) beside a good subnet: the bad entries are
    skipped, so the remote inside the good subnet gets the sync and the one
    outside it none. Read as /0, or as whatever a shift by a bad count
    gives, such an entry would let every remote in.

    Coverage, not a red check: no fix is behind it."""
    from multisync import ping_packet
    from test_multisync_systems import send, wait_listed
    bad = ["10.77.0.0/33", "10.77.0.0/", "10.77.0.0/-1", "10.77.0.0/x", "10.77.0.0/8x"]
    install(fppd, unique_frames(400, CHANNELS), step_ms=STEP_MS)
    fppd.settings(MultiSyncEnabled="1", MultiSyncUnicast="1",
                  MultiSyncUnicastSubnets=",".join([*bad, "10.77.0.0/25"]))
    inside, outside = "10.77.0.9", "10.77.0.200"
    with interface("10.77.0.1"):
        fppd.start()
        for address, name in ((inside, "mask-inside"), (outside, "mask-outside")):
            send(ping_packet(address, name, mode=0x08))
            wait_listed(fppd, address)
        with UdpCapture(PORT, iface="fpptest0") as cap:
            fppd.command("Start Playlist", "Show", "false", "false")
            time.sleep(3)
            synced = [dst for t, _, dst, p in cap.snapshot() if parse_sync(t, p)]
    refused = [b for b in bad if f"unicast subnet '{b}'" not in fppd.log()]
    assert not refused, f"not named in the log as invalid: {refused}"
    assert synced.count(inside) >= 5, f"sync packets went to {synced}"
    assert set(synced) == {inside}, f"sync packets went to {set(synced)}"


def offset_remote(fppd, offset_ms, seconds):
    """A remote with remoteOffset `offset_ms` that follows this script's
    master through the first `seconds` of a sequence: [(master's frame,
    remote's frame)] for each frame the remote put on the wire."""
    frames = unique_frames(600, CHANNELS)
    lookup = {f: i for i, f in enumerate(frames)}
    write_fseq(f"{fppd.media}/sequences/Show.fseq", frames, step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote", remoteOffset=str(offset_ms))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock, DdpReceiver(CHANNELS) as rx:
        def send(action, frame=0):
            sock.sendto(sync_packet(action, "fseq", frame, frame * STEP_MS / 1000, "Show.fseq"),
                        ("127.0.0.1", PORT))
        fppd.start()
        send("open")
        time.sleep(0.5)
        send("start")
        began = time.monotonic()
        for frame in range(0, int(seconds * 1000 / STEP_MS), 4):
            time.sleep(max(0.0, began + frame * STEP_MS / 1000 - time.monotonic()))
            send("sync", frame)
        received = rx.snapshot(since=began)
        send("stop")
    return [((t - began) * 1000 / STEP_MS, lookup[d[:CHANNELS]]) for t, d in received if d[:CHANNELS] in lookup]


@pytest.mark.parametrize("part", ["past_the_offset", pytest.param("inside_the_offset", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: until the master is past the offset the remote takes its frame number, offset left out"))])
def test_a_remote_set_back_two_seconds_stays_two_seconds_behind(fppd, part):
    """A remote with a remoteOffset of -2000 ms starts the sequence at its
    first frame and runs 40 frames (2 s) behind the master. While the master
    is in its first 2 s the time the remote works out is negative and counts
    as 0, so it should wait on the first frame.

    It doesn't wait: a time of 0 makes SyncSyncedSequence() use the packet's
    frame number instead, which has no offset in it. The remote plays its
    first 2 s along with the master, then drags for about 4 s until it is
    2 s behind.

    Coverage, not a red check: no fix is behind it."""
    shown = offset_remote(fppd, -2000, 9)
    assert shown and shown[0][1] == 0, f"the first frame shown was {shown[:1]}"
    if part == "past_the_offset":
        early = [(round(m, 1), i) for m, i in shown if i > m + 3]
        assert not early, f"ahead of the master, (master's, remote's): {early[:5]}"
        late = [(m, i) for m, i in shown if m >= 150]
        assert len(late) >= 20, f"only {len(late)} frames from the master's frame 150 on"
        off = [(round(m, 1), i) for m, i in late if abs(m - 40 - i) > 3]
        assert not off, f"not 40 frames behind the master, (master's, remote's): {off[:5]}"
    else:
        ahead = [(round(m, 1), i) for m, i in shown if m < 40 and i > 4]
        assert not ahead, f"playing before the offset is over, (master's, remote's): {ahead[:3]} .. {ahead[-1:]}"


def test_a_song_on_a_remote_set_back_starts_at_its_beginning_and_ends_up_behind(fppd, audio):
    """A remote with a remoteOffset of -3000 ms and a song: the start and the
    sync packets of the master's first 3 s work out to a negative time, which
    counts as 0, so the song starts from its beginning, and once the master
    is well past the offset it plays 3 s behind.

    Not checked: that the song waits for those 3 s (it starts at once and
    goes back to its beginning later, the media side of the bug in the test
    above).

    Coverage, not a red check: no fix is behind it."""
    import os
    from audio import write_tone_wav
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 30)
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote", remoteOffset="-3000")
    rows = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        def send(action, seconds=0.0):
            sock.sendto(sync_packet(action, "media", int(seconds * 20), seconds, "Song.wav"), ("127.0.0.1", PORT))
        fppd.start()
        send("open")
        time.sleep(0.5)
        send("start")
        began = time.monotonic()
        for k in range(70):
            time.sleep(max(0.0, began + k * 0.2 - time.monotonic()))
            send("sync", k * 0.2)
            s = status(fppd)
            if s.get("current_song") == "Song.wav":
                rows.append((time.monotonic() - began, int(s["seconds_played"])))
        send("stop")
    assert rows and rows[0][0] < 2 and rows[0][1] == 0, f"the song didn't start at its beginning: {rows[:3]}"
    early = [(round(t, 1), p) for t, p in rows if t < 2.5 and p > t + 1]
    assert not early, f"the song ran ahead of the master, (master's, song's) seconds: {early[:5]}"
    late = [(t, p) for t, p in rows if t >= 9]
    assert len(late) >= 15, f"the song stopped: {rows[-3:]}"
    behind = sum(t - (p + 0.5) for t, p in late) / len(late)  # seconds_played is whole seconds
    assert abs(behind - 3) < 0.6, f"the song is {behind:.1f} s behind the master, not 3: {late}"
