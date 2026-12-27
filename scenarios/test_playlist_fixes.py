"""Playlist fixes from 10.1 and 10.2: a repeating sequence+media playlist's
second pass, Time branch windows that cross midnight or the hour, playlist
commands given no playlist name, Set Playlist Repeat on an idle player and
the plugin playlist callbacks.

The branch and command scenarios use test_playlist_entries' trace: each step
appends a digit to the user variable "trace", so the order fppd ran them in
is read back from /variables.
"""

import time
import urllib.error

import pytest

from ddp import DdpReceiver
from show import CHANNELS, playlist as show_playlist
from test_playlist_entries import TRACE, branch, playlist, run, status, step, trace
from test_playlist_media import both, song
from test_plugin_scripts import playlist_actions, plugin


def test_repeating_song_plays_every_pass(fppd, audio):
    """A repeating playlist of one 2 s sequence+media entry plays its lights
    on every pass, not just the first.

    Regression: 2f31d5619. Since the sequence of a song entry is started once
    its media is audible, a repeat reused the entry with its sequence still
    marked started and finished from the pass before: the entry ended about
    11 ms after its media started, and the playlist ran through its entries
    endlessly without playing anything again. An entry with a media offset
    (as here) never started its sequence again: IsStarted() stayed true.

    Also covers 331fe6e9e: starting a media entry held the entry's media
    lock across the plugin media callback, which reads the entry's config
    under the same lock, and the playlist thread deadlocked on itself.
    """
    index = {f: i for i, f in enumerate(song(fppd, 2))}
    # With a media offset the sequence is started from Process() once the
    # offset has passed; here the media is audible at once on every pass (the
    # output stream persists), so the hold-for-audio start never waits.
    fppd.settings(globalMediaOffset="200")
    fppd.write("playlists/Song.json", show_playlist("Song", [both("Song.fseq", "Song.wav")],
                                                    repeat=1))
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        began = time.monotonic()
        fppd.command("Start Playlist", "Song", "true", "false")
        time.sleep(13)
        got = [index.get(f, -1) for _, f in rx.snapshot(began)]
    fppd.command("Stop Now")
    # A pass is a run of frames up into the 30s (of 40) and back down to the
    # first few: count the falls.
    passes, high = 0, False
    for i in got:
        if i >= 30:
            high = True
        elif high and 0 <= i <= 5:
            passes += 1
            high = False
    assert passes >= 3, (f"{passes} wraps in 13 s of a repeating 2 s song; "
                         f"highest frame seen {max(got, default=None)}")


def time_branch(**window):
    """Rows: 1 step 1, 2 the branch, 3 step 9, 4 step 2, 5 Stop Now, 6 step 3
    -- the true path traces "12", the false path "13"."""
    stop = {"type": "command", "enabled": 1, "playOnce": 0, "command": "Stop Now", "args": []}
    return playlist("P", main=[
        step(1),
        branch("Time", true_type="Index", false_type="Index",
               trueNextSection="main", trueNextItem=4,
               falseNextSection="main", falseNextItem=6, **window),
        step(9), step(2), stop, step(3)])


def any_hour(start_min, end_min, end_hour=-1):
    """The deprecated compInfo form of a Time window: hour -1 is "any hour"."""
    return {"compInfo": {"startHour": -1, "startMinute": start_min, "startSecond": 0,
                         "endHour": end_hour, "endMinute": end_min, "endSecond": 0}}


@pytest.mark.parametrize("window, now, expect", [
    # 22:00-02:00 runs past midnight (d8ffe6706)
    ({"startTime": "22:00:00", "endTime": "02:00:00"}, "23:30:00", "12"),
    ({"startTime": "22:00:00", "endTime": "02:00:00"}, "01:00:00", "12"),
    ({"startTime": "22:00:00", "endTime": "02:00:00"}, "03:00:00", "13"),
    # :50 to :10 of any hour runs past the top of the hour (611f81cd5)
    (any_hour(50, 10), "14:05:00", "12"),
    (any_hour(50, 10), "14:30:00", "13"),
    # any-hour start, fixed 02:00 end: true until 02:00 (611f81cd5)
    (any_hour(0, 0, end_hour=2), "01:30:00", "12"),
    (any_hour(0, 0, end_hour=2), "02:30:00", "13"),
], ids=["past-midnight-late", "past-midnight-early", "past-midnight-outside",
        "past-the-hour-inside", "past-the-hour-outside", "end-only-inside", "end-only-outside"])
