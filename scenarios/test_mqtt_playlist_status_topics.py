"""The playlist status topics fppd publishes over MQTT: what a subscriber
hears on a resume, at the end of an inserted playlist, and while a
sequence plays."""

import shutil
import subprocess
import threading
import time

import pytest

from fseq import solid_frames
from show import CHANNELS, install, status
from test_mqtt_control import HOST, PORT, broker, publish
from test_playlist_commands import wait_in_pause
from test_playlist_entries import pause, playlist, step, trace


def _connected(fppd):
    """Wait until fppd has subscribed: what it publishes before it has
    connected is lost."""
    probe = f"falcon/player/{HOST}/set/probe"
    fppd.wait_for(lambda: (publish("set/probe") or probe in fppd.get("/fppd/mqtt/cache")),
                  timeout=30, interval=1, what="fppd to connect")


class _Subscriber:
    """mosquitto_sub on the given topics (under falcon/player/HOST/), each
    message collected as "topic payload" in got."""

    def __init__(self, *topics):
        if not shutil.which("mosquitto_sub"):
            pytest.skip("mosquitto_sub is not installed")
        args = ["mosquitto_sub", "-h", "127.0.0.1", "-p", PORT, "-F", "%t %p"]
        for t in topics:
            args += ["-t", f"falcon/player/{HOST}/{t}"]
        self.got = []
        self.prefix = f"falcon/player/{HOST}/"
        self.sub = subprocess.Popen(args, stdout=subprocess.PIPE, text=True)
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        for line in self.sub.stdout:
            line = line.rstrip("\n")
            self.got.append(line[len(self.prefix):] if line.startswith(self.prefix) else line)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.sub.terminate()
        self.sub.wait(timeout=5)
        self.reader.join(5)


def test_resuming_a_paused_playlist_publishes_its_name_again(fppd):
    """Pause Playlist then Resume Playlist: the resume publishes the
    playlist's name on playlist/name/status again.

    Regression: 7d5cb653e. Resume() put the playlist back to playing without
    republishing its name, so a subscriber whose name topic had been changed
    while the playlist was paused (an inserted playlist's, say) kept it.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(60), step(2)]))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        fppd.command("Start Playlist", "P", "false", "false")
        fppd.wait_for(lambda: trace(fppd) == "1", what="P to start")
        with _Subscriber("playlist/name/status") as s:
            # Retained: P's name arrives as soon as we subscribe.
            fppd.wait_for(lambda: "playlist/name/status P" in s.got, what="the retained name")
            fppd.command("Pause Playlist")
            fppd.wait_for(lambda: status(fppd).get("status_name") == "paused", timeout=5,
                          what="P to pause")
            before = len(s.got)
            fppd.command("Resume Playlist")
            fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=5,
                          what="P to resume")
            try:
                fppd.wait_for(lambda: "playlist/name/status P" in s.got[before:], timeout=5,
                              what="the name to be published on the resume")
            except TimeoutError:
                raise AssertionError(f"no playlist/name/status after the resume: {s.got}") from None
        fppd.command("Stop Now")


def test_an_inserted_playlist_ending_does_not_publish_idle(fppd):
    """A playlist inserted with Insert Playlist Immediate plays and ends, and
    the playlist it interrupted plays on: no "idle" status is published when
    the inserted one ends, only when the parent itself ends.

    Regression: 3decdef36. SetIdle() published idle (status "idle", an empty
    playlist name and section) for every playlist that went idle, so the end
    of an inserted child told subscribers the player had stopped while its
    parent was still playing.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(8), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7)], "leadOut": []})
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        fppd.command("Start Playlist", "P", "false", "false")
        fppd.wait_for(lambda: trace(fppd) == "1", what="P to start")
        with _Subscriber("status") as s:
            fppd.wait_for(lambda: "status playing" in s.got, what="the retained playing status")
            fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false")
            fppd.wait_for(lambda: trace(fppd) == "17", timeout=5, what="the inserted playlist")
            # Q has ended and handed back to P, which is back on its pause.
            fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("playlist") == "P",
                          timeout=5, what="P to be the playing playlist again")
            time.sleep(1.5)
            assert status(fppd).get("status_name") == "playing"
            during = list(s.got)
            # The control: the parent's own end does publish idle.
            fppd.wait_for(lambda: trace(fppd) == "172" and
                          status(fppd).get("status_name") == "idle", timeout=15,
                          what="P to finish")
            fppd.wait_for(lambda: "status idle" in s.got[len(during):], timeout=5,
                          what="idle to be published at the end of P; got " + str(s.got))
    assert "status idle" not in during, f"idle published while P played on: {during}"


def test_a_playing_sequence_publishes_its_length(fppd):
    """Playing a 4 s sequence publishes playlist/sequence/secondsTotal 4
    alongside playlist/sequence/status, and an empty secondsTotal once the
    sequence has ended.

    Regression: 4cb7b1f68. There was no secondsTotal topic: a subscriber
    learnt which sequence was playing but not how long it was.
    """
    install(fppd, solid_frames(80, CHANNELS, 50))  # 80 x 50 ms = 4 s
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        with _Subscriber("playlist/sequence/status", "playlist/sequence/secondsTotal") as s:
            fppd.command("Start Playlist", "Show", "false", "false")
            fppd.wait_for(lambda: "playlist/sequence/status Show.fseq" in s.got, timeout=10,
                          what="the sequence to start; got " + str(s.got))
            try:
                fppd.wait_for(lambda: "playlist/sequence/secondsTotal 4" in s.got, timeout=5,
                              what="secondsTotal")
            except TimeoutError:
                raise AssertionError(f"no playlist/sequence/secondsTotal 4: {s.got}") from None
            playing = s.got.index("playlist/sequence/secondsTotal 4")
            fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=15,
                          what="the sequence to end")
            fppd.wait_for(lambda: any(l.rstrip() == "playlist/sequence/secondsTotal"
                                      for l in s.got[playing:]), timeout=5,
                          what="secondsTotal to be emptied at the end; got " + str(s.got))


