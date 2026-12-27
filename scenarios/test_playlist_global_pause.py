"""Playlist control commands in the Global Pause Between Sequences, when the
item before it has ended and the one after it has not started.

Entries append digits to a trace (see test_playlist_entries.py).
"""

import pytest

from test_playlist_commands import start, wait_idle, wait_in_pause
from test_playlist_entries import pause, status, step, trace

GAP = 3000


def play(fppd, main, lead_out=(), gap=GAP):
    """No lead-in, so that the first gap is the one after the first entry."""
    fppd.write("playlists/P.json", {
        "name": "P", "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": main,
        "leadOut": list(lead_out), "globalPauseBetweenSequencesMS": gap})
    fppd.start()
    fppd.command("Set Variable", "trace", "Value", "0")
    start(fppd, "P")


def in_the_gap(fppd):
    return status(fppd)["global_pause"].get("active")


def wait_in_gap(fppd, want):
    fppd.wait_for(lambda: trace(fppd) == want and in_the_gap(fppd),
                  timeout=10, interval=0.05, what=f"the global pause after {want!r}")


def ends(fppd):
    """Wait for the playlist to end, longer than any gap that is left, or
    fail with what the player says it is doing instead."""
    try:
        wait_idle(fppd, timeout=8)
    except TimeoutError:
        s = status(fppd)
        pytest.fail(f"still {s['status_name']!r}: trace {trace(fppd)!r}, "
                    f"global pause active: {s['global_pause']['active']}, {s['current_playlist']}")


@pytest.mark.parametrize("main, lead_out, want", [
    pytest.param([step(1), step(2), step(3)], [], "13", id="item_after_it"),
    pytest.param([step(1), step(2)], [step(9)], "19", id="lead_out_after_it"),
    pytest.param([step(1), step(2)], [], "1", id="last_item"),
    pytest.param([step(1)], [step(9)], "1", id="last_item_of_the_lead_out"),
])
def test_next_in_the_global_pause_skips_the_waiting_item(fppd, main, lead_out, want):
    """Next Playlist Item in the global pause skips the item waiting behind
    it: the item after that one plays, or, if there is none, the playlist
    ends.

    Regression, the two last items: a07ec985a8 (fpp#3305). Next ended the
    pause without starting or finishing the waiting item, and the playlist
    stayed "playing" with nothing playing until Stop Now."""
    play(fppd, main, lead_out)
    wait_in_gap(fppd, "1")
    fppd.command("Next Playlist Item")
    ends(fppd)
    assert trace(fppd) == want


@pytest.mark.parametrize("lead_out, want", [([], "1"), ([step(9)], "19")], ids=["no_lead_out", "lead_out"])
@pytest.mark.parametrize("in_gap", [False, True], ids=["while_an_item_plays", "in_the_global_pause"])
def test_next_after_stop_gracefully_in_the_global_pause(fppd, in_gap, lead_out, want):
    """Stop Gracefully, then Next Playlist Item, goes to the lead-out at once,
    or ends the playlist if it has none: while an item plays, and also in the
    global pause between two.

    Regression, in the global pause: a07ec985a8 (fpp#3305). Next ended the
    pause without finishing the item waiting behind it, and the playlist
    stayed "stopping gracefully" until Stop Now."""
    if in_gap:
        play(fppd, [step(1), step(2), step(3)], lead_out)
        wait_in_gap(fppd, "1")
    else:
        play(fppd, [step(1), pause(60), step(3)], lead_out, gap=500)
        wait_in_pause(fppd, "1")
        fppd.wait_for(lambda: not in_the_gap(fppd), what="the pause item to start")
    fppd.command("Stop Gracefully")
    fppd.command("Next Playlist Item")
    ends(fppd)
    assert trace(fppd) == want
