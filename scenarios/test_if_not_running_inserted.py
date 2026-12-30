"""If Not Running on a playlist that waits under one inserted into it: it is
running, so nothing is started or inserted. Five playlist commands
take the option.

Entries append digits to a trace (see test_playlist_entries.py). Only the
Outer playlist's lead-in resets it.
"""

import pytest

from test_playlist_commands import start, status_name, wait_idle, wait_in_pause
from test_playlist_entries import pause, playlist, status, step, trace

AFTER_CURRENT = "Insert Playlist After Current"
IMMEDIATE = "Insert Playlist Immediate"

STARTS = ["Start Playlist", "Start Playlist At Item", "Start Playlist At Random Item"]
INSERTS = [IMMEDIATE, AFTER_CURRENT]

# What Outer and Inner run from step 7 on when nothing disturbs them.
THE_REST = "89" + "23"


def send(fppd, command, name, if_not_running="true"):
    options = {"Start Playlist": ["false"],
               "Start Playlist At Item": ["1", "false"],
               "Start Playlist At Random Item": ["false"],
               IMMEDIATE: ["-1", "-1"],
               AFTER_CURRENT: ["-1", "-1"]}[command]
    fppd.command(command, name, *options, if_not_running)


def inserted(name, main, lead_out=()):
    return {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": list(main),
            "leadOut": list(lead_out)}


def running(fppd):
    """The playlists that run, the one that plays last."""
    s = status(fppd)
    return (s.get("breadcrumbs") or []) + [s.get("current_playlist", {}).get("playlist")]


def wait_running(fppd, *names):
    fppd.wait_for(lambda: running(fppd) == list(names), timeout=10, interval=0.05,
                  what=f"{names} to run")


def inner_in_outer(fppd, insert=IMMEDIATE):
    """Start Outer, insert Inner in its 2 s pause, and wait for Inner's own."""
    fppd.write("playlists/Outer.json", playlist("Outer", main=[step(1), pause(2), step(2)], lead_out=[step(3)]))
    fppd.write("playlists/Inner.json", inserted("Inner", [step(7), pause(2), step(8)], [step(9)]))
    fppd.start()
    start(fppd, "Outer")
    wait_in_pause(fppd, "1")
    fppd.command(insert, "Inner", "-1", "-1", "false")
    wait_in_pause(fppd, "17")
    assert running(fppd) == ["Outer", "Inner"]


@pytest.mark.parametrize("command", STARTS + INSERTS)
@pytest.mark.parametrize("insert", INSERTS)
def test_the_outer_playlist_is_running(fppd, insert, command):
    """With If Not Running the command does nothing for the inserted playlist,
    nor for the outer one: both play to their ends.

    Regression, the outer one: ab7820357. It was started again, or inserted on
    top of itself."""
    inner_in_outer(fppd, insert)
    send(fppd, command, "Inner")
    send(fppd, command, "Outer")
    wait_idle(fppd)
    assert trace(fppd) == "17" + THE_REST


@pytest.mark.parametrize("command", STARTS + INSERTS)
def test_two_playlists_inserted(fppd, command):
    """Third is inserted into Inner, which was inserted into Outer. With If
    Not Running the command does nothing for any of the three.

    Regression, Inner and Outer: ab7820357."""
    fppd.write("playlists/Third.json", inserted("Third", [step(5), pause(2), step(6)]))
    inner_in_outer(fppd)
    fppd.command(IMMEDIATE, "Third", "-1", "-1", "false")
    wait_in_pause(fppd, "175")
    assert running(fppd) == ["Outer", "Inner", "Third"]
    for name in ("Third", "Inner", "Outer"):
        send(fppd, command, name)
    wait_idle(fppd)
    assert trace(fppd) == "1756" + THE_REST


def test_from_an_entry_of_the_inserted_playlist(fppd):
    """The inserted playlist itself has a Start Playlist entry for the outer
    one, with If Not Running: it does nothing there either.

    Regression: ab7820357."""
    entry = {"type": "command", "enabled": 1, "playOnce": 0, "command": "Start Playlist",
             "args": ["Outer", "false", "true"]}
    fppd.write("playlists/Outer.json", playlist("Outer", main=[step(1), pause(2), step(2)], lead_out=[step(3)]))
    fppd.write("playlists/Inner.json", inserted("Inner", [step(7), entry, step(8)], [step(9)]))
    fppd.start()
    start(fppd, "Outer")
    wait_in_pause(fppd, "1")
    fppd.command(IMMEDIATE, "Inner", "-1", "-1", "false")
    wait_idle(fppd)
    assert trace(fppd) == "17" + THE_REST


def test_while_the_playlists_stop_gracefully(fppd):
    """The outer playlist is still running after Stop Gracefully: with If Not
    Running it isn't started again, and both play their lead-outs and end.

    Regression: ab7820357."""
    inner_in_outer(fppd)
    fppd.command("Stop Gracefully", "false")
    fppd.wait_for(lambda: status_name(fppd) == "stopping gracefully", what="the graceful stop")
    send(fppd, "Start Playlist", "Outer")
    wait_idle(fppd)
    assert trace(fppd) == "1793"


@pytest.mark.parametrize("command", STARTS + INSERTS)
def test_what_is_not_running_is_started_or_inserted(fppd, command):
    """With If Not Running a playlist that isn't running is started or
    inserted: another one while Inner plays in Outer, Inner once it has been
    stopped and Outer goes on, and Outer once nothing plays.

    Not a red check: it guards what must stay."""
    inserts = command in INSERTS
    fppd.write("playlists/Other.json", inserted("Other", [step(4), pause(60)]))
    inner_in_outer(fppd)
    send(fppd, command, "Other")
    wait_running(fppd, *(["Outer", "Inner", "Other"] if inserts else ["Other"]))

    stop_all(fppd)
    fppd.write("playlists/Outer.json", playlist("Outer", main=[pause(3), pause(60)]))
    fppd.write("playlists/Inner.json", inserted("Inner", [pause(60)]))
    send(fppd, command, "Outer")
    wait_running(fppd, "Outer")
    fppd.command(IMMEDIATE, "Inner", "-1", "-1", "false")
    wait_running(fppd, "Outer", "Inner")
    fppd.command("Stop Now")
    wait_running(fppd, "Outer")
    send(fppd, command, "Inner")
    wait_running(fppd, *(["Outer", "Inner"] if inserts else ["Inner"]))


def stop_all(fppd):
    """Stop Now ends one level at a time."""
    for _ in range(3):
        if status_name(fppd) != "idle":
            fppd.command("Stop Now")
    wait_idle(fppd)


@pytest.mark.parametrize("command", STARTS + INSERTS)
def test_without_the_option(fppd, command):
    """Without If Not Running the outer playlist is started again, or
    inserted once more, while Inner plays in it.

    Not a red check: it guards what must stay."""
    inner_in_outer(fppd)
    send(fppd, command, "Outer", "false")
    wait_running(fppd, *(["Outer", "Inner", "Outer"] if command in INSERTS else ["Outer"]))
