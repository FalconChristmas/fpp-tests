"""How a MultiSync stop reaches the remotes: a player sends it again for a few
seconds, in case a remote missed it, but never once the next play has begun;
and what a remote does with stops that come together or late.

A stop is one UDP packet. An open or a start that is lost is made good by the
sync packets behind it, a stop by nothing: the remote plays on to the end of
its file."""

import json
import os
import socket
import subprocess
import time
import urllib.error

import pytest

import fake_devices
import shims
from audio import write_tone_wav
from capture import UdpCapture
from ddp import DdpReceiver
from fppd import Fppd
from fseq import solid_frames, unique_frames, write_fseq
from multisync import PORT, parse_sync, ping_packet, sync_packet
from show import CHANNELS, ddp_output, playlist, sequence_entry, status
from test_multisync_systems import send, wait_listed

STEP_MS = 50
REMOTE = "127.0.0.2"
BLANK = 0x03


# --- the player ---------------------------------------------------------------

def make_player(fppd, remote=REMOTE):
    """Playlists of a 30 s sequence (Seq), a 30 s song with lights (Both) and
    a sequence of 2 s, played over and over with 1.2 s between (Loop)."""
    for name, seconds in (("A.fseq", 30), ("Short.fseq", 2)):
        write_fseq(f"{fppd.media}/sequences/{name}", solid_frames(seconds * 1000 // STEP_MS, CHANNELS, 50),
                   step_ms=STEP_MS)
    fppd.write("playlists/Seq.json", playlist("Seq", [sequence_entry("A.fseq")]))
    fppd.write("playlists/Both.json", playlist("Both", [
        {"type": "both", "enabled": 1, "playOnce": 0, "sequenceName": "A.fseq", "mediaName": "A.wav"}]))
    loop = playlist("Loop", [sequence_entry("Short.fseq")] * 3)
    loop["globalPauseBetweenSequencesMS"] = 1200
    fppd.write("playlists/Loop.json", loop)
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=remote, DisableFakeNetworkBridges="1")


def sent(cap, since=0.0):
    """(time, "fseq stop A.fseq" or "blank") for what the remote was sent, the
    sync packets left out."""
    out = []
    for t, _, _, p in cap.snapshot():
        s = parse_sync(t, p)
        if t < since or (s and s.action == "sync"):
            continue
        if s:
            out.append((t, f"{s.file_type} {s.action} {s.filename}"))
        elif p[:4] == b"FPPD" and p[4] == BLANK:
            out.append((t, "blank"))
    return out


def play(fppd, name, seconds=1.5):
    fppd.command("Start Playlist", name, "false", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the playlist")
    time.sleep(seconds)


def test_a_stop_is_sent_again_for_a_few_seconds(fppd, audio):
    """After Stop Now the player sends the stop of the sequence and that of
    the song again, close together at first, the last one 8 s later, and then
    no more. The blank is not repeated: it would darken a song started since.

    Regression: fe2bb34cab. Each stop was sent once."""
    make_player(fppd)
    write_tone_wav(os.path.join(fppd.media, "music", "A.wav"), 30)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        play(fppd, "Both", 3)
        t0 = time.monotonic()
        fppd.command("Stop Now")
        time.sleep(11)
        packets = sent(cap, t0)
    for stop in ("fseq stop A.fseq", "media stop A.wav"):
        at = [t for t, e in packets if e == stop]
        assert at, f"no {stop} at all"
        again = [round(t - at[0], 2) for t in at if t - at[0] > 0.05]
        assert len(again) == 6, f"{stop} was sent again after {again} s"
        for got, want in zip(again, (0.1, 0.5, 1, 2, 4, 8)):
            assert want - 0.02 <= got <= want + 0.4, f"{stop} was sent again after {again} s"
    late = [round(t - t0, 2) for t, e in packets if e == "blank" and t - t0 > 1]
    assert not late, f"the blank was repeated after {late} s"


@pytest.mark.parametrize("gap", [0.05, 0.7, 2.5])
def test_no_stop_follows_the_same_sequence_started_again(fppd, gap):
    """The same playlist started by hand `gap` s after Stop Now, with the
    stop still being repeated: the new open ends that, and no stop reaches the
    remote until the next Stop Now.

    A control for fe2bb34cab, not a red check: before it nothing was repeated."""
    make_player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        play(fppd, "Seq")
        fppd.command("Stop Now")
        time.sleep(gap)
        play(fppd, "Seq", 9)
        names = [e for _, e in sent(cap)]
        fppd.command("Stop Now")
    opened = len(names) - 1 - names[::-1].index("fseq open A.fseq")
    assert names.count("fseq start A.fseq") == 2, f"precondition: played twice: {names}"
    assert "fseq stop A.fseq" not in names[opened:], f"a stop followed the new open: {names}"


def test_no_stop_follows_the_next_play_in_a_playlist(fppd):
    """A playlist that plays one sequence again and again, with a pause
    between: the stop is repeated in the pause, never into the next play.

    A control for fe2bb34cab, not a red check."""
    make_player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        play(fppd, "Loop", 0)
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=20, what="the end of the playlist")
        packets = [(t, e.split()[1]) for t, e in sent(cap) if e.startswith("fseq")]
    starts = [t for t, e in packets if e == "start"]
    assert len(starts) == 3, f"precondition: three plays: {packets}"
    for start in starts:
        stop = min(t for t, e in packets if e == "stop" and t > start)
        assert stop - start > 1.5, f"a stop {stop - start:.2f} s into a play of 2 s: {packets}"


