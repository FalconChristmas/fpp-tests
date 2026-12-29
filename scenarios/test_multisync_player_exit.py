"""What a MultiSync player tells its remotes when its fppd ends or restarts
while a show plays: that the show is over, or nothing when the restarted fppd
goes on with it. The player's packets to a remote address are seen off the
loopback interface (capture.py)."""

import itertools
import os
import signal
import time

import pytest

from audio import write_tone_wav
from capture import UdpCapture
from fseq import unique_frames, write_fseq
from multisync import PORT, parse_sync
from show import CHANNELS, playlist, sequence_entry, status
from test_command_socket import fpp, send
from test_schedule_threads import slow_command_plugin
from test_scheduler import schedule_entry, window

REMOTE = "127.0.0.2"
BLANK = 0x03
STOP_SONG = ("fseq stop Song.fseq", "media stop Song.wav")


def player(fppd):
    """Playlists of a one minute song with lights (Song) and of its lights
    alone (Lights)."""
    write_fseq(os.path.join(fppd.media, "sequences", "Song.fseq"), unique_frames(1200, CHANNELS), step_ms=50)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 60)
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": "both", "enabled": 1, "playOnce": 0, "sequenceName": "Song.fseq", "mediaName": "Song.wav"}]))
    fppd.write("playlists/Lights.json", playlist("Lights", [sequence_entry("Song.fseq")]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE, DisableFakeNetworkBridges="1")


def told(cap, since=0.0):
    """What the remote was told since then, as (time, "fseq stop Song.fseq"),
    without the syncs, the prepares and the packets that play nothing."""
    out = []
    for t, _, _, p in cap.snapshot():
        if t < since:
            continue
        s = parse_sync(t, p)
        if s and s.action not in ("sync", "prepare"):
            out.append((t, f"{s.file_type} {s.action} {s.filename}"))
        elif p[:4] == b"FPPD" and p[4] == BLANK:
            out.append((t, "blank"))
    return out


def wait_told(fppd, cap, what, since=0.0):
    fppd.wait_for(lambda: what in [e for _, e in told(cap, since)], timeout=20, interval=0.02, what=what)


def restarted(fppd, act):
    """Do what restarts fppd, and wait for the new one to answer. Returns
    when it was done."""
    # Variables live in fppd's memory: gone once the new one answers.
    fppd.command("Set Variable", "old", "Value", "1")
    at = time.monotonic()
    act()

    def back():
        try:
            return "old" not in (fppd.get("/variables") or {})
        except Exception:  # noqa: BLE001 -- not answering while it restarts
            return False
    fppd.wait_for(back, timeout=40, interval=0.2, what="fppd to come back")
    return at


def ended(fppd, act):
    """Do what ends fppd, and wait for it to go. Returns when it was done."""
    fppd.exit_expected = True
    at = time.monotonic()
    act()
    assert fppd.proc.wait(timeout=30) == 0
    return at


def stop_or_blank(event):
    return " stop " in event or event == "blank"


def check_told_to_stop(cap, at, *stops, copies=3, then_plays=False):
    """Since `at` the remote was sent each of these stops, in good time and
    `copies` times or more as nothing later makes a lost one good, a blank
    after the sequence's, and nothing that plays anything. Unless the new fppd
    may (`then_plays`): then all of it before that."""
    events = [(round(t - at, 2), e) for t, e in told(cap, at)]
    if then_plays:
        events = list(itertools.takewhile(lambda e: stop_or_blank(e[1]), events))
    names = [e for _, e in events]
    assert set(names) == {*stops, "blank"}, f"the remote was told {events}"
    for s in stops:
        assert names.count(s) >= copies, f"{s} was sent {names.count(s)} times: {events}"
    assert "blank" in names[names.index(stops[0]):], events
    assert events[0][0] <= 1.5, f"the first stop went out late: {events}"


# How the show ends, and whether a new fppd follows.
ENDS = {
    "restart command": (restarted, lambda f: f.command("Restart FPPD")),
    "fpp -r": (restarted, lambda f: fpp(f, "-r")),
    "to remote mode": (restarted, lambda f: (f.settings(fppMode="remote"), f.command("Restart FPPD"))),
    "multisync off": (restarted, lambda f: (f.settings(MultiSyncEnabled="0"), f.command("Restart FPPD"))),
    "sigterm": (ended, lambda f: f.proc.send_signal(signal.SIGTERM)),
    "http shutdown": (ended, lambda f: f.post("/fppd/shutdown")),
}


@pytest.mark.parametrize("how", list(ENDS))
def test_a_show_started_by_hand_ends_on_the_remotes_with_the_player(fppd, audio, how):
    """A song with lights and sound, started by hand, plays when fppd is
    restarted or ended: the remote is told to stop both and to blank.

    Regression: b5cd0e10be. Only `fpp -q` stopped the playlist; everything else
    ended the main loop and sent nothing. The player came back idle and its
    remotes played on to the end of their files."""
    player(fppd)
    end, act = ENDS[how]
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        wait_told(fppd, cap, "fseq start Song.fseq")
        time.sleep(1)
        at = end(fppd, lambda: act(fppd))
    check_told_to_stop(cap, at, *STOP_SONG)


def test_a_song_that_waits_for_its_sound_ends_too(fppd, audio):
    """The song has just begun: the player holds its sequence until the sound
    is audible, but the remote was told to open it, and shows its first frame.
    SIGTERM then is told to the remote like one later in the song.

    Regression: b5cd0e10be."""
    player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        wait_told(fppd, cap, "fseq open Song.fseq")
        at = ended(fppd, lambda: fppd.proc.send_signal(signal.SIGTERM))
    check_told_to_stop(cap, at, *STOP_SONG)


@pytest.mark.parametrize("how", ["quit", "restart", "stop, then quit"])
def test_a_sequence_outside_a_playlist_ends_on_the_remotes_with_the_player(fppd, how):
    """A sequence the UI started on its own plays when fppd is told to quit
    (`fpp -q`: systemctl stop, a reboot) or to restart. Stopped first, its
    stop went out before.

    Regression: b5cd0e10be. `fpp -q` stops a playlist, and the player is idle
    while a sequence plays without one: the remote was sent nothing."""
    player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        send("StartSequence,Song.fseq,0", reply=False)
        wait_told(fppd, cap, "fseq start Song.fseq")
        time.sleep(1)
        if how == "restart":
            at = restarted(fppd, lambda: fpp(fppd, "-r"))
        elif how == "quit":
            at = ended(fppd, lambda: fpp(fppd, "-q"))
        else:
            at = ended(fppd, lambda: (send("StopSequence", reply=False), fpp(fppd, "-q")))
    check_told_to_stop(cap, at, "fseq stop Song.fseq", copies=3 if how != "stop, then quit" else 1)


def scheduled_show(fppd):
    """The schedule has Song for now; returns its window."""
    begin, end = window(-60, 600)
    fppd.write("config/schedule.json", [schedule_entry("Song", begin, end)])
    return begin, end


# What is changed just before the restart of a scheduled Song: the remote is
# told to stop, and whether the new fppd may play something then.
THEN = {
    "to remote mode": (lambda f: f.settings(fppMode="remote"), False),
    "multisync off": (lambda f: f.settings(MultiSyncEnabled="0"), False),
    "off the schedule": (lambda f: f.write("config/schedule.json", []), False),
    "scheduler off": (lambda f: f.settings(DisableScheduler="1"), False),
    "another in its place": (
        lambda f: f.write("config/schedule.json", [schedule_entry("Lights", *window(-60, 600))]), True),
    "playlist edited": (
        lambda f: f.write("playlists/Song.json", playlist("Song", [sequence_entry("Song.fseq")])), True),
}


@pytest.mark.parametrize("then", list(THEN))
def test_a_scheduled_show_the_restarted_player_does_not_go_on_with(fppd, audio, then):
    """A song the schedule started plays when fppd is restarted, and the new
    fppd won't go on with it: it comes back as a remote, with MultiSync or the
    scheduler off, with the show gone from the schedule or replaced by one of
    lights alone, or with its playlist changed to that. The remote is told to
    stop before anything else; else it plays the song to its end, under the
    lights of the next show.

    Regression: b5cd0e10be. The remote was told nothing until the new fppd
    played something, and an open for lights does not end a song."""
    player(fppd)
    scheduled_show(fppd)
    change, then_plays = THEN[then]
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        wait_told(fppd, cap, "fseq start Song.fseq")
        time.sleep(1)
        at = restarted(fppd, lambda: (change(fppd), fppd.command("Restart FPPD")))
        time.sleep(2)  # nothing more from the new one
    check_told_to_stop(cap, at, *STOP_SONG, then_plays=then_plays)


def test_a_scheduled_show_about_to_end_and_a_restart(fppd, audio):
    """A scheduled song has less than ten seconds left on the schedule when
    fppd is restarted. The new fppd may be up too late to go on with it, so the
    remote is told to stop.

    Regression: b5cd0e10be. The remote was told nothing."""
    player(fppd)
    begin, end = window(-60, 20)
    fppd.write("config/schedule.json", [schedule_entry("Song", begin, end)])
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        wait_told(fppd, cap, "fseq start Song.fseq")
        # On the wall clock, as the schedule is; six, so that a clock which is
        # set back a little meanwhile still leaves less than ten.
        fppd.wait_for(lambda: time.time() > end.timestamp() - 6, timeout=60, what="six seconds to be left")
        at = restarted(fppd, lambda: fppd.command("Restart FPPD"))
    check_told_to_stop(cap, at, *STOP_SONG, then_plays=True)


@pytest.mark.parametrize("left", [6, -3], ids=["just before", "after"])
def test_an_extended_show_that_a_restart_ends(fppd, audio, left):
    """Extend Schedule lets a scheduled song play past its end on the schedule,
    and fppd is restarted just before that end, or after it. The new fppd knows
    nothing of the extension and won't go on with the song for long, or at all,
    so the remote is told to stop.

    Regression: 4b1521dbb5. The old fppd's schedule still had the extension, so
    just before the end the song was taken for one that goes on. After the end
    passes on both sides as long as a load drops a show whose own end has passed,
    extended or not; with fpp#3400 a load keeps it."""
    player(fppd)
    begin, end = window(-60, 20)
    fppd.write("config/schedule.json", [schedule_entry("Song", begin, end)])
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        wait_told(fppd, cap, "fseq start Song.fseq")
        assert fppd.command("Extend Schedule", "300", "3600") == "Schedule Updated"
        fppd.wait_for(lambda: time.time() > end.timestamp() - left, timeout=60, what="the time of the restart")
        # The control: it plays, also past its end on the schedule.
        assert status(fppd).get("status_name") == "playing"
        at = restarted(fppd, lambda: fppd.command("Restart FPPD"))
        time.sleep(2)
    check_told_to_stop(cap, at, *STOP_SONG, then_plays=left > 0)


@pytest.mark.parametrize("schedule", ["alone", "over an earlier one"])
def test_a_scheduled_show_that_resumes_is_not_stopped(fppd, audio, schedule):
    """A song the schedule started plays when fppd is restarted, and the new
    fppd goes on with it: until then the remote is told nothing, and plays
    through. So too when a playlist of lower priority is due as well, and has
    been for longer.

    A control for b5cd0e10be, not a red check."""
    player(fppd)
    begin, end = scheduled_show(fppd)
    if schedule != "alone":
        earlier = window(-120, 600)[0]
        fppd.write("config/schedule.json", [schedule_entry("Song", begin, end),
                                            schedule_entry("Lights", earlier, end)])
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        wait_told(fppd, cap, "media start Song.wav")
        time.sleep(1)
        at = restarted(fppd, lambda: fppd.command("Restart FPPD"))
        wait_told(fppd, cap, "media start Song.wav", since=at)
    events = [e for _, e in told(cap, at)]
    assert not [e for e in events if stop_or_blank(e)], events


def test_a_stop_signal_during_a_restart_ends_the_show_on_the_remotes(fppd, audio):
    """fppd is restarted during a scheduled song, which the new one would go
    on with, and gets SIGTERM while it shuts down (here in a slow command of the
    FPPD_STOPPED preset): it ends instead, and tells the remote to stop.

    Regression: b5cd0e10be. The remote was told nothing."""
    slow_command_plugin(fppd)
    player(fppd)
    scheduled_show(fppd)
    done = os.path.join(fppd.media, "tmp", "stopping")
    fppd.write("config/commandPresets.json", {"commands": [
        {"name": "FPPD_STOPPED", "command": "Slow Test Command", "args": [done, "1000"]}]})
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        wait_told(fppd, cap, "fseq start Song.fseq")
        time.sleep(1)
        fppd.command("Restart FPPD")
        fppd.wait_for(lambda: os.path.exists(done + ".started"), interval=0.02, what="fppd to shut down")
        at = ended(fppd, lambda: fppd.proc.send_signal(signal.SIGTERM))
    check_told_to_stop(cap, at, *STOP_SONG)


def test_an_idle_player_tells_the_remotes_nothing(fppd):
    """A player that played, was stopped and is idle does not stop its remotes
    again when it is restarted and then ended: they may be playing something of
    their own by now, which the blank that goes with it would darken."""
    player(fppd)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Lights", "false", "false")
        wait_told(fppd, cap, "fseq start Song.fseq")
        fppd.command("Stop Now")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", what="idle")
        time.sleep(1)
        at = restarted(fppd, lambda: fppd.command("Restart FPPD"))
        end = ended(fppd, lambda: fppd.proc.send_signal(signal.SIGTERM))
    events = [e for _, e in told(cap, at)]
    assert "blank" not in events, events
    assert not told(cap, end), events
