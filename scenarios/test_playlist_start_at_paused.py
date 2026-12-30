"""Start Playlist At Item on the playlist that is loaded and paused: it goes
to the item without loading the playlist again, so an entry that was stopped
while paused is the same one that plays later.

Entries append digits to a trace (see test_playlist_entries.py).
"""

import time

import pytest

from test_playlist_commands import start, status_name, wait_idle, wait_trace
from test_playlist_entries import pause, playlist, status, step, trace
from test_playlist_media import both, song

ENTRIES = {
    "media": {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"},
    "both": both("Song.fseq", "Song.wav"),
    "sequence": {"type": "sequence", "enabled": 1, "playOnce": 0, "sequenceName": "Song.fseq"},
    "pause": pause(4),
}


def elapsed(fppd):
    return int(status(fppd).get("milliseconds_elapsed", 0))


def pause_at(fppd, ms):
    """Pause Playlist once the current entry has played for ms."""
    fppd.wait_for(lambda: elapsed(fppd) >= ms, timeout=10, interval=0.05, what=f"the entry to be {ms} ms in")
    fppd.command("Pause Playlist")
    fppd.wait_for(lambda: status_name(fppd) == "paused", timeout=3, interval=0.05, what="the pause")


@pytest.mark.parametrize("kind", ENTRIES)
def test_the_paused_item_started_again_plays_to_its_end(fppd, audio, kind):
    """A 4 s item is paused after 2 s and started again with Start Playlist
    At Item. It plays from its start, its time counts up, and the playlist
    goes on with the next item.

    Regression, media and both: 3ca39439d. The media entry was still marked as
    paused: its time stayed where it was paused, and the playlist never went
    past it. A sequence and a pause item pass on both sides."""
    song(fppd, 4)
    fppd.write("playlists/P.json", playlist("P", main=[ENTRIES[kind], step(1)]))
    fppd.start()
    start(fppd, "P")
    pause_at(fppd, 2000)
    # item 1 is the lead-in's reset
    fppd.command("Start Playlist At Item", "P", "2", "false", "false")
    began = time.monotonic()
    fppd.wait_for(lambda: status_name(fppd) == "playing" and 0 < elapsed(fppd) < 1500, timeout=3, interval=0.05,
                  what="the item to play from its start")
    wait_idle(fppd, timeout=10)
    assert time.monotonic() - began > 3, "the item did not play from its start"
    assert trace(fppd) == "1"


@pytest.mark.parametrize("kind", ["media", "both"])
def test_the_paused_item_plays_on_the_next_pass(fppd, audio, kind):
    """An item is paused, and Start Playlist At Item goes to another one. On
    the next pass of the repeating playlist the item plays again to its end.

    Regression: 3ca39439d. The playlist hung on it: it was still marked as
    paused."""
    song(fppd, 3)
    fppd.write("playlists/P.json", playlist("P", main=[ENTRIES[kind], step(1)]))
    fppd.start()
    start(fppd, "P", repeat=True)
    pause_at(fppd, 1000)
    fppd.command("Start Playlist At Item", "P", "3", "true", "false")
    wait_trace(fppd, "1", timeout=3)
    wait_trace(fppd, "11", timeout=8)
    fppd.command("Stop Now")
    wait_idle(fppd)


@pytest.mark.parametrize("kind", ["media", "both"])
def test_the_item_started_again_can_be_paused_again(fppd, audio, kind):
    """The item started again after a pause is paused a second time, earlier
    in the song. It stays there, and Resume goes on from there.

    Regression: 3ca39439d. The status said "paused", but the entry kept the time of
    the first pause, and its media played on."""
    song(fppd, 5)
    fppd.write("playlists/P.json", playlist("P", main=[ENTRIES[kind], step(1)]))
    fppd.start()
    start(fppd, "P")
    pause_at(fppd, 3000)
    fppd.command("Start Playlist At Item", "P", "2", "false", "false")
    fppd.wait_for(lambda: 1000 <= elapsed(fppd) < 2000, timeout=4, interval=0.05, what="the item to be 1 s in")
    fppd.command("Pause Playlist")
    fppd.wait_for(lambda: status_name(fppd) == "paused", timeout=3, interval=0.05, what="the second pause")
    held = elapsed(fppd)
    assert 1000 <= held < 2500, f"paused at {held} ms"
    time.sleep(1)
    assert elapsed(fppd) == held
    fppd.command("Resume Playlist")
    fppd.wait_for(lambda: held < elapsed(fppd) < held + 1000, timeout=3, interval=0.05, what="the item to go on")
    wait_idle(fppd, timeout=10)
    assert trace(fppd) == "1"


def test_a_sequence_waiting_for_the_media_offset_is_not_paused(fppd, audio):
    """With a 3 s media offset the lights of a song start 3 s after its media.
    The song is paused with its lights 1 s in and started again: until the
    offset has passed the playlist's details give the sequence's own position,
    its start.

    Regression: 3ca39439d. The sequence was still marked as paused until it
    started, so its details gave the place where it was paused."""
    def at():
        entry = fppd.get("/fppd/playlist/config").get("mainPlaylist", [{}])[0]
        return entry.get("sequence", {}).get("millisecondsElapsed", -1)

    song(fppd, 8)
    fppd.settings(globalMediaOffset="3000")
    fppd.write("playlists/P.json", playlist("P", main=[ENTRIES["both"], step(1)]))
    fppd.start()
    start(fppd, "P")
    fppd.wait_for(lambda: at() >= 1000, timeout=10, interval=0.05, what="the lights to be 1 s in")
    fppd.command("Pause Playlist")
    fppd.wait_for(lambda: status_name(fppd) == "paused", timeout=3, interval=0.05, what="the pause")
    fppd.command("Start Playlist At Item", "P", "2", "false", "false")
    fppd.wait_for(lambda: status_name(fppd) == "playing", timeout=3, interval=0.05, what="the song")
    time.sleep(1)
    assert 0 <= at() < 500, f"the sequence is said to be {at()} ms in before it started"
    fppd.wait_for(lambda: at() >= 1000, timeout=6, interval=0.05, what="the lights to play")
    fppd.command("Stop Now")
    wait_idle(fppd)
