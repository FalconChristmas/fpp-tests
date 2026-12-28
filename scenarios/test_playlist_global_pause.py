"""Playlist control commands in the Global Pause Between Sequences, when the
item before it has ended and the one after it has not started.

Entries append digits to a trace (see test_playlist_entries.py).
"""

import pytest

from test_playlist_commands import start, status_name, wait_idle, wait_in_pause, wait_trace
from test_playlist_entries import branch, pause, playlist, status, step, trace
from test_schedule_calendar import YEAR, ZONE

GAP = 3000


def play(fppd, main, lead_out=(), gap=GAP, clock=None):
    """No lead-in, so that the first gap is the one after the first entry.
    With `clock`, fppd's wall clock starts there."""
    fppd.write("playlists/P.json", {
        "name": "P", "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": main,
        "leadOut": list(lead_out), "globalPauseBetweenSequencesMS": gap})
    if clock:
        fppd.start(fake_time=clock, tz=ZONE)
    else:
        fppd.start()
    fppd.command("Set Variable", "trace", "Value", "0")
    start(fppd, "P")


def in_the_gap(fppd):
    return status(fppd)["global_pause"].get("active")


def wait_in_gap(fppd, want, timeout=10):
    fppd.wait_for(lambda: trace(fppd) == want and in_the_gap(fppd),
                  timeout=timeout, interval=0.05, what=f"the global pause after {want!r}")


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
    stayed "stopping gracefully" until Stop Now. Since c21882edd7 (fpp#3365)
    Stop Gracefully ends the pause itself, mostly before Next gets there."""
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


@pytest.mark.parametrize("lead_out, want", [([], "1"), ([step(9), step(8)], "198")], ids=["no_lead_out", "lead_out"])
@pytest.mark.parametrize("in_gap", [False, True], ids=["while_an_item_plays", "in_the_global_pause"])
def test_stop_gracefully_plays_no_further_item(fppd, in_gap, lead_out, want):
    """Stop Gracefully lets the item that is playing finish and goes to the
    lead-out, all of which plays, or ends the playlist if it has none. In the
    global pause between two items nothing is playing, so no further item of
    the main section plays.

    Regression, in the global pause: c21882edd7 (fpp#3365). The item waiting
    behind the pause was played in full first."""
    if in_gap:
        play(fppd, [step(1), step(2), step(3)], lead_out)
        wait_in_gap(fppd, "1")
    else:
        play(fppd, [step(1), pause(4), step(2), step(3)], lead_out, gap=500)
        wait_in_pause(fppd, "1")
        fppd.wait_for(lambda: not in_the_gap(fppd), what="the pause item to start")
    fppd.command("Stop Gracefully")
    ends(fppd)
    assert trace(fppd) == want


def test_stop_gracefully_in_the_global_pause_of_the_lead_out_plays_the_rest_of_it(fppd):
    """Stop Gracefully plays the lead-out, so in a global pause between two of
    its items the second one still plays."""
    play(fppd, [step(1)], [step(8), step(9)])
    wait_in_gap(fppd, "18")
    fppd.command("Stop Gracefully")
    ends(fppd)
    assert trace(fppd) == "189"


def test_stop_gracefully_between_two_passes_of_instant_items(fppd):
    """A repeating playlist whose items take no time waits, to run a pass a
    second. Stop Gracefully in that wait plays no further pass.

    Regression: c21882edd7 (fpp#3365)."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2)]))
    fppd.start()
    start(fppd, "P", True)
    # The wait begins when the playlist is back at its first item, number 2
    # after the lead-in's one. A stop that lands before that finds the second
    # item still current.
    fppd.wait_for(lambda: (trace(fppd) or "").endswith("2") and status(fppd)["current_playlist"]["index"] == "2",
                  interval=0.02, what="the wait after a pass")
    fppd.command("Stop Gracefully")
    assert status_name(fppd) in ("stopping gracefully", "idle")
    stopped = trace(fppd)
    ends(fppd)
    assert trace(fppd) == stopped, "a pass ran after the stop"


OPEN, CLOSED = f"{YEAR}-06-10 21:58:00", f"{YEAR}-06-10 22:03:00"


def until_closing():
    """A Branch that goes back to item 1 from 17:00 to 22:00, and on after
    that."""
    return branch("Time", true_type="Index", trueNextSection="main", trueNextItem=1,
                  startTime="17:00:00", endTime="22:00:00")


@pytest.mark.parametrize("second_pass", [False, True], ids=["first_pass", "second_pass"])
@pytest.mark.parametrize("clock", [OPEN, CLOSED], ids=["open", "closed"])
def test_next_in_the_global_pause_before_a_last_branch_runs_it(fppd, clock, second_pass):
    """A playlist whose last item is a Branch that starts it over until 22:00:
    Next Playlist Item in the global pause before the Branch runs its test.
    Before 22:00 the playlist starts over, after it the playlist ends, whatever
    the Branch did on the pass before.

    Regression, open on the first pass and closed on the second: 71bf1a3b6b
    (fpp#3305). The Branch was marked finished without its test, and the
    playlist went where it had gone the last time: after 22:00 the items
    played again, and on the first pass, with no last time, it ended."""
    play(fppd, [step(1), step(2), until_closing()], clock=OPEN if second_pass else clock)
    played = "1212" if second_pass else "12"
    wait_in_gap(fppd, played, timeout=30)  # there are four gaps before the second pass's
    if second_pass and clock == CLOSED:
        fppd.set_clock(CLOSED)
    fppd.command("Next Playlist Item")
    if clock == OPEN:
        wait_trace(fppd, played + "1")
    else:
        ends(fppd)
        assert trace(fppd) == played


@pytest.mark.parametrize("clock", [OPEN, CLOSED], ids=["open", "closed"])
def test_next_during_the_item_before_a_last_branch_runs_it(fppd, clock):
    """The same while the item before the Branch plays: Next goes on to the
    Branch, which starts the playlist over before 22:00 and ends it after."""
    play(fppd, [step(1), pause(60), until_closing()], gap=500, clock=clock)
    wait_in_pause(fppd, "1")
    fppd.wait_for(lambda: not in_the_gap(fppd), what="the pause item to start")
    fppd.command("Next Playlist Item")
    if clock == OPEN:
        wait_trace(fppd, "11")
    else:
        ends(fppd)
        assert trace(fppd) == "1"