def test_time_branch_window(fppd, window, now, expect):
    """A Time branch whose window wraps -- past midnight, or past the top of
    the hour for an any-hour window -- is true inside it, and a window with
    only an end time is true before that end.

    Regression: d8ffe6706 (past midnight) and 611f81cd5 (past the hour, end
    only). No time is both at or after 22:00 and before 02:00, so such a
    branch always took the false path; the any-hour :50-:10 window had the
    same problem, and an end-only window's test repeated the start-time
    check and fell through to the minutes-only comparison.
    """
    fppd.write("playlists/P.json", time_branch(**window))
    fppd.start(fake_time=f"2027-03-10 {now}")
    assert run(fppd, "P") == expect


def test_branch_warning_expires(fppd):
    """A branch with an unreadable start time raises a warning that goes
    away by itself about a minute later.

    Regression: d8ffe6706. The branch warnings were raised with no timeout,
    so the banner stayed until fppd restarted, even after the playlist was
    fixed and saved.
    """
    fppd.write("playlists/P.json", time_branch(startTime="bogus", endTime="02:00:00"))
    fppd.start()
    run(fppd, "P")

    def flagged():
        return any("invalid start time" in w for w in status(fppd).get("warnings", []))
    fppd.wait_for(flagged, timeout=10, what="the invalid start time warning")
    fppd.wait_for(lambda: not flagged(), timeout=90, interval=1,
                  what="the branch warning to expire")


@pytest.mark.parametrize("command, args", [
    ("Start Playlist At Item", ["", "1", "false", "false", "false"]),
    ("Start Playlist", ["", "false", "false"]),
    ("Toggle Playlist", ["", "false"]),
    ("Start Playlist At Random Item", ["", "false", "false"]),
    ("Insert Playlist After Current", ["", "-1", "-1", "false"]),
    ("Insert Playlist Immediate", ["", "0", "0", "false"]),
    ("Insert Random Item From Playlist", ["", "false"]),
])
def test_playlist_command_without_a_name_is_an_error(fppd, command, args):
    """A playlist command whose playlist name is empty (the UI posting with
    nothing selected, a variable that resolved to nothing) is refused with
    an error, and the player stays idle.

    Regression: ce6ed3107 (#2944). Only a missing argument was refused; an
    explicit "" reached the command, and "Start Playlist At Item" matched it
    to the equally empty name of the playlist the scheduler wanted, deferred
    to the scheduler, started nothing and answered success -- so the UI said
    "Playlist Started" with the player sitting idle.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1)]))
    fppd.start()
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command(command, *args)
    assert e.value.code >= 400, e.value.code
    assert "playlist name" in e.value.body, e.value.body
    time.sleep(1)
    assert status(fppd).get("status_name") == "idle", status(fppd)
    assert "no playlist name was given" in fppd.log()


def test_set_playlist_repeat_while_idle_is_refused(fppd):
    """Set Playlist Repeat with no playlist running is an error and changes
    nothing: the next Start Playlist still uses its own repeat flag. While a
    playlist runs it changes the status's repeat_mode at once.

    Feature: 483874dd5 (the command; test_playlist_commands drives it on a
    running playlist)."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), {
        "type": "pause", "enabled": 1, "playOnce": 0, "duration": 2}]))
    fppd.start()
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command("Set Playlist Repeat", "true")
    assert "No playlist is running" in e.value.body, e.value.body
    assert run(fppd, "P", timeout=15) == "1", "a refused repeat carried into the next start"
    fppd.command("Start Playlist", "P", "false", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the playlist")
    assert int(status(fppd).get("repeat_mode", -1)) == 0
    fppd.command("Set Playlist Repeat", "true")
    assert int(status(fppd).get("repeat_mode", -1)) == 1, status(fppd)
    fppd.command("Stop Now")


def test_playlist_callbacks_start_playing_and_stop(fppd):
    """A one-entry playlist tells plugins "start" and then "playing" for its
    entry, and after "stop" nothing more.

    Regression: 00b23cca5. "playing" was sent as each later item began, never
    for the first, so a plugin waiting for it never heard it on a one-entry
    playlist; and every playlist ended with "stop" followed at once by a
    "playing" for the reset section, so a plugin powering hardware up on
    "playing" turned it back on when the show ended. (The "start" half --
    the callback said "playing" for a fresh start -- is pinned by
    test_plugin_scripts' lifecycle test.)
    """
    d = plugin(fppd)
    fppd.write("playlists/P.json", show_playlist("P", [{
        "type": "pause", "enabled": 1, "playOnce": 0, "duration": 1}]))
    fppd.start()
    fppd.command("Start Playlist", "P", "false", "false")
    fppd.wait_for(lambda: "stop" in playlist_actions(d), timeout=20,
                  what="the playlist's stop event")
    time.sleep(2)
    acts = [a for a in playlist_actions(d) if a in ("start", "playing", "stop")]
    assert acts == ["start", "playing", "stop"], playlist_actions(d)


@pytest.mark.parametrize("command", ["Insert Playlist After Current", "Insert Playlist Immediate"])
def test_an_insert_with_no_start_item_and_end_item_1_plays_the_first_item_not_a_random_one(fppd, command):
    """Insert Playlist (After Current or Immediate) of a six step playlist
    with the start item left at -1 and the end item 1 plays just its first
    step, every time.

    Regression: 450793cae. The 1-based start and end items became 0-based by
    taking one off, so a start of -1 ("from the top") became -2, which with
    an end of 0 is fppd's code for "play one random item": the insert played
    any one of the steps, the first only one time in six.
    """
    # no lead-in: the start and end items count every entry, trace reset and all
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(d) for d in range(1, 7)], "leadOut": []})
    fppd.start()
    seen = []
    for _ in range(8):
        fppd.command("Set Variable", TRACE, "Value", "0")
        fppd.command(command, "Q", "-1", "1", "false")
        fppd.wait_for(lambda: trace(fppd) and status(fppd).get("status_name") == "idle", timeout=10,
                      interval=0.1, what="the inserted playlist to play and finish")
        seen.append(trace(fppd))
    assert seen == ["1"] * 8, f"steps the inserts played: {seen}"


