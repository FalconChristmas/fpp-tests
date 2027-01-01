"""Stop Now on a MultiSync remote that its player left playing: the player is
gone (power, network) or its stop got lost, and the remote plays its copy of
the song on by itself.

The script is the player: it sends the sync packets, and then stops sending.
"""

import os
import socket
import threading
import time

import pytest

from audio import write_tone_wav
from ddp import DdpReceiver
from fseq import solid_frames, write_fseq
from multisync import PORT, fpp_command_packet, sync_packet
from show import CHANNELS, ddp_output, playlist, status
from test_command_socket import fields, send

STEP_MS = 50


class Player:
    def __init__(self, media=None):
        self.files = [("fseq", "Show.fseq")] + ([("media", media)] if media else [])
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.began = None

    def raw(self, packet):
        self.sock.sendto(packet, ("127.0.0.1", PORT))

    def send(self, action, seconds=0.0):
        for kind, name in self.files:
            self.raw(sync_packet(action, kind, round(seconds * 1000 / STEP_MS), seconds, name))

    def open(self):
        self.send("open")
        time.sleep(0.3)

    def start(self):
        self.send("start")
        self.began = time.monotonic()

    def sync(self):
        self.send("sync", time.monotonic() - self.began)

    def play(self, seconds):
        self.open()
        self.start()
        while time.monotonic() - self.began < seconds:
            time.sleep(0.25)
            self.sync()


def remote(fppd):
    write_fseq(f"{fppd.media}/sequences/Show.fseq", solid_frames(1200, CHANNELS, 50), step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")


def lit(rx):
    return any(rx.last() or b"")


def now(fppd, rx):
    s = status(fppd)
    return s.get("status_name"), s.get("sequence_filename"), s.get("media_filename"), "lit" if lit(rx) else "dark"


STOPPED = ("idle", "", "", "dark")


@pytest.mark.parametrize("how", ["api", "from-the-player", "fpp-d"])
@pytest.mark.parametrize("media", [None, "Song.wav"], ids=["sequence", "sequence-and-song"])
def test_stop_now_ends_what_a_remote_plays_for_its_player(fppd, audio, media, how):
    """Two seconds into a song the player goes away without a stop, and the
    remote is told Stop Now: with the command, with the command sent to it by
    a player (MultiSync ticked), or with `fpp -d`. The sequence and the song
    end and the lights go off; when the player starts the song again, the
    remote plays it.

    Regression: c0ee0da188. The command stopped a playlist of the remote's own
    and nothing else, and said "Stopped"; `fpp -d` ended the sequence, which
    stays here as a control, but not the song."""
    remote(fppd)
    if media:
        write_tone_wav(os.path.join(fppd.media, "music", media), 60)
    p = Player(media)
    playing = ("playing", "Show.fseq", media or "", "lit")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        p.play(2)
        assert now(fppd, rx) == playing
        if how == "api":
            fppd.command("Stop Now")
        elif how == "from-the-player":
            p.raw(fpp_command_packet("Stop Now", []))
        else:
            assert fields(send("d"))[1] == "1"
        time.sleep(2)
        assert now(fppd, rx) == STOPPED
        p.play(1)
        assert now(fppd, rx) == playing
        p.send("stop", 1)


def test_a_sync_in_flight_does_not_undo_stop_now(fppd):
    """A sync packet that reaches the remote right after Stop Now doesn't
    open the sequence again, as after a stop from the player.

    Regression: c0ee0da188. Stop Now stopped no sequence of a player."""
    remote(fppd)
    p = Player()
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        p.play(2)
        fppd.command("Stop Now")
        p.sync()
        time.sleep(1.5)
        assert now(fppd, rx) == STOPPED


def test_a_song_right_after_stop_now_plays(fppd, audio):
    """A player sends Stop Now and starts the song again in the same moment,
    as a playlist with that command between two songs does. The remote plays
    it. A control for c0ee0da188: a stop that ends the media only later would
    take the new song's."""
    remote(fppd)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 60)
    p = Player("Song.wav")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        p.play(2)
        p.raw(fpp_command_packet("Stop Now", []))
        p.start()
        time.sleep(1)
        assert now(fppd, rx) == ("playing", "Show.fseq", "Song.wav", "lit")


