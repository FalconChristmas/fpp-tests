"""Next Playlist Item while a Dynamic item plays (entries read from a file).

Entries append digits to a trace (see test_playlist_entries.py).
"""

import pytest

from test_playlist_commands import start, status_name, wait_idle, wait_trace
from test_playlist_entries import dynamic, pause, playlist, status, step, trace


def next_in_the_dynamic_item(fppd, after=(), entries=(pause(60), step(5), pause(60)), repeat=False, **kw):
    """Start a playlist of a step, a Dynamic item with `entries` and `after`;
    press Next while the Dynamic item's first entry, a pause, plays."""
    path = fppd.write("tmp/dyn.json", {"mainPlaylist": list(entries)})
    fppd.write("playlists/P.json", playlist("P", main=[step(1), dynamic("file", dataFile=path, **kw), *after]))
    fppd.start()
    start(fppd, "P", repeat)
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("type") == "pause",
                  what="the Dynamic item's first pause")
    fppd.command("Next Playlist Item")


def ends(fppd):
    try:
        wait_idle(fppd, timeout=8)
    except TimeoutError:
        s = status(fppd)
        pytest.fail(f"still {s['status_name']!r} after Next: trace {trace(fppd)!r}, {s['current_playlist']}")


@pytest.mark.parametrize("entries", [(pause(60), step(5), pause(60)), (pause(60),)], ids=["three_entries", "one_entry"])
@pytest.mark.parametrize("after, want", [([step(2)], "12"), ([], "1")], ids=["item_after_it", "last_item"])
def test_next_skips_the_whole_dynamic_item(fppd, entries, after, want):
    """Next while a Dynamic item plays the first of its entries skips the
    Dynamic item: the item after it plays, or the playlist ends.

    Regression, as the last item with more than one entry: ea94b38fd0
    (fpp#3367). The item was not finished, and went on with its next entry."""
    next_in_the_dynamic_item(fppd, after, entries)
    ends(fppd)
    assert trace(fppd) == want


@pytest.mark.parametrize("entries", [(pause(60), step(5), pause(60)), (pause(60),)], ids=["three_entries", "one_entry"])
def test_next_on_a_last_dynamic_item_that_drains_its_queue_ends_the_playlist(fppd, entries):
    """The same with Drain Queue on, which reads the file again when its
    entries have played: Next is not a reason to.

    Regression: ea94b38fd0 (fpp#3367). With one entry the file was read again
    and the entry played once more; with three the next one played."""
    next_in_the_dynamic_item(fppd, entries=entries, drainQueue=1)
    ends(fppd)
    assert trace(fppd) == "1"


def test_next_on_a_last_dynamic_item_of_a_repeating_playlist_starts_it_over(fppd):
    """With repeat on, Next on the last item goes to the first one."""
    next_in_the_dynamic_item(fppd, repeat=True)
    wait_trace(fppd, "11")
    assert status_name(fppd) == "playing"