# --- branches: where they land -----------------------------------------------


def jump(kind="Index", **kw):
    """A branch that is always true (a Loop test for every pass)."""
    return branch("Loop", true_type=kind, iterationStart=1, iterationCount=1, **kw)


@pytest.mark.parametrize("to, expect", [
    # rows of the lead-out: 4, 5, 6
    (dict(trueNextSection="leadOut", trueNextItem=2), "156"),
    (dict(trueNextSection="leadOut", trueNextItem=4), "1456"),
    (dict(trueNextSection="leadOut", trueNextItem=0), "1456"),
    # no section: rows of the branch's own, the main one
    (dict(trueNextItem=4), "13456"),
    (dict(trueNextItem=5), "1456"),
    (dict(trueNextItem=0), "123456"),
    (dict(kind="Offset", trueNextItem=2), "13456"),
    (dict(kind="Offset", trueNextItem=3), "1456"),
], ids=["lead-out row 2", "lead-out past its end", "lead-out row 0", "own row 4", "own row past the end",
        "own row 0", "offset 2", "offset past the end"])
def test_branch_out_of_the_main_section_or_past_its_end(fppd, to, expect):
    """A branch in the main section (rows: step 1, the branch, step 2, step 3)
    to a row of the lead-out (steps 4, 5, 6) carries on from that row, or from
    the lead-out's first when it has no such row. One to a row or by an offset
    past the end of its own section ends the section, and row 0 is no jump.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), jump(**to), step(2), step(3)],
                                            lead_out=[step(4), step(5), step(6)]))
    fppd.start()
    assert run(fppd, "P") == expect


@pytest.mark.parametrize("to, expect", [
    (dict(trueNextSection="leadIn", trueNextItem=5), "13456"),
    (dict(trueNextSection="main", trueNextItem=2), "156"),
    (dict(trueNextSection="leadOut", trueNextItem=1), "16"),
], ids=["lead-in", "main", "lead-out"])
def test_branch_from_the_lead_in(fppd, to, expect):
    """A branch in the lead-in (rows: the trace's reset, step 1, the branch,
    step 2, step 3) jumps on within the lead-in, or to a row of the main
    section (steps 4, 5) or of the lead-out (step 6), and what follows that
    row plays.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", playlist("P", lead_in=[step(1), jump(**to), step(2), step(3)],
                                            main=[step(4), step(5)], lead_out=[step(6)]))
    fppd.start()
    assert run(fppd, "P") == expect


@pytest.mark.parametrize("to, again", [
    (dict(trueNextSection="leadIn", trueNextItem=3), "23"),
    (dict(trueNextSection="leadIn", trueNextItem=9), "123"),
    (dict(trueNextSection="main", trueNextItem=9), "3"),
    (dict(kind="Offset", trueNextItem=-9), "3"),
    (dict(kind="Offset", trueNextItem=-1), ""),
], ids=["lead-in row 3", "lead-in past its end", "main past its end", "offset before the start",
        "offset to the pause"])
