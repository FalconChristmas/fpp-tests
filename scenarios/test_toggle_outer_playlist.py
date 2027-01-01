"""Toggle Playlist on a playlist that is running underneath one inserted into
it: it stops, as it does with nothing inserted.

Entries append digits to a trace (see test_playlist_entries.py). Only the
Outer playlist resets it, so a second start of Outer shows in it.
"""

import time

import pytest

from test_playlist_commands import start, status_name, wait_idle, wait_in_pause, wait_trace
from test_playlist_entries import pause, playlist, status, step, trace

AFTER_CURRENT = "Insert Playlist After Current"
IMMEDIATE = "Insert Playlist Immediate"


def inserted(name, main, lead_out=()):
    return {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": list(main),
            "leadOut": list(lead_out)}


def inner_in_outer(fppd, insert, repeat=False):
    """Start Outer, insert Inner in its 2 s pause, and wait for Inner's own."""
    fppd.write("playlists/Outer.json", playlist("Outer", main=[step(1), pause(2), step(2)], lead_out=[step(3)]))
    fppd.write("playlists/Inner.json", inserted("Inner", [step(7), pause(2), step(8)], [step(9)]))
    fppd.start()
    start(fppd, "Outer", repeat=repeat)
    wait_in_pause(fppd, "1")
    fppd.command(insert, "Inner", "-1", "-1", "false")
    wait_in_pause(fppd, "17")
    assert status(fppd).get("breadcrumbs") == ["Outer"]


@pytest.mark.parametrize("name", ["Outer", "Inner"])
@pytest.mark.parametrize("insert", [AFTER_CURRENT, IMMEDIATE])
def test_toggle_now_stops_both(fppd, insert, name):
    """Toggle Playlist "Now" on the outer playlist stops everything at once,
    as it does on the inserted one.

    Regression, Outer: d0c098d28. It wasn't seen as running, so it was started
    again. Inner passes on both sides."""
    inner_in_outer(fppd, insert)
    fppd.command("Toggle Playlist", name, "false", "Now")
    wait_idle(fppd, timeout=5)
    time.sleep(1)
    assert status_name(fppd) == "idle"
    assert trace(fppd) == "17"


@pytest.mark.parametrize("stop", [("Toggle Playlist", "Outer", "false", "Gracefully"),
                                  ("Toggle Playlist", "Outer", "false"),
                                  ("Toggle Playlist", "Inner", "false", "Gracefully"),
                                  ("Stop Gracefully",)],
                         ids=["outer", "outer_default", "inner", "stop_gracefully"])
@pytest.mark.parametrize("insert", [AFTER_CURRENT, IMMEDIATE])
def test_toggle_gracefully_stops_both_as_stop_gracefully_does(fppd, insert, stop):
    """Toggle Playlist "Gracefully" on the outer playlist does what Stop
    Gracefully does: the inserted playlist ends its item and plays its
    lead-out, then so does the outer one.

    Regression, Outer: d0c098d28. It was started again. The other two pass on
    both sides."""
    inner_in_outer(fppd, insert)
    fppd.command(*stop)
    assert status_name(fppd) == "stopping gracefully"
    wait_idle(fppd)
    assert trace(fppd) == "1793"


@pytest.mark.parametrize("stop", [("Toggle Playlist", "Outer", "true", "After Loop"),
                                  ("Stop Gracefully", "true")], ids=["outer", "stop_after_loop"])
def test_toggle_after_loop_ends_both_at_the_end_of_their_pass(fppd, stop):
    """Toggle Playlist "After Loop" on the outer playlist, which repeats: the
    inserted playlist plays to its end, then the outer one plays the rest of
    its pass and its lead-out.

    Regression, Outer: d0c098d28. It was started again. Stop Gracefully
    after the loop passes on both sides."""
    inner_in_outer(fppd, IMMEDIATE, repeat=True)
    fppd.command(*stop)
    wait_idle(fppd)
    assert trace(fppd) == "1" + "789" + "23"


@pytest.mark.parametrize("name", ["Outer", "Inner", "Third"])
def test_toggle_with_two_playlists_inserted(fppd, name):
    """Third is inserted into Inner, which was inserted into Outer. Toggle
    Playlist on any of the three stops them all.

    Regression, Outer and Inner: d0c098d28. Third passes on both sides."""
    fppd.write("playlists/Third.json", inserted("Third", [step(5), pause(60)]))
    inner_in_outer(fppd, IMMEDIATE)
    fppd.command(IMMEDIATE, "Third", "-1", "-1", "false")
    wait_in_pause(fppd, "175")
    fppd.command("Toggle Playlist", name, "false", "Now")
    wait_idle(fppd, timeout=5)
    time.sleep(1)
    assert status_name(fppd) == "idle"
    assert trace(fppd) == "175"


def test_toggle_starts_what_is_not_running(fppd):
    """With Inner inserted into Outer, Toggle Playlist on another playlist
    stops both and starts that one. After that, a toggle of Outer or Inner
    starts it: neither is running any more.

    Not a red check: it guards what must stay."""
    fppd.write("playlists/Other.json", inserted("Other", [step(4), pause(60)]))
    inner_in_outer(fppd, IMMEDIATE)
    fppd.command("Toggle Playlist", "Other", "false", "Now")
    wait_in_pause(fppd, "174")
    assert not status(fppd).get("breadcrumbs")
    fppd.command("Toggle Playlist", "Outer", "false", "Now")
    wait_in_pause(fppd, "1")
    fppd.command("Toggle Playlist", "Inner", "false", "Now")
    wait_in_pause(fppd, "17")
    assert not status(fppd).get("breadcrumbs")
    fppd.command("Stop Now")
    wait_idle(fppd)