def test_stop_now_while_the_player_plays_on(fppd, audio):
    """Stop Now over the API, thirty times, on a remote whose player keeps
    sending its syncs, close together here. fppd stays up, and the last Stop
    Now leaves nothing playing.

    Regression: c0ee0da188. Stop Now stopped nothing the player had started.
    The loop is there for how it stops the song: the main loop reads the
    playing media without a lock while it handles a sync, so media closed on
    the API's thread instead is gone in the middle of that, and fppd
    crashes."""
    remote(fppd)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 60)
    p = Player("Song.wav")
    syncing = threading.Event()
    done = threading.Event()

    def syncs():
        while not done.is_set():
            if syncing.wait(0.1):
                p.send("sync", 1)
                time.sleep(0.0001)

    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        t = threading.Thread(target=syncs)
        t.start()
        try:
            for _ in range(30):
                p.start()
                fppd.wait_for(lambda: status(fppd).get("media_filename") == "Song.wav", what="the song")
                syncing.set()
                time.sleep(0.05)
                fppd.command("Stop Now")
                time.sleep(0.05)
                syncing.clear()
        finally:
            done.set()
            t.join()
        time.sleep(2)
        assert now(fppd, rx) == STOPPED


def test_stop_now_ends_a_remotes_own_playlist_and_its_players_sequence(fppd):
    """A remote was told Start Playlist while its player's sequence plays.
    One Stop Now ends both.

    Regression: c0ee0da188. Stop Now ended the playlist only."""
    remote(fppd)
    fppd.write("playlists/Own.json", playlist("Own", [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    p = Player()
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Own", "false", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the remote's own playlist")
        p.play(2)
        assert now(fppd, rx) == ("playing", "Show.fseq", "", "lit")
        fppd.command("Stop Now")
        time.sleep(2)
        assert now(fppd, rx) == STOPPED


def test_fpp_d_ends_a_remotes_paused_playlist_and_its_players_sequence(fppd):
    """The remote's own playlist is paused while its player's sequence plays.
    `fpp -d` ends both.

    Regression: c0ee0da188. It answered "Not playing" while a playlist was
    paused, and stopped nothing."""
    remote(fppd)
    fppd.write("playlists/Own.json", playlist("Own", [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    p = Player()
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Own", "false", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the remote's own playlist")
        fppd.command("Pause Playlist")
        assert status(fppd).get("status_name") == "paused"
        p.play(2)
        assert now(fppd, rx) == ("playing", "Show.fseq", "", "lit")
        assert fields(send("d"))[1:3] == ["1", "Playlist Stopping Now"]
        time.sleep(2)
        assert now(fppd, rx) == STOPPED


def test_fpp_d_on_a_remote_without_the_song_says_not_playing(fppd):
    """The player plays a sequence this remote doesn't have. `fpp -d` answers
    "Not playing". A control for c0ee0da188: the remote knows the sequence's name,
    and that alone must not count as playing."""
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    p = Player()
    fppd.start()
    p.play(1)
    fppd.wait_for(lambda: any("Show.fseq does not exist" in w for w in status(fppd)["warnings"]),
                  what="the warning about the missing sequence")
    assert fields(send("d"))[2] == "Not playing"


def test_all_lights_off_is_not_a_stop(fppd):
    """All Lights Off sends one dark frame, on a remote as on a player, and
    what is playing lights the props again. A control for c0ee0da188, which left
    this alone and says so in the command's description."""
    remote(fppd)
    p = Player()
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        p.play(2)
        t0 = time.monotonic()
        fppd.command("All Lights Off")
        time.sleep(1)
        assert any(not any(f) for _, f in rx.snapshot(t0)), "no dark frame"
        assert now(fppd, rx) == ("playing", "Show.fseq", "", "lit")