def _start_p(fppd, repeat="false", **sections):
    """fppd connected to the broker, playing P: step 1, then a pause."""
    fppd.write("playlists/P.json", playlist("P", **sections))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    fppd.start()
    _connected(fppd)
    fppd.command("Start Playlist", "P", repeat, "false")
    wait_in_pause(fppd, "1")


def test_next_and_prev_over_mqtt_move_the_playlist(fppd):
    """set/playlist/<name>/next cuts the current entry short and plays the
    next one, and .../prev goes back one: the entries play in that order, and
    playlist/sectionPosition/status follows each move.

    Coverage, not a red check: no fix is behind it."""
    position = "playlist/sectionPosition/status "
    with broker():
        _start_p(fppd, main=[step(1), pause(60), step(2), pause(60), step(3), pause(60)])
        with _Subscriber("playlist/sectionPosition/status") as s:
            fppd.wait_for(lambda: s.got == [position + "1"], what="the retained position; got " + str(s.got))
            for topic, want, positions in (("next", "12", "23"), ("next", "123", "45"), ("prev", "1233", "45")):
                before = len(s.got)
                publish(f"set/playlist/P/{topic}")
                wait_in_pause(fppd, want)
                try:
                    fppd.wait_for(lambda: s.got[before:] == [position + p for p in positions], timeout=5,
                                  what="the positions")
                except TimeoutError:
                    raise AssertionError(f"after {topic}, positions {list(positions)}: {s.got[before:]}") from None
        fppd.command("Stop Now")


def test_repeat_over_mqtt_turns_repeating_on_and_off(fppd):
    """set/playlist/<name>/repeat with 1 has the main section play again when
    it ends, and with 0 it ends after the pass it is on;
    playlist/repeat/status says which.

    Coverage, not a red check: no fix is behind it."""
    with broker():
        _start_p(fppd, main=[step(1), pause(3)], lead_out=[step(4)])
        with _Subscriber("playlist/repeat/status", "status") as s:
            fppd.wait_for(lambda: "playlist/repeat/status 0" in s.got, what="the retained repeat status")
            publish("set/playlist/P/repeat", "1")
            fppd.wait_for(lambda: s.got[-1] == "playlist/repeat/status 1", timeout=5,
                          what="repeat to be published as on")
            wait_in_pause(fppd, "11")
            before = len(s.got)
            publish("set/playlist/P/repeat", "0")
            fppd.wait_for(lambda: "playlist/repeat/status 0" in s.got[before:], timeout=5,
                          what="repeat to be published as off")
            fppd.wait_for(lambda: "status idle" in s.got[before:], timeout=15, what="the playlist to end")
    assert trace(fppd) == "114"


@pytest.mark.parametrize("name", ["P", "ALLPLAYLISTS"])
@pytest.mark.parametrize("how, state, want", [("graceful", "stopping gracefully", "14"),
                                              ("afterloop", "stopping gracefully after loop", "124")])
def test_a_graceful_stop_over_mqtt_plays_what_it_should(fppd, name, how, state, want):
    """set/playlist/<name>/stop/graceful, for the playlist or for
    ALLPLAYLISTS, lets a repeating playlist finish its current entry and play
    its lead-out; .../stop/afterloop finishes the pass first. "status" is
    then published as idle.

    Coverage, not a red check: no fix is behind it."""
    with broker():
        _start_p(fppd, repeat="true", main=[step(1), pause(4), step(2)], lead_out=[step(4)])
        with _Subscriber("status") as s:
            fppd.wait_for(lambda: s.got == ["status playing"], what="the retained status; got " + str(s.got))
            publish(f"set/playlist/{name}/stop/{how}")
            fppd.wait_for(lambda: status(fppd).get("status_name") == state, timeout=3, interval=0.1,
                          what=f"the player to be {state}")
            assert trace(fppd) == "1", "the current entry was cut short"
            fppd.wait_for(lambda: "status idle" in s.got, timeout=15, what="idle to be published")
    assert trace(fppd) == want


def test_an_unknown_playlist_topic_changes_nothing(fppd):
    """set/playlist/<name>/<something unknown>, and set/playlist/<word> with
    nothing after it, are logged and ignored: the playlist stays where it is
    and nothing is published. The next good topic works.

    Coverage, not a red check: no fix is behind it."""
    with broker():
        _start_p(fppd, main=[step(1), pause(60), step(2), pause(60)])
        with _Subscriber("status", "playlist/#") as s:
            fppd.wait_for(lambda: "playlist/name/status P" in s.got, what="the retained status")
            time.sleep(0.5)
            before = len(s.got)
            for topic in ("P/nonsense", "P/next/nonsense", "P/stop", "nonsense"):
                publish("set/playlist/" + topic, "1")
                fppd.wait_for(lambda: f"Ignoring Invalid playlist topic: playlist/{topic}\n" in fppd.log(), timeout=5,
                              what=f"{topic} to be refused")
            time.sleep(1)
            assert s.got[before:] == [], "published after topics that mean nothing"
            assert trace(fppd) == "1"
            assert status(fppd).get("status_name") == "playing"
            publish("set/playlist/P/next")
            wait_in_pause(fppd, "12")
        fppd.command("Stop Now")