def test_branch_back(fppd, to, again):
    """A branch back, from the main section (step 3, a 1 s pause, the branch,
    step 9), plays on from the row it names in the lead-in (the trace's reset,
    steps 1 and 2) or its own section. A row past the end, or an offset to
    before the start, means the section's first row.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", playlist("P", lead_in=[step(1), step(2)], main=[
        step(3), {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 1}, jump(**to), step(9)]))
    fppd.start()
    fppd.command("Start Playlist", "P", "false", "false")
    seen = [""]

    def follow():
        t = trace(fppd)
        if t and t != seen[-1]:
            seen.append(t)
        return time.monotonic() > until
    until = time.monotonic() + 3.6
    fppd.wait_for(follow, timeout=10, interval=0.02, what="three passes of the branch")
    assert status(fppd).get("status_name") == "playing", status(fppd)
    fppd.command("Stop Now")
    final = trace(fppd)
    # Row 1 of the lead-in is the reset, so that pass starts the trace over.
    if to.get("trueNextSection") == "leadIn" and to["trueNextItem"] == 9:
        assert final == "123" and seen.count("123") >= 3, seen
    elif again:
        passes = (len(final) - 3) // len(again)
        assert passes >= 2 and final == "123" + again * passes, final
    else:
        assert final == "123", final


@pytest.mark.parametrize("entry, expect", [
    (jump(trueNextSection="main", trueNextItem="4"), "13"),
    (dict(jump(trueNextSection="main", trueNextItem=4), trueNextBranchType="Row"), "13"),
    ({"type": "branch", "enabled": 1, "playOnce": 0, "branchType": "Loop", "iterationStart": 1,
      "iterationCount": 1, "trueNextBranchType": "Index", "falseNextBranchType": "None",
      "trueNextSection": "main", "trueNextItem": 4}, "13"),
    (branch("Moon", true_type="None", false_type="Index", falseNextSection="main", falseNextItem=4), "13"),
    (branch("MQTT", true_type="None", false_type="Index", falseNextSection="main", falseNextItem=4), "13"),
    (branch("Loop", false_type="Playlist", falseBranchPlaylist="Other", iterationStart=9), "1523"),
    (dict(jump(trueNextSection="main", trueNextItem=4), enabled=0), "123"),
], ids=["row as text", "unknown destination type", "old test key", "unknown test", "no MQTT broker",
        "false side playlist", "disabled"])
def test_branch_fields(fppd, entry, expect):
    """Rows: step 1, the branch, step 2, step 3; the playlist Other is step 5.
    A row number written as text counts, a destination of an unknown type is
    a row, "branchType" is the test's old name, a test fppd doesn't know (or an
    MQTT one with no broker set up) is false, the false side can be a playlist
    too, and a disabled branch jumps nowhere.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/Other.json", show_playlist("Other", [step(5)]))
    fppd.write("playlists/P.json", playlist("P", main=[step(1), entry, step(2), step(3)]))
    fppd.start()
    assert run(fppd, "P") == expect


@pytest.mark.parametrize("window, now, expect", [
    # a start only, 18:00 (an hour of -1 is "any")
    ({"compInfo": {"startHour": 18, "startMinute": 0, "startSecond": 0,
                   "endHour": -1, "endMinute": 0, "endSecond": 0}}, "18:30:00", "12"),
    ({"compInfo": {"startHour": 18, "startMinute": 0, "startSecond": 0,
                   "endHour": -1, "endMinute": 0, "endSecond": 0}}, "17:30:00", "13"),
    # :10 to :50 of any hour
    (any_hour(10, 50), "14:30:00", "12"),
    (any_hour(10, 50), "14:55:00", "13"),
    # an unreadable end is midnight
    ({"startTime": "18:00:00", "endTime": "late"}, "18:30:00", "12"),
    ({"startTime": "18:00:00", "endTime": "late"}, "17:30:00", "13"),
], ids=["start-only-inside", "start-only-outside", "within-the-hour-inside", "within-the-hour-outside",
        "bad-end-inside", "bad-end-outside"])
def test_time_branch_with_an_open_or_unreadable_side(fppd, window, now, expect):
    """A Time branch with only a start is true from then to midnight, one for
    any hour is true between its minutes, and one whose end can't be read
    says so in a warning and is true from its start to midnight.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", time_branch(**window))
    fppd.start(fake_time=f"2027-03-10 {now}")
    assert run(fppd, "P") == expect
    warned = any("invalid end time 'late'" in w for w in status(fppd).get("warnings", []))
    assert warned == ("endTime" in window), status(fppd).get("warnings")
