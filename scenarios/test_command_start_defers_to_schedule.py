"""Start Playlist At Item for the playlist the schedule wants: the scheduler starts
it, so its window still ends it."""

import time

import pytest

import test_playlist_entries as entries
from fseq import solid_frames
from show import CHANNELS, install, playlist, sequence_entry, status
from test_schedule_calendar import YEAR, ZONE, entry
from test_scheduler import schedule_entry, wall_of, window


def idle(fppd):
    return status(fppd).get("status_name") == "idle"


def current(fppd):
    return (status(fppd).get("current_playlist") or {}).get("playlist")


def test_starting_the_scheduled_playlist_by_hand_still_ends_with_its_window(fppd):
    """The scheduled playlist is stopped by hand inside its window; Start
    Playlist At Item for it (with the schedule's repeat) hands it back to the
    scheduler, so it plays again and stops when the window closes.

    Regression: 606ace169. The command started the playlist directly, at
    manual priority, so it was no longer the scheduler's: it ignored the
    window's end and played on until stopped (the scheduler also kept
    treating the stop as a user's and would not restart it)."""
    seq_seconds = 2
    install(fppd, solid_frames(seq_seconds * 20, CHANNELS, 55))
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")], repeat=1))
    start, end = window(-60, 14)
    fppd.write("config/schedule.json", [schedule_entry("Show", start, end, stop_type=1)])
    fppd.start()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=30,
                  interval=0.5, what="the scheduled playlist to start")
    fppd.command("Stop Now")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=10,
                  interval=0.2, what="the stop by hand")
    fppd.command("Start Playlist At Item", "Show", "1", "true", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=10,
                  interval=0.2, what="the playlist to start again")
    due = wall_of(end)
    assert due - time.monotonic() > 2, "setup took too long: the window is nearly over"
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=30,
                  interval=0.2, what="the window's end to stop the playlist started by hand")
    stopped = time.monotonic() - due
    assert -0.5 <= stopped <= 3.0, f"stopped {stopped:+.2f} s from the window's end"


@pytest.mark.parametrize("repeat", ["false", "true"], ids=["another_repeat", "the_schedules_repeat"])
def test_starting_the_scheduled_playlist_at_an_item_starts_at_that_item(fppd, repeat):
    """The scheduled playlist is stopped by hand inside its window; Start
    Playlist At Item 3 plays it from item 3, with the schedule's repeat or
    another one (which the command starts itself: the control).

    Regression: 2b57197d5f (FalconChristmas/fpp#3324). The start left to the
    scheduler had no item number, so the playlist began at item 1."""
    fppd.write("playlists/S.json", {"name": "S", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                    "mainPlaylist": [entries.step(1), entries.step(2), entries.step(3),
                                                     entries.pause(60)]})
    start, end = window(-60, 600)
    fppd.write("config/schedule.json", [schedule_entry("S", start, end, repeat=1)])
    fppd.start()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", timeout=20, what="the scheduled playlist")
    fppd.command("Stop Now")
    fppd.wait_for(lambda: idle(fppd), what="the stop by hand")
    fppd.command("Set Variable", "trace", "Value", "0")
    assert entries.trace(fppd) == ""
    fppd.command("Start Playlist At Item", "S", "3", repeat, "false")
    fppd.wait_for(lambda: (entries.trace(fppd) or "").endswith("3"), what="item 3 to run")
    assert entries.trace(fppd) == "3", f"items run after a start at item 3: {entries.trace(fppd)}"


@pytest.mark.parametrize("a_window", [("17:10:00", "17:20:00"), ("18:00:00", "19:00:00"), ("16:00:00", "19:00:00")],
                         ids=["a_is_over", "a_opened_later", "a_opened_first"])
def test_starting_one_of_two_open_scheduled_playlists_starts_that_one(fppd, a_window):
    """A and, lower in the list, B (17:00-23:00) have both played and the
    player is idle at 18:00. Start Playlist At Item for B plays B, as the
    schedule's own, whether A's window is over (the control) or still open.

    Regression: e1ce97f2ed (FalconChristmas/fpp#3325). The command had the
    scheduler look at every open entry again, and it started A, the highest
    one. With A's window the first to open, B did play, but as a manual
    start, which nothing ends when its window closes."""
    for name in ("A", "B"):
        fppd.write(f"playlists/{name}.json", entries.playlist(name, main=[entries.pause(4)]))
    fppd.write("config/schedule.json", [entry(7, *a_window, playlist="A", repeat=0),
                                        entry(7, "17:00:00", "23:00:00", playlist="B", repeat=0)])
    fppd.start(fake_time=f"{YEAR}-06-10 18:00:05", tz=ZONE)
    fppd.wait_for(lambda: current(fppd) == "B", timeout=30, what="B to play by the schedule")
    fppd.wait_for(lambda: idle(fppd), timeout=15, what="both to have played")
    time.sleep(3)
    assert idle(fppd), "still playing by the schedule"
    fppd.command("Start Playlist At Item", "B", "1", "false", "false")
    fppd.wait_for(lambda: current(fppd), timeout=5, interval=0.05, what="a playlist to start")
    assert current(fppd) == "B", f"started B, but {current(fppd)} plays"
    assert status(fppd)["scheduler"]["status"] == "playing", "B plays, but not as the schedule's"