def test_a_stop_still_being_repeated_goes_out_once_more_at_the_end(fppd):
    """fppd is told to end half a second after Stop Now, so nothing is left
    to repeat the stop: it sends it a last time on its way out.

    Regression: fe2bb34cab. The stop was sent once."""
    make_player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        play(fppd, "Seq")
        fppd.command("Stop Now")
        time.sleep(0.7)
        t0 = time.monotonic()
        fppd.exit_expected = True
        assert fppd.stop() == 0
        stops = [e for _, e in sent(cap, t0) if e == "fseq stop A.fseq"]
    assert stops, "no stop was sent as fppd ended"


def list_xschedule(fppd, mode):
    """The ping xSchedule 2026.09 sends each minute: mode 0x08 while it
    follows an FPP player, 0x06 while it leads itself."""
    send(ping_packet("10.20.40.1", "show-pc", version=3, type_id=0xC1, major=2026, minor=9, mode=mode,
                     ver="2026.09", model="xSchedule"))
    assert wait_listed(fppd, "10.20.40.1")["type"] == "xSchedule"


@pytest.mark.parametrize("mode,copies", [(0x08, 1), (0x06, 7)], ids=["follows", "leads"])
def test_a_stop_is_sent_once_beside_an_xschedule_remote(fppd, mode, copies):
    """With an xSchedule that follows this player in the list of systems, the
    stop goes out once: xSchedule takes a stop for a sequence it doesn't play as
    a call to start it, so each copy would light up the stopped show again. An
    xSchedule that leads its own remotes changes nothing.

    Regression: fe2bb34cab for "leads", where the stop was sent once. "follows"
    is a control: before the stops were repeated it was sent once too."""
    make_player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        list_xschedule(fppd, mode)
        play(fppd, "Seq")
        fppd.command("Stop Now")
        time.sleep(9)
        stops = [round(t, 2) for t, e in sent(cap) if e == "fseq stop A.fseq"]
    assert len(stops) == copies, f"stops sent at {stops}"


def test_no_last_stop_beside_an_xschedule_remote(fppd):
    """fppd is told to end right after Stop Now, with an xSchedule that follows
    it in the list: the stop isn't sent a last time either.

    A control for fe2bb34cab, not a red check."""
    make_player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        list_xschedule(fppd, 0x08)
        play(fppd, "Seq")
        fppd.command("Stop Now")
        fppd.exit_expected = True
        assert fppd.stop() == 0
        stops = [e for _, e in sent(cap) if e == "fseq stop A.fseq"]
    assert len(stops) == 1, f"{len(stops)} stops were sent"


# --- a player and a remote ----------------------------------------------------

BOX = "10.88.0.2"


class RemoteFppd(Fppd):
    """A second fppd, in remote mode, in a network namespace behind a veth,
    with a port 32320, a /run and an API of its own. Start it before the
    player: both find their media directory through the same file."""

    def request(self, method, path, body=None, timeout=10):
        r = subprocess.run(["ip", "netns", "exec", fake_devices.NETNS, "curl", "-s", "-m", str(timeout),
                            "http://127.0.0.1:32322" + path], capture_output=True, text=True)
        if r.returncode:
            self.check_alive()
            raise urllib.error.URLError(f"curl {r.returncode}")
        return json.loads(r.stdout)


def lose_sync(on):
    """Drop every MultiSync packet as it reaches the remote, or no longer."""
    rules = "table inet lost { chain input { type filter hook input priority 0; udp dport %d drop; }; }" % PORT
    subprocess.run(["ip", "netns", "exec", fake_devices.NETNS, "nft", rules if on else "delete table inet lost"],
                   check=True)


