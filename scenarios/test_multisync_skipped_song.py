"""A song with a sequence that is left before the sequence starts. The remotes
have been told to open it by then, which puts its first frame on their lights,
so they have to be told to let go of it, and to go dark.

The player here plays to the sound card of test_media_no_sound.py, which never
starts: it waits 4 s for the song's sound before it starts the sequence, and
Next is pressed in that time."""

import os
import time

import pytest

import shims
from audio import write_tone_wav
from capture import UdpCapture
from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from multisync import PORT, control_packet, parse_sync
from show import CHANNELS, ddp_output, playlist, status
from test_audio_backends import add_sink
from test_media_no_sound import SINK, closed_card
from test_multisync_remote_sequences import STEP_MS, Master

REMOTE = "127.0.0.2"
BLANK = control_packet(0x03, b"")


def sent(cap):
    """The remote's packets about sequences, but for syncs, and the blanks."""
    out = []
    for t, _, _, p in cap.snapshot():
        s = parse_sync(t, p)
        if s and s.file_type == "fseq" and s.action != "sync":
            out.append(f"{s.action} {s.filename}")
        elif p[:5] == BLANK[:5]:
            out.append("blank")
    return out


def player(fppd, **settings):
    """A song with its sequence, then a pause, on a player with one remote."""
    write_fseq(os.path.join(fppd.media, "sequences", "Song.fseq"), unique_frames(400, CHANNELS), step_ms=STEP_MS)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 20)
    fppd.write("playlists/Song.json", playlist("Song", [
        {"type": "both", "enabled": 1, "playOnce": 0, "sequenceName": "Song.fseq", "mediaName": "Song.wav"},
        {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE, DisableFakeNetworkBridges="1", **settings)


def play(fppd, cap, until):
    """Start the playlist; what the remote was sent from there on, once `until`
    is part of it."""
    before = len(sent(cap))
    fppd.command("Start Playlist", "Song", "false", "false")
    fppd.wait_for(lambda: until in sent(cap)[before:], timeout=15, what=f"the remote to be sent {until}")
    return before


def on_the_pause(fppd):
    return (status(fppd).get("current_playlist") or {}).get("type") == "pause"


def let_go(got):
    """Whether the remote was sent a stop, then a blank, after the last open."""
    got = got[len(got) - got[::-1].index("open Song.fseq"):] if "open Song.fseq" in got else []
    return "stop Song.fseq" in got and "blank" in got[got.index("stop Song.fseq"):]


@pytest.mark.parametrize("why", ["Next", "Next, media offset", "no sequence on the player"])
def test_a_song_left_before_its_sequence_starts_is_stopped_on_the_remotes(fppd, audio, why):
    """The song is left while its sequence waits: Next is pressed (also with a
    positive media offset, where the player too opens the sequence ahead of its
    start), or the entry ends by itself as the player has no copy of the
    sequence. The remotes are sent a stop for the sequence they were told to
    open, and a blank, without which older ones stay lit.

    Regression: dcc16dfc1d. The player had no sequence open to close, so no
    stop went out, and no blank as the playlist played on: the remotes held
    the song's first frame. With a media offset the stop went out, but no
    blank."""
    add_sink(audio, SINK, ["FL", "FR"])
    player(fppd, PipeWireSinkName=SINK, **({"globalMediaOffset": "8000"} if "offset" in why else {}))
    if why.startswith("no sequence"):
        os.remove(os.path.join(fppd.media, "sequences", "Song.fseq"))
    env = {"FAKESYS": closed_card(os.path.join(fppd.media, "tmp", "deadcard"))}
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start(preload=[shims.build("fakesys.c")], extra_env=env)
        since = play(fppd, cap, "open Song.fseq")
        if why.startswith("Next"):
            time.sleep(0.5)
            fppd.command("Next Playlist Item")
        fppd.wait_for(lambda: on_the_pause(fppd), timeout=15, what="the pause")
        time.sleep(0.5)
        got = sent(cap)[since:]
        fppd.command("Stop Now")
    print(why, got)
    assert "start Song.fseq" not in got, "the sequence started before the song was left"
    assert let_go(got), f"the remote was sent {got}"


@pytest.mark.parametrize("entry", ["sequence", "song, media offset"])
def test_a_sequence_the_player_cannot_read_is_stopped_on_the_remotes(fppd, audio, entry):
    """The player's copy of the sequence is damaged: it tells the remotes to
    open theirs before it finds that out, and then goes on to the pause. The
    remotes are sent a stop for it, and a blank.

    Regression: dcc16dfc1d. Only the open was sent, and the remotes held the
    sequence's first frame."""
    player(fppd, **({"globalMediaOffset": "1000"} if "offset" in entry else {}))
    path = os.path.join(fppd.media, "sequences", "Song.fseq")
    with open(path, "r+b") as f:
        f.seek(7)
        f.write(b"\x09")  # the major version
    if entry == "sequence":
        fppd.write("playlists/Song.json", playlist("Song", [
            {"type": "sequence", "enabled": 1, "playOnce": 0, "sequenceName": "Song.fseq"},
            {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        since = play(fppd, cap, "open Song.fseq")
        fppd.wait_for(lambda: on_the_pause(fppd), timeout=15, what="the pause")
        time.sleep(0.5)
        got = sent(cap)[since:]
        fppd.command("Stop Now")
    print(entry, got)
    assert "start Song.fseq" not in got, "precondition: the player can't read the sequence"
    assert let_go(got), f"the remote was sent {got}"


def test_a_song_that_plays_on_without_its_sequence_is_stopped_on_the_remotes(fppd, audio):
    """With a negative media offset a song plays to its end though the player
    has no copy of its sequence. The remotes were told to open theirs ahead of
    the sound; they are sent the stop and the blank when the player finds it
    has none, not at the end of the song.

    Regression: dcc16dfc1d. Nothing was sent after the open."""
    player(fppd, globalMediaOffset="-1000")
    os.remove(os.path.join(fppd.media, "sequences", "Song.fseq"))
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        since = play(fppd, cap, "open Song.fseq")
        try:
            fppd.wait_for(lambda: let_go(sent(cap)[since:]), timeout=8, what="the stop and the blank")
        finally:
            print(sent(cap)[since:])
        still = status(fppd)
        fppd.command("Stop Now")
    assert (still.get("current_playlist") or {}).get("type") == "both" and still.get("current_song") == "Song.wav", \
        "precondition: the song plays on"


def test_a_song_left_while_it_plays_is_only_stopped(fppd, audio):
    """Next once the sequence plays sends the stop and no blank: a remote goes
    dark by itself then, and a blank would show as a flicker where another
    sequence follows."""
    player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        since = play(fppd, cap, "start Song.fseq")
        time.sleep(1)
        fppd.command("Next Playlist Item")
        fppd.wait_for(lambda: on_the_pause(fppd), timeout=15, what="the pause")
        time.sleep(0.5)
        got = sent(cap)[since:]
        fppd.command("Stop Now")
    assert got[-1] == "stop Song.fseq" and "blank" not in got, f"the remote was sent {got}"


@pytest.mark.parametrize("started", [True, False], ids=["started", "only opened"])
def test_a_remote_goes_dark_when_a_sequence_is_stopped_before_it_started(fppd, started):
    """A remote plays A; the master stops it, opens B and stops that too,
    before or after starting it, and sends no blank. The remote's lights go
    off.

    Regression: 685868aeab. B's first frame, on the lights since the open,
    stayed there with no end: the close left the sequence marked as starting,
    which kept the output thread from blanking, and that thread was about to
    go idle anyway."""
    for i, n in enumerate("AB"):
        write_fseq(f"{fppd.media}/sequences/{n}.fseq", unique_frames(400, CHANNELS, first=i * 10000), step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    a, b = Master("A.fseq"), Master("B.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.play(2)
        a.send("stop")
        if started:
            b.play(1)
        else:
            b.send("open")
            time.sleep(0.7)
        lit = any(rx.last())
        b.send("stop")
        time.sleep(3)
        last = rx.last()
        assert status(fppd)["status_name"] == "idle"
    a.close()
    b.close()
    assert lit, "B's frame never reached the lights"
    assert not any(last), "3 s after the stop B's frame is still on the lights"


def test_a_sequence_stopped_before_it_started_is_joined_again(fppd):
    """The master opens A and stops it before its start, then plays it, and
    this remote misses the open and the start: it joins A with the first sync
    packet that reaches it.

    Regression: 685868aeab. The stop was noted as one at frame 0, so that sync
    packets still under way from then on should not open A again. That was
    every sync packet: the remote stayed dark for the whole sequence."""
    write_fseq(f"{fppd.media}/sequences/A.fseq", unique_frames(400, CHANNELS), step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    a = Master("A.fseq")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        a.send("open")
        time.sleep(0.5)
        a.send("stop")
        since = time.monotonic()
        a.began = since - 2  # A plays again, and is at frame 40 by now
        a.keep_playing(2)
        played = len({d for _, d in rx.snapshot(since) if any(d)})
        a.send("stop")
    a.close()
    assert played > 15, f"the remote played {played} frames of A in 2 s"