@pytest.mark.parametrize("away", ["before the stop", "during the stop"])
def test_a_remote_stops_although_the_network_was_away(fppd, away):
    """What the player sends is lost for two seconds, as when Wi-Fi
    reconnects. When that is as the player stops, the remote still stops once
    the network is back.

    Regression: fe2bb34cab. The one stop was lost, and the remote played on to
    the end of its file. With the network back in time ("before the stop") it
    always stopped."""
    with fake_devices.device_network([BOX]):
        remote = RemoteFppd(fppd.tree)
        try:
            write_fseq(f"{remote.media}/sequences/A.fseq", unique_frames(600, CHANNELS), step_ms=STEP_MS)
            remote.settings(fppMode="remote", DisableFakeNetworkBridges="1", HostName="box")
            remote.start(argv=["ip", "netns", "exec", fake_devices.NETNS, "sh", "-c",
                               "mount -t tmpfs tmpfs /run && mount -t tmpfs tmpfs /dev/shm && exec ../src/fppd -f"])
            make_player(fppd, BOX)
            fppd.start()
            play(fppd, "Seq", 0)
            fppd.wait_for(lambda: status(remote).get("sequence_filename") == "A.fseq", what="the remote to play")
            lose_sync(True)
            if away == "during the stop":
                fppd.command("Stop Now")
            time.sleep(2)
            lose_sync(False)
            if away == "before the stop":
                time.sleep(1)
                fppd.command("Stop Now")
            fppd.wait_for(lambda: status(remote).get("status_name") == "idle", timeout=9,
                          what="the remote to stop with the player")
            fppd.exit_expected = True
            assert fppd.stop() == 0  # before the network it sends to is gone
            assert remote.stop() == 0 and not remote.sanitizer_reports()
        finally:
            remote.cleanup()


# --- the remote ---------------------------------------------------------------

class Master:
    """Sends the packets of a player."""

    def __init__(self, kind):
        self.kind = kind
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)

    def send(self, action, name, seconds=0.0):
        self.sock.sendto(sync_packet(action, self.kind, int(seconds * 1000 / STEP_MS), seconds, name),
                         ("127.0.0.1", PORT))

    def play(self, name, seconds):
        self.send("open", name)
        time.sleep(0.3)
        self.send("start", name)
        self.sync(name, time.monotonic(), seconds)

    def sync(self, name, began, seconds):
        until = time.monotonic() + seconds
        while time.monotonic() < until:
            time.sleep(0.25)
            self.send("sync", name, time.monotonic() - began)


def make_remote(fppd, **start):
    frames = unique_frames(600, CHANNELS)
    for name in ("A.fseq", "B.fseq"):
        write_fseq(f"{fppd.media}/sequences/{name}", frames, step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    fppd.start(**start)


@pytest.mark.parametrize("kind", ["fseq", "media"])
def test_a_stop_is_not_dropped_for_one_of_another_file(fppd, audio, kind):
    """A remote whose main loop was busy for a moment reads the stop of what
    it plays and, right behind it, a stop for another file: it stops.

    Regression: fe2bb34cab. Of the packets read in one go only the newest of each
    kind was acted on, whatever file it named, so the remote played on."""
    a, b = ("A.fseq", "B.fseq") if kind == "fseq" else ("A.wav", "B.wav")
    if kind == "media":
        for name in (a, b):
            write_tone_wav(os.path.join(fppd.media, "music", name), 30)
    hold = os.path.join(fppd.media, "tmp", "stall")
    make_remote(fppd, preload=[shims.build("life_mainstall.c")], extra_env={"LIFE_STALL_FILE": hold})
    playing = lambda: status(fppd).get("sequence_filename" if kind == "fseq" else "media_filename")
    m = Master(kind)
    m.play(a, 2)
    assert playing() == a, "precondition: the remote plays"
    open(hold, "w").close()
    fppd.wait_for(lambda: os.path.exists(hold + ".held"), interval=0.01, what="the main loop to be held")
    m.send("stop", a)
    m.send("stop", b)
    os.unlink(hold)
    fppd.wait_for(lambda: not playing(), timeout=3, what=f"{a} to stop")


def test_a_late_stop_does_not_end_the_next_play_for_good(fppd):
    """A sequence is stopped and started again, and a copy of the stop that
    took a slower path arrives after that: the remote stops, and joins the
    player again from its sync packets a few seconds later.

    Regression: fe2bb34cab. The remote ignored the sync packets of a sequence it
    was told to stop until the player opened it again, and stayed dark for the
    rest of it."""
    make_remote(fppd)
    m = Master("fseq")
    with DdpReceiver(CHANNELS) as rx:
        m.play("A.fseq", 1)
        m.send("stop", "A.fseq")
        m.send("open", "A.fseq")
        time.sleep(0.05)
        m.send("start", "A.fseq")
        began = time.monotonic()
        time.sleep(0.3)
        m.send("stop", "A.fseq")
        m.sync("A.fseq", began, 5)
        state = status(fppd).get("status_name")
        lit = [any(d) for _, d in rx.snapshot(since=time.monotonic() - 0.5)]
        m.send("stop", "A.fseq")
    assert state == "playing" and any(lit), f"5 s into the song the remote is {state}, lit frames {lit.count(True)}"
