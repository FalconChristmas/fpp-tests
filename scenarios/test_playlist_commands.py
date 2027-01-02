"""Playlist control commands: Start Playlist At Item, Insert Playlist After
Current / Immediate, Pause / Resume, Next / Prev Playlist Item, Toggle
Playlist and Set Playlist Repeat.

Entries append digits to a trace (see test_playlist_entries.py) and pause
entries give each command a window to land in, so the order things ran in
-- and roughly when -- is read back from /variables.
"""

import contextlib
import time

import pytest

from test_playlist_entries import TRACE, branch, pause, playlist, status, step, trace


def start(fppd, name, repeat=False):
    fppd.command("Start Playlist", name, "true" if repeat else "false", "false")


def status_name(fppd):
    return status(fppd).get("status_name")


def wait_trace(fppd, want, timeout=10):
    return fppd.wait_for(lambda: trace(fppd) == want, timeout=timeout, interval=0.05,
                         what=f"the trace to be {want!r}")


def wait_idle(fppd, timeout=15):
    fppd.wait_for(lambda: status_name(fppd) == "idle", timeout=timeout, interval=0.1,
                  what="the player to go idle")


def test_start_at_item_then_repeat_plays_the_whole_playlist(fppd):
    """Start Playlist At Item with repeat plays from that item to the end,
    and the next pass plays the whole main section again.

    Regression: 4925edb07. Starting part-way in trimmed the entries before
    the start item out of the loaded playlist, so every repeat played only
    3 and 4.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2), step(3), step(4)],
                                            loop_count=2))
    fppd.start()
    # Starting at an item skips the lead-in, which is what resets the trace.
    # Items are numbered across the whole playlist as the editor numbers its
    # rows: 1 is the lead-in's reset, so step 3 is item 4.
    fppd.command("Set Variable", "trace", "Value", "0")
    fppd.command("Start Playlist At Item", "P", "4", "true", "false")
    wait_idle(fppd)
    assert trace(fppd) == "34" "1234"


def test_start_at_item_keeps_every_entry(fppd):
    """Start Playlist At Item starts at that item with the whole playlist
    loaded: status counts every entry and numbers the current one as the
    playlist file does.

    Regression: 1bd28aebb. The entries before the start item were trimmed
    out of the loaded playlist, so status showed 1 entry of 5 and called
    the pause item 1.
    """
    # Item 5 is the pause: the lead-in's reset is item 1.
    fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2), step(3), pause(30)]))
    fppd.start()
    fppd.command("Start Playlist At Item", "P", "5", "false", "false")
    fppd.wait_for(lambda: status_name(fppd) == "playing", what="the playlist to start")
    cur = status(fppd)["current_playlist"]
    assert (cur["count"], cur["index"]) == ("5", "5"), cur
    assert trace(fppd) is None, "entries before the start item ran"
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_start_at_item_with_only_a_name_starts_at_the_top(fppd):
    """Start Playlist At Item given only the playlist name (as an older
    caller or a hand-made preset sends it) starts the playlist from item 1.

    Regression: 73edb54c5. The command read its item argument without
    checking it was there, past the end of the argument list: ASan reports a
    heap-buffer-overflow, and a plain build crashed or started at whatever
    the stray read gave."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2)]))
    fppd.start()
    fppd.command("Start Playlist At Item", "P")
    wait_trace(fppd, "12")
    wait_idle(fppd)


def test_start_at_item_of_a_random_playlist(fppd):
    """Start Playlist At Item on a random playlist plays that item first,
    then every other main entry in a shuffle: in a shuffled playlist an
    item's row says nothing about which of the others have played.

    Regression: 1bd28aebb. Before it the start item was trimmed down to the
    entries after it and those shuffled, so the requested item rarely
    played first and the earlier ones never played.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(d) for d in range(1, 6)], random=1))
    fppd.start()
    # Starting at an item skips the lead-in's reset.  Five runs, so a
    # shuffle that merely happened to put 3 first can't pass alone.
    for _ in range(5):
        fppd.command("Set Variable", "trace", "Value", "0")
        fppd.command("Start Playlist At Item", "P", "4", "false", "false")
        wait_idle(fppd)
        t = trace(fppd)
        assert t and t[0] == "3" and sorted(t) == list("12345"), t


@pytest.mark.parametrize("mode", [1, 2])
@pytest.mark.parametrize("command", ["Start Playlist", "Start Playlist At Random Item"])
def test_start_at_random_item_of_a_random_playlist(fppd, command, mode):
    """Start Playlist At Random Item on a playlist with Randomize on (1 once,
    2 on every loop) plays every main entry once in a shuffled order, as
    Start Playlist does.

    Regression: 7d6c809ad4. It only picked a random item to start at: the
    playlist went on from there in the order of the file, and the items
    before that one never played.
    """
    fppd.write("playlists/P.json", {**playlist("P", main=[step(d) for d in range(1, 7)], random=mode),
                                    "leadIn": []})
    fppd.start()
    got = []
    # Eight runs, so a shuffle that merely came out in file order can't fail it.
    for _ in range(8):
        fppd.command("Set Variable", "trace", "Value", "0")
        fppd.command(command, "P", "false")
        wait_idle(fppd)
        got.append(trace(fppd))
    in_file_order = [t for t in got if list(t) == sorted(t)]
    left_out = [t for t in got if sorted(t) != list("123456")]
    assert not left_out and len(in_file_order) < len(got), \
        f"played {got}: {len(left_out)} of {len(got)} runs left entries out, {len(in_file_order)} went in file order"


def test_start_at_random_item_plays_on_from_there(fppd):
    """Without Randomize the playlist plays on from the random item in the
    order of the file. The control for the test above: 7d6c809ad4 leaves
    this as it was."""
    fppd.write("playlists/P.json", {**playlist("P", main=[step(d) for d in range(1, 7)]), "leadIn": []})
    fppd.start()
    got = []
    for _ in range(8):
        fppd.command("Set Variable", "trace", "Value", "0")
        fppd.command("Start Playlist At Random Item", "P", "false")
        wait_idle(fppd)
        got.append(trace(fppd))
    assert all(t and "123456".endswith(t) for t in got) and len(set(got)) > 1, got


def test_start_at_item_of_the_playing_random_playlist(fppd):
    """Start Playlist At Item row 4 (step 3) on the random playlist that is
    playing, five times over: step 3 is what plays next each time.

    Regression: 93ed185e2. Starting at an item of the playlist already
    playing takes the jump fast path, which mapped the row to a position in
    load order and then started whatever sat at that index of the shuffled
    main playlist, so the requested entry played one time in N.
    """
    # rows: 1 the lead-in's reset, 2-6 steps 1-5, 7 a long pause
    fppd.write("playlists/P.json", playlist("P", main=[step(d) for d in range(1, 6)] + [pause(60)],
                                            random=1))
    fppd.start()
    got = []
    for _ in range(5):
        start(fppd, "P")
        fppd.wait_for(lambda: status_name(fppd) == "playing"
                      and status(fppd).get("current_playlist", {}).get("type") == "pause",
                      timeout=10, what="P's pause")
        fppd.command("Set Variable", "trace", "Value", "0")
        fppd.command("Start Playlist At Item", "P", "4", "false", "false")
        try:
            fppd.wait_for(lambda: trace(fppd), timeout=3, what="an entry to run")
            got.append(trace(fppd)[0])
        except TimeoutError:
            got.append("the pause")
        fppd.command("Stop Now")
        wait_idle(fppd)
    assert got == ["3"] * 5, f"first entry run after Start At Item row 4, each time: {got}"


@pytest.mark.parametrize("command", ["Insert Playlist Immediate", "Insert Playlist After Current"])
def test_insert_one_item_plays_only_that_item(fppd, command):
    """An insert whose start and end item are the same plays just that entry
    of the inserted playlist, then carries on with the first one.  This is
    how Remote Falcon plays a requested song; the start-part-way change in
    1bd28aebb must leave it alone.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), step(8), step(9)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command(command, "Q", "2", "2", "false")
    wait_idle(fppd)
    # Immediate plays item 2 inside P's pause, After Current after it; either
    # way before P's last entry.  A 7 or 9 would mean more of Q played.
    assert trace(fppd) == "182", trace(fppd)


def test_insert_one_lead_in_item_plays_that_item(fppd):
    """An insert of item 2 of a playlist whose first two items are its lead-in
    plays the second lead-in item, not the first."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [step(7), step(8)],
                                    "mainPlaylist": [step(9)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist Immediate", "Q", "2", "2", "false")
    wait_idle(fppd)
    assert trace(fppd) == "182", trace(fppd)


@pytest.mark.parametrize("command", ["Insert Playlist Immediate", "Insert Playlist After Current"])
@pytest.mark.parametrize("first, last, want", [
    pytest.param("-1", "-1", "3459", id="whole_playlist"),
    pytest.param("2", "2", "9", id="item_2_a_plain_entry"),
    pytest.param("1", "1", "345", id="item_1_the_sub_playlist"),
    pytest.param("1", "2", "3459", id="items_1_to_2"),
])
def test_insert_a_range_with_a_sub_playlist(fppd, command, first, last, want):
    """Item 1 of Q is the playlist S with three entries, item 2 a plain
    entry. The items are counted as the editor shows them, so item 1 is all
    of S.

    Regression: ff1113abbf. The end item's number was compared with the
    position among the loaded entries, of which S has three: item 1 played
    only S's first entry, and items 1 to 2 its first two and not item 2.
    """
    fppd.write("playlists/S.json", {"name": "S", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(3), step(4), step(5)], "leadOut": []})
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [{"type": "playlist", "enabled": 1, "playOnce": 0,
                                                      "name": "S"}, step(9)], "leadOut": []})
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(3), step(2)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command(command, "Q", first, last, "false")
    wait_idle(fppd)
    assert trace(fppd) == "1" + want + "2"


@pytest.mark.parametrize("last, want", [("3", "132"), ("4", "133"), ("99", "133")],
                         ids=["the_branch", "an_empty_sub_playlist_behind_it", "past_the_last_item"])
def test_insert_a_range_that_ends_in_a_branch(fppd, last, want):
    """Q's item 3 is a Branch back to item 1, and item 4 a playlist with
    nothing in it. An insert that ends at the Branch plays Q once. One that
    ends at item 4, or at an item Q doesn't have, never comes to its end
    item, so the Branch is followed, as without an end item.

    Regression: af37ecd4c3, and c6bbf29620 for the empty item. Since
    ff1113abbf the insert ended at the last loaded entry, also if that was
    not the end item: Q played once.
    """
    fppd.write("playlists/S.json", {"name": "S", "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": [],
                                    "leadOut": []})
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": [
        step(3), pause(1), branch("Loop", true_type="Index", trueNextSection="main", trueNextItem=1,
                                  iterationStart=1, iterationCount=1),
        {"type": "playlist", "enabled": 1, "playOnce": 0, "name": "S"}], "leadOut": []})
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2), pause(2)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist After Current", "Q", "1", last, "false")
    wait_trace(fppd, "13")
    wait_trace(fppd, want)
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_insert_after_current(fppd):
    """Insert Playlist After Current waits for the current entry (a pause)
    to finish, plays the inserted playlist, then carries on."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.write("playlists/Q.json", playlist("Q", main=[step(7), step(8)]))
    fppd.start()
    start(fppd, "P")
    # Not just the trace: inserted while step 1 is still current, Q rightly
    # plays after step 1, ahead of the pause.
    wait_in_pause(fppd, "1")
    t0 = time.monotonic()
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    time.sleep(1)
    assert trace(fppd) == "1", "the inserted playlist ran before the current entry finished"
    wait_idle(fppd)
    # Q's lead-in resets the trace, then 7 8; then P's last entry
    assert trace(fppd) == "782", trace(fppd)
    assert time.monotonic() - t0 >= 1.0


def test_insert_after_current_of_a_bare_sequence_warns_nothing(fppd):
    """Insert Playlist After Current takes a bare .fseq, as Start Playlist
    does, and plays a playlist made for it on the fly.  The head start for
    an insert (preparing its first media before the current entry ends) read
    playlists/<name>.json for it regardless, found no Q.fseq.json, and raised
    "Could not load playlist" every time the insert ran -- an announcement
    inserted on a schedule kept the banner up all evening.

    Fixed by ce243a092 (Playlist::PrepareInsertedPlaylist() uses the playlist
    Load() makes for a bare name)."""
    import os

    from fseq import solid_frames, write_fseq
    write_fseq(os.path.join(fppd.media, "sequences", "Q.fseq"), solid_frames(40, 30, 9))  # 2 s
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(3), step(2)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist After Current", "Q.fseq", "-1", "-1", "false")
    # The prepare runs 1.5 s before the pause ends; Q then plays.
    fppd.wait_for(lambda: status(fppd).get("current_sequence") == "Q.fseq", timeout=10, interval=0.05,
                  what="the inserted sequence to play")
    wait_idle(fppd)
    assert trace(fppd) == "12", trace(fppd)
    warnings = fppd.get("/fppd/status").get("warnings", [])
    assert not [w for w in warnings if "Could not load playlist" in w], warnings


def test_insert_immediate_pauses_and_resumes(fppd):
    """Insert Playlist Immediate pauses the running playlist, plays the
    inserted one at once, then resumes the first where it was."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(30), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), step(8)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "1")
    fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false")
    wait_trace(fppd, "178", timeout=3)
    time.sleep(0.5)
    assert status_name(fppd) == "playing", "the first playlist did not resume after the insert"
    fppd.command("Next Playlist Item")
    wait_trace(fppd, "1782")
    wait_idle(fppd)


def test_graceful_stop_during_an_immediate_insert_ends(fppd):
    """Stop Gracefully while an "Insert Playlist Immediate" playlist runs
    finishes that playlist and leaves the player idle.

    Regression: 85300b6ab. The paused parent was never resumed or stopped:
    the player stayed in "stopping gracefully" forever, the scheduler skipped
    it, and Resume ignored it.
    """
    # A graceful stop lets each playlist finish its current entry: 2 s left of
    # Q's pause, then whatever is left of P's 4 s one.
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(4), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), pause(2), step(8)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "1")
    fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false")
    wait_trace(fppd, "17")
    fppd.command("Stop Gracefully")
    wait_idle(fppd, timeout=20)


def test_insert_that_inserts_itself_is_bounded(fppd):
    """A playlist whose entry inserts the same playlist immediately is cut
    off at a bounded depth, and fppd keeps answering.

    Coverage, not a red-before test for 83fba5958 (the insert depth cap):
    this passes on its parent too, where the earlier command nesting limit
    (19f8cec08) already stops the recursion. It keeps one of the two in
    place.
    """
    fppd.write("playlists/R.json", playlist("R", main=[
        step(1), {"type": "command", "enabled": 1, "playOnce": 0,
                  "command": "Insert Playlist Immediate", "args": ["R", "0", "0", "false"]}]))
    fppd.start()
    start(fppd, "R")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        fppd.get("/fppd/status", timeout=5)
        time.sleep(0.2)
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_pause_and_resume(fppd):
    """Pause Playlist holds the playlist (status "paused", nothing more
    runs); Resume Playlist carries on from there."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "1")
    time.sleep(0.5)  # into the pause entry (a pause between entries is ignored)
    fppd.command("Pause Playlist")
    fppd.wait_for(lambda: status_name(fppd) == "paused", what="status paused")
    time.sleep(3)  # longer than the pause entry
    assert trace(fppd) == "1", "the playlist went on while paused"
    fppd.command("Resume Playlist")
    wait_trace(fppd, "12", timeout=5)
    wait_idle(fppd)


def test_pause_does_not_start_a_waiting_insert_after_current(fppd):
    """Pause Playlist while an Insert Playlist After Current waits for the
    current sequence pauses that sequence; the inserted playlist plays once
    Resume Playlist has let the sequence finish.

    Regression: 9e79887fa (fpp#3264, #3270). Process() started a waiting
    insert whenever the current entry was paused, which is how Insert
    Playlist Immediate hands over, so the Pause started the inserted
    playlist at once.
    """
    import os

    from fseq import solid_frames, write_fseq
    from show import sequence_entry
    write_fseq(os.path.join(fppd.media, "sequences", "P.fseq"), solid_frames(80, 30, 9))  # 4 s
    fppd.write("playlists/P.json", playlist("P", main=[step(1), sequence_entry("P.fseq"), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    fppd.wait_for(lambda: status(fppd).get("current_sequence") == "P.fseq", timeout=10,
                  interval=0.05, what="P's sequence to play")
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    fppd.command("Pause Playlist")
    time.sleep(1)
    assert trace(fppd) == "1", f"Pause started the waiting insert: trace {trace(fppd)!r}"
    assert status_name(fppd) == "paused"
    fppd.command("Resume Playlist")
    wait_idle(fppd)
    assert trace(fppd) == "172", trace(fppd)


@pytest.mark.parametrize("then_after_current", [False, True], ids=["immediate", "replaced_by_after_current"])
def test_pause_does_not_start_an_immediate_insert_that_paused_nothing(fppd, then_after_current):
    """Insert Playlist Immediate in the global pause between two items has
    nothing to pause, so its playlist waits for the next item to end. Pause
    Playlist during that item holds it, and the insert plays once it has been
    resumed and has ended. The same when an Insert Playlist After Current
    replaces the waiting insert.

    Regression: 8fca86bb7. The insert was marked as one to start over a paused
    entry although nothing was paused for it, so the Pause started it.
    """
    fppd.write("playlists/P.json", playlist("P", main=[pause(1), pause(3), step(2)],
                                            globalPauseBetweenSequencesMS=2000))
    for name, digit in (("Q", 7), ("R", 8)):
        fppd.write(f"playlists/{name}.json", {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [],
                                               "mainPlaylist": [step(digit)], "leadOut": []})
    fppd.start()
    start(fppd, "P")

    def in_gap():
        s = status(fppd)
        return s.get("global_pause", {}).get("active") and s["current_playlist"]["index"] == "3"
    fppd.wait_for(in_gap, timeout=15, interval=0.05, what="the gap before P's second pause")
    fppd.command("Insert Playlist Immediate", "Q", "-1", "-1", "false")
    if then_after_current:
        fppd.command("Insert Playlist After Current", "R", "-1", "-1", "false")
    assert in_gap(), "the gap ended before the insert was in"
    fppd.wait_for(lambda: not status(fppd).get("global_pause", {}).get("active"), timeout=10,
                  interval=0.05, what="P's second pause to start")
    time.sleep(0.3)
    fppd.command("Pause Playlist")
    time.sleep(1)
    assert trace(fppd) == "", f"Pause started the waiting insert: trace {trace(fppd)!r}"
    assert status_name(fppd) == "paused"
    fppd.command("Resume Playlist")
    wait_idle(fppd)
    assert trace(fppd) == ("82" if then_after_current else "72"), trace(fppd)


def test_pausing_twice_keeps_the_time_left(fppd):
    """Pause Playlist sent again to a playlist held for longer than its
    pause entry had left changes nothing: once resumed, the entry still
    waits out the rest of its time.

    Regression: 78cd11816. The second Pause worked out the time left again,
    from an end time that had passed while the playlist was held, so the
    entry ended as soon as it was resumed.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(4), step(2)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Pause Playlist")
    time.sleep(5)
    fppd.command("Pause Playlist")
    fppd.command("Resume Playlist")
    time.sleep(1.5)
    assert trace(fppd) == "1", "the pause entry lost the time it had left"
    wait_idle(fppd)
    assert trace(fppd) == "12", trace(fppd)


@pytest.mark.parametrize("command", ["Insert Playlist After Current", "Insert Playlist Immediate"])
def test_insert_from_an_inserted_playlists_first_entry_plays(fppd, command):
    """A command entry that inserts C, first in an inserted playlist B, has
    C played after that entry: then the rest of B, then the rest of A.

    Regression: bec51822d. The first entry runs while B is being started,
    with A still the current playlist, so A took the insert and then
    cleared it as the one it had just started: C never played.
    """
    def inserted(name, *entries):
        fppd.write(f"playlists/{name}.json", {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [],
                                               "mainPlaylist": list(entries), "leadOut": []})
    fppd.write("playlists/A.json", playlist("A", main=[step(1), pause(2), step(2)]))
    inserted("B", {"type": "command", "enabled": 1, "playOnce": 0, "command": command,
                   "args": ["C", "-1", "-1", "false"]}, step(3))
    inserted("C", step(4))
    fppd.start()
    start(fppd, "A")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist After Current", "B", "-1", "-1", "false")
    wait_idle(fppd)
    assert trace(fppd) == "1432", trace(fppd)


def wait_in_pause(fppd, want):
    """Wait for the trace to read `want` and the playlist to have moved on
    into the pause after it. A command sent as soon as a step has run can
    land while that step is still the current entry."""
    fppd.wait_for(lambda: trace(fppd) == want
                  and status(fppd).get("current_playlist", {}).get("type") == "pause",
                  timeout=10, interval=0.05, what=f"the pause after {want!r}")


def test_next_and_prev_item(fppd):
    """Next Playlist Item cuts the current entry short; Prev Playlist Item
    goes back one entry."""
    fppd.write("playlists/P.json", playlist(
        "P", main=[step(1), pause(30), step(2), pause(30), step(3)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Next Playlist Item")      # out of the first pause
    wait_in_pause(fppd, "12")
    fppd.command("Prev Playlist Item")      # from the second pause back to step 2
    wait_in_pause(fppd, "122")
    fppd.command("Next Playlist Item")      # out of the second pause, to step 3
    wait_trace(fppd, "1223")
    wait_idle(fppd)


def test_restart_item_plays_the_same_item_again(fppd):
    """Restart Playlist Item part-way into a playlist starts the item that is
    playing over, and the playlist goes on from there."""
    # No lead-in: its reset would hide a start from the top.
    fppd.write("playlists/P.json", {**playlist("P", main=[step(1), step(2), pause(4), step(3)]), "leadIn": []})
    fppd.start()
    fppd.command("Set Variable", "trace", "Value", "0")
    start(fppd, "P")
    wait_in_pause(fppd, "12")
    time.sleep(2)
    fppd.command("Restart Playlist Item")
    restarted = time.monotonic()
    wait_idle(fppd)
    assert trace(fppd) == "123", trace(fppd)
    assert time.monotonic() - restarted >= 3.5, "the pause went on from where it was"


def test_next_item_walks_from_the_lead_in_to_the_lead_out(fppd):
    """Next Playlist Item works in the lead-in and the lead-out too: from the
    lead-in to the main section, on to the lead-out, and off its end to idle.

    Regression: 802efb2bf. Outside the main section Next started the same
    entry again."""
    fppd.write("playlists/P.json", playlist(
        "P", lead_in=[step(1), pause(30)], main=[step(2), pause(30)], lead_out=[step(3), pause(30)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Next Playlist Item")      # out of the lead-in's pause
    wait_in_pause(fppd, "12")
    fppd.command("Next Playlist Item")      # out of the main section's pause
    wait_in_pause(fppd, "123")
    fppd.command("Next Playlist Item")      # off the end of the lead-out
    wait_idle(fppd)


@pytest.mark.parametrize("args, repeat, stopping, before", [
    ((), False, "stopping gracefully", "1"),
    (("true",), True, "stopping gracefully after loop", "12"),
], ids=["graceful", "after_loop"])
def test_next_and_prev_step_through_a_graceful_stops_lead_out(fppd, args, repeat, stopping, before):
    """After Stop Gracefully (or Stop After Loop) the lead-out plays, and
    Next / Prev Playlist Item step through it: Prev stops at the lead-out's
    first entry rather than going back into the main section, the player
    stays stopping until the lead-out ends, and plugins hear each entry as
    "playing", not the playlist starting again.

    Regression: 9f7014f97. Next and Prev did nothing at all while the
    playlist was stopping, though the buttons were enabled.
    """
    from test_plugin_scripts import playlist_actions, plugin
    d = plugin(fppd)
    # Positions: 1 reset, 2 step 1, 3 main pause, 4 step 2, 5 lead-out pause,
    # 6 step 3, 7 pause, 8 step 4, 9 pause. A graceful stop skips step 2;
    # stopping after the loop runs it and then, though the playlist repeats,
    # goes to the lead-out.
    fppd.write("playlists/P.json", playlist(
        "P", main=[step(1), pause(2), step(2)],
        lead_out=[pause(30), step(3), pause(30), step(4), pause(30)]))
    index = lambda: status(fppd).get("current_playlist", {}).get("index")
    fppd.start()
    start(fppd, "P", repeat=repeat)         # after the loop: only a repeating one has a loop
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully", *args)
    fppd.wait_for(lambda: index() == "5", timeout=10, interval=0.1,
                  what="the lead-out's first pause")
    assert trace(fppd) == before
    fppd.command("Prev Playlist Item")      # at the lead-out's first entry: stays there
    time.sleep(1)
    assert index() == "5" and trace(fppd) == before, "Prev went back into the main section"
    assert status_name(fppd) == stopping
    fppd.command("Next Playlist Item")      # out of the pause, to step 3
    wait_in_pause(fppd, before + "3")
    assert status_name(fppd) == stopping
    fppd.command("Next Playlist Item")      # to step 4
    wait_in_pause(fppd, before + "34")
    fppd.command("Prev Playlist Item")      # back to step 4
    wait_in_pause(fppd, before + "344")
    assert status_name(fppd) == stopping
    fppd.command("Next Playlist Item")      # off the end of the lead-out
    wait_idle(fppd)
    fppd.wait_for(lambda: "stop" in playlist_actions(d), timeout=10,
                  what="the playlist's stop event")
    assert playlist_actions(d).count("start") == 1, playlist_actions(d)


@pytest.mark.parametrize("args, repeat, stopping, after", [
    ((), False, "stopping gracefully", "14"),
    (("true",), True, "stopping gracefully after loop", "1234"),
], ids=["graceful", "after_loop"])
def test_next_in_the_lead_in_while_stopping(fppd, args, repeat, stopping, after):
    """Next Playlist Item works in the lead-in while the playlist is stopping.
    Stop Gracefully skips the rest of the lead-in after the current entry, so
    Next ends that entry and the lead-out plays; Stop After Loop plays the
    lead-in and the main loop in full, so Next goes on through them as usual.
    The player stays stopping, and plugins hear the playlist start once.

    Regression: 9f7014f97. Next did nothing while the playlist was
    stopping.
    """
    from test_plugin_scripts import playlist_actions, plugin
    d = plugin(fppd)
    fppd.write("playlists/P.json", playlist(
        "P", lead_in=[step(1), pause(30), step(2)], main=[step(3)],
        lead_out=[step(4), pause(30)]))
    fppd.start()
    start(fppd, "P", repeat=repeat)
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully", *args)
    fppd.command("Next Playlist Item")      # out of the lead-in's pause
    wait_in_pause(fppd, after)
    assert status_name(fppd) == stopping
    fppd.command("Next Playlist Item")      # off the end of the lead-out
    wait_idle(fppd)
    fppd.wait_for(lambda: "stop" in playlist_actions(d), timeout=10,
                  what="the playlist's stop event")
    assert playlist_actions(d).count("start") == 1, playlist_actions(d)


def test_next_in_the_main_section_while_stopping_gracefully_goes_to_the_lead_out(fppd):
    """With Stop Gracefully, Next Playlist Item in the main section ends the
    current entry and the lead-out plays, skipping the rest of the main
    section as the stop would have once that entry finished.

    Regression: 9f7014f97. Next did nothing while the playlist was
    stopping.
    """
    fppd.write("playlists/P.json", playlist(
        "P", main=[step(1), pause(30), step(2)], lead_out=[step(4), pause(30)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully")
    fppd.command("Next Playlist Item")      # out of the main pause, to the lead-out
    wait_in_pause(fppd, "14")
    assert status_name(fppd) == "stopping gracefully"
    fppd.command("Next Playlist Item")
    wait_idle(fppd)


def test_next_while_stopping_after_the_loop_ends_the_loop(fppd):
    """With Stop After Loop on a repeating playlist, Next Playlist Item steps
    through the main section as usual, and on its last entry goes on to the
    lead-out rather than round to the start of the main section again.

    Regression: 9f7014f97. Next did nothing while the playlist was
    stopping; let through, its end-of-main wrap for a repeating playlist
    would have skipped the stop.
    """
    fppd.write("playlists/P.json", playlist(
        "P", main=[step(1), pause(30), step(2), pause(30)],
        lead_out=[step(4), pause(30)], repeat=1))
    fppd.start()
    start(fppd, "P", repeat=True)
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully", "true")
    fppd.command("Next Playlist Item")      # to step 2
    wait_in_pause(fppd, "12")
    fppd.command("Next Playlist Item")      # the loop's last entry: on to the lead-out
    wait_in_pause(fppd, "124")
    assert status_name(fppd) == "stopping gracefully after loop"
    fppd.command("Next Playlist Item")
    wait_idle(fppd)


def test_stop_gracefully_takes_its_after_loop_flag(fppd):
    """Stop Gracefully with "true" as its argument stops after the loop, the
    Stop After Loop button's call; with none it stops gracefully.

    Regression: f362b6ffc. The flag was ignored."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(30)], repeat=1))
    fppd.start()
    start(fppd, "P", repeat=True)
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully", "true")
    assert status_name(fppd) == "stopping gracefully after loop"
    fppd.command("Stop Now")
    wait_idle(fppd)
    start(fppd, "P", repeat=True)
    wait_in_pause(fppd, "1")
    fppd.command("Stop Gracefully")
    assert status_name(fppd) == "stopping gracefully"
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_start_playlist_if_not_running_leaves_a_running_one_alone(fppd):
    """Start Playlist with "If Not Running" doesn't restart the playlist that
    is already playing; without it, the playlist starts over.

    Regression: 92910665a (#842), which added the option."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(30)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    # A restart resets the trace and runs step 1 again, so mark it.
    fppd.command("Set Variable", TRACE, "Value", "7")
    fppd.command("Start Playlist", "P", "false", "true")
    time.sleep(1)
    assert trace(fppd) == "7", "If Not Running restarted the playlist"
    fppd.command("Start Playlist", "P", "false", "false")
    wait_in_pause(fppd, "1")
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_toggle_playlist(fppd):
    """Toggle Playlist starts the playlist when it isn't running and stops
    it when it is.

    Feature: 4bf4c4f53, which added the command (shown red against master
    with it unregistered)."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(30), step(2)]))
    fppd.start()
    fppd.command("Toggle Playlist", "P", "false", "Now")
    wait_trace(fppd, "1")
    assert status_name(fppd) == "playing"
    fppd.command("Toggle Playlist", "P", "false", "Now")
    wait_idle(fppd, timeout=5)
    assert trace(fppd) == "1"


def test_set_playlist_repeat_while_running(fppd):
    """Set Playlist Repeat turns repeat on for the running playlist: when
    the main section ends it plays again instead of stopping.

    Feature: 483874dd5."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(1)]))
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "1")
    fppd.command("Set Playlist Repeat", "true")
    wait_trace(fppd, "11", timeout=5)
    fppd.command("Set Playlist Repeat", "false")
    time.sleep(2.5)
    wait_idle(fppd, timeout=5)
    assert trace(fppd) in ("11", "111"), trace(fppd)


def test_restart_of_the_running_playlist_keeps_it_loaded(fppd):
    """Start Playlist At Item on the playlist already playing, with a
    different repeat flag, restarts it there and it plays on; three times
    over.

    Regression: 44e46b706. The restart stops the playlist and waits 100 ms
    under its lock; the main loop saw it idle meanwhile and queued a
    cleanup behind that lock, which then wiped the restarted playlist:
    status "playing" with no playlist name and no entries, and nothing
    more played until someone pressed Stop.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2), pause(20)]))
    fppd.start()
    for _ in range(3):
        start(fppd, "P")
        wait_trace(fppd, "12")
        # Row 1 is the lead-in's reset, so row 2 is step 1. The trace isn't
        # reset this way: it carries on from "12".
        fppd.command("Start Playlist At Item", "P", "2", "true", "false")
        wait_trace(fppd, "1212", timeout=6)
        cur = status(fppd).get("current_playlist", {})
        assert cur.get("playlist") == "P", cur
        fppd.command("Stop Now")
        wait_idle(fppd)


def test_insert_after_current_into_an_inserted_playlist_with_a_lead_out(fppd):
    """Insert Playlist After Current while an inserted playlist is on its
    last main entry, with its lead-out still to play, waits for that
    playlist's lead-out before playing the new one.

    Regression: 83fba5958. Its test of whether the current playlist would
    stop after the current entry was inverted: the inserted playlist was
    taken as ending, the new insert replaced it, and its lead-out never
    played.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(5), pause(3)], "leadOut": [step(6)]})
    fppd.write("playlists/R.json", {"name": "R", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    wait_in_pause(fppd, "15")
    fppd.command("Insert Playlist After Current", "R", "-1", "-1", "false")
    wait_idle(fppd, timeout=20)
    assert trace(fppd) == "15762", trace(fppd)


def test_insert_random_item_comes_from_the_main_section(fppd):
    """Insert Random Item From Playlist plays one entry from the playlist's
    main section, never its lead-in or lead-out.

    Regression: 6eedfedee. The random single entry was loaded with the
    lead-in first, which took the one slot: it always played the lead-in.

    Also 0b6f2b41d: the Insert Random Item From Playlist command itself,
    which plays one entry of the playlist (not all of it) and resumes.
    """
    fppd.write("playlists/P.json", playlist("P", main=[pause(60)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0,
                                    "leadIn": [step(9)], "mainPlaylist": [step(3), step(4), step(5)],
                                    "leadOut": [step(8)]})
    fppd.start()
    start(fppd, "P")
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("type") == "pause",
                  what="P's pause")
    got = ""
    for _ in range(5):
        fppd.command("Insert Random Item From Playlist", "Q", "true")
        fppd.wait_for(lambda: len(trace(fppd) or "") == len(got) + 1, timeout=5,
                      what="the inserted item to play")
        got = trace(fppd)
        time.sleep(0.3)
    assert set(got) <= set("345"), f"inserted items {got!r}"
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_insert_random_item_that_is_a_sub_playlist_plays_one_entry(fppd):
    """Insert Random Item From Playlist plays one entry, also when the item
    it picked is a playlist with several. ff1113abbf, which plays all of a
    sub-playlist in a range given by its item numbers, leaves this as it was.
    """
    fppd.write("playlists/S.json", {"name": "S", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(3), step(4), step(5)], "leadOut": []})
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [{"type": "playlist", "enabled": 1, "playOnce": 0,
                                                      "name": "S"}] * 2, "leadOut": []})
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Random Item From Playlist", "Q", "true")
    wait_idle(fppd)
    assert trace(fppd) in ("132", "142", "152")


def test_stop_during_an_insert_start_stops_the_inserted_playlist(fppd):
    """Stop Now that arrives while an inserted playlist is still starting
    (its sequence slow to open) stops the inserted playlist once it is
    current, and the first one carries on: one Stop Now unwinds one level.

    Regression: 48ba58136 (repaired by 41485599f; checked red at 8aff2cf96,
    the last commit before it that builds). Commands took a snapshot of
    the current playlist, then waited for its lock, which the first
    playlist holds while it starts the inserted one; the stop then ran on
    the first playlist after the inserted one had become current: the
    output was blanked and idle published while the inserted playlist
    played on.
    """
    import os

    import shims
    from fseq import solid_frames, write_fseq
    from show import sequence_entry
    write_fseq(os.path.join(fppd.media, "sequences", "Q.fseq"), solid_frames(40, 30, 9))  # 2 s
    # The pause after step 2 keeps P current once Q is stopped: P otherwise
    # ends at once, and on a slow build (TSan) it had already finished, and
    # left no current playlist, by the time the status was read.
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2), pause(5)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [sequence_entry("Q.fseq"), step(7)],
                                    "leadOut": []})
    fppd.start(preload=[shims.build("slowfileopen.c")],
               extra_env={"SLOWFILEOPEN_SUFFIX": "/Q.fseq", "SLOWFILEOPEN_MS": "2000"})
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    t1 = time.monotonic()
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    # The pause ends about 2 s after step 1; Q then loads and starts under
    # P's lock, opening Q.fseq slowly.
    time.sleep(max(0, t1 + 2.5 - time.monotonic()))
    fppd.command("Stop Now", timeout=20)
    cur = status(fppd).get("current_playlist", {}).get("playlist")
    assert cur == "P", f"after Stop Now during Q's start the current playlist is {cur!r}"
    wait_idle(fppd, timeout=20)
    time.sleep(1)
    assert "7" not in (trace(fppd) or ""), f"Q played on after Stop Now: trace {trace(fppd)!r}"



def test_insert_one_item_status_shows_only_that_item(fppd):
    """While an insert of one item (start and end item the same) plays, the
    status lists the inserted playlist as that one entry, playing as item 1
    of 1 -- the status page shows the item being played.

    Regression: 70a203335 (#1748). The whole inserted playlist was loaded
    and played from the start item: the status said item 2 of 3, as if the
    rest of the playlist were still to come."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(4), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), pause(3), step(9)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command("Insert Playlist Immediate", "Q", "2", "2", "false")
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("playlist") == "Q",
                  timeout=5, interval=0.05, what="the inserted playlist to play")
    cur = status(fppd)["current_playlist"]
    assert (cur["type"], cur["count"], cur["index"]) == ("pause", "1", "1"), cur
    wait_idle(fppd)
    assert trace(fppd) == "12", trace(fppd)


def test_start_at_item_on_the_running_playlist_keeps_its_start_time(fppd):
    """Start Playlist At Item on the playlist that is already playing moves
    it to that item; the player's start time stays the time the playlist
    started. Another playlist started over it gets a start time of its own.

    Regression: dc430789a. StartPlaylist() reset the player's state fields
    (start time, stop time, stop method, priority) on every start, so a jump
    within the running playlist reported it as just started.
    """
    fppd.write("playlists/P.json", playlist("P", main=[pause(30), pause(30), pause(30)]))
    fppd.write("playlists/Q.json", playlist("Q", main=[pause(30)]))
    fppd.start()

    def started():
        return fppd.get("/player/status")["playlists"][0]["startTime"]

    def position():
        return status(fppd).get("current_playlist", {}).get("index")

    start(fppd, "P")
    fppd.wait_for(lambda: status_name(fppd) == "playing", timeout=10, interval=0.1,
                  what="P to start")
    t0 = started()
    assert t0 > 0
    first = position()
    time.sleep(2.2)  # startTime is in whole seconds
    fppd.command("Start Playlist At Item", "P", "4", "false", "false")
    fppd.wait_for(lambda: position() not in (None, first), timeout=10, interval=0.1,
                  what="P to move to item 4")
    assert status_name(fppd) == "playing"
    assert started() == t0, "a jump within the running playlist reset its start time"

    # The control: a different playlist is a new start.
    start(fppd, "Q")
    fppd.wait_for(lambda: started() > t0, timeout=10, interval=0.1,
                  what="Q to get a start time of its own")
    fppd.command("Stop Now")
    wait_idle(fppd)


@pytest.mark.parametrize("repeat", [False, True], ids=["once", "repeat"])
def test_a_playlist_with_only_a_lead_out_plays_it_once(fppd, repeat):
    """A playlist whose only entries are in the lead-out plays them, in
    order, once, repeating or not, and goes idle.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", {"name": "P", "repeat": 0, "loopCount": 0, "leadIn": [], "mainPlaylist": [],
                                    "leadOut": [step(1), pause(2), step(2)]})
    fppd.start()
    # Not by the playlist: a second pass must show in the trace.
    fppd.command("Set Variable", "trace", "Value", "0")
    start(fppd, "P", repeat=repeat)
    wait_in_pause(fppd, "1")
    assert status(fppd)["current_playlist"]["playlist"] == "P"
    wait_idle(fppd)
    time.sleep(1.5)
    assert status_name(fppd) == "idle"
    assert trace(fppd) == "12"


def test_start_at_an_item_past_the_end_starts_at_the_top(fppd):
    """Start Playlist At Item with an item the playlist doesn't have (it has
    four) plays the whole playlist from its first.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2)], lead_out=[step(3)]))
    fppd.start()
    fppd.command("Set Variable", "trace", "Value", "9")
    fppd.command("Start Playlist At Item", "P", "99", "false", "false")
    wait_trace(fppd, "123")
    wait_idle(fppd)
    assert trace(fppd) == "123"


@pytest.mark.parametrize("command", ["Insert Playlist Immediate", "Insert Playlist After Current"])
def test_insert_with_its_end_before_its_start_plays_to_the_end(fppd, command):
    """An insert from item 3 to item 2 plays the inserted playlist from item
    3 to its end, then the first playlist carries on.

    Coverage, not a red check: no fix is behind it."""
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(6), step(7), step(8), step(9)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_in_pause(fppd, "1")
    fppd.command(command, "Q", "3", "2", "false")
    wait_idle(fppd)
    assert trace(fppd) == "1892"


BAD_PLAYLISTS = {
    # "repeat" of the wrong type; a save cut off half way
    "wrong-type": ('{"name": "Bad", "repeat": "1", "leadIn": [], "leadOut": [], "mainPlaylist": '
                   '[{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 30}]}', "Playlist Bad is invalid"),
    "cut-off": ('{"name": "Bad", "repeat": 0, "leadIn": [], "mainPlaylist": [{"type": "pau',
                "Could not load playlist"),
}


@contextlib.contextmanager
def started_with_mqtt(fppd, *topics):
    """fppd started and connected to a broker; yields the list of what it
    publishes on the topics, as "topic payload"."""
    from test_mqtt_control import HOST, PORT, broker, publish
    from test_mqtt_playlist_status_topics import _connected, _Subscriber
    with broker():
        fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
        fppd.start()
        _connected(fppd)
        with _Subscriber("set/probe", *topics) as s:
            # mosquitto_sub misses what is published before it has subscribed.
            fppd.wait_for(lambda: publish("set/probe", "1") or "set/probe 1" in s.got, timeout=10, what="the subscriber")
            publish("set/probe", "last")
            fppd.wait_for(lambda: "set/probe last" in s.got, timeout=5, what="the last probe")
            yield s.got


@pytest.mark.parametrize("bad", BAD_PLAYLISTS)
def test_a_playlist_that_cannot_be_loaded_is_not_played(fppd, bad):
    """Start Playlist of a file fppd can't load: a warning names it, nothing
    plays, MQTT has no playlist's name, and a good playlist started next plays
    as usual.

    Coverage, not a red check: no fix is behind it."""
    text, warning = BAD_PLAYLISTS[bad]
    fppd.write("playlists/Bad.json", text)
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(1), step(2)]))
    name = "playlist/name/status "
    with started_with_mqtt(fppd, "playlist/name/status") as got:
        start(fppd, "Bad")
        warnings = fppd.wait_for(lambda: status(fppd).get("warnings"), timeout=5, what="a warning")
        assert any(warning in w and "Bad" in w for w in warnings), warnings
        assert status_name(fppd) == "idle"
        fppd.wait_for(lambda: name + "Bad" in got and got[-1] == name, timeout=5,
                      what="MQTT to say that no playlist plays")
        start(fppd, "P")
        wait_trace(fppd, "12")
        wait_idle(fppd)


@pytest.mark.parametrize("bad", BAD_PLAYLISTS)
@pytest.mark.parametrize("command", ["Insert Playlist Immediate", "Insert Playlist After Current"])
def test_the_show_goes_on_past_an_insert_that_cannot_be_loaded(fppd, command, bad):
    """An insert of a file fppd can't load, made while an inserted playlist is
    on its last entry: a warning names the file, that entry plays out, and the
    first playlist carries on where it was. MQTT names a playlist that plays
    again at once, and says idle only when the first playlist has ended.

    Coverage, not a red check: no fix is behind it."""
    text, warning = BAD_PLAYLISTS[bad]
    fppd.write("playlists/Bad.json", text)
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(2), step(2), pause(1), step(3)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), pause(2)], "leadOut": []})
    with started_with_mqtt(fppd, "status", "playlist/name/status") as got:
        start(fppd, "P")
        wait_in_pause(fppd, "1")
        fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false")
        wait_in_pause(fppd, "17")
        fppd.wait_for(lambda: "playlist/name/status Q" in got, timeout=5, what="Q to be published")
        before = len(got)
        fppd.command(command, "Bad", "0", "0", "false")
        wait_trace(fppd, "1723", timeout=15)
        wait_idle(fppd)
        time.sleep(1)
        said = got[before:]
    assert trace(fppd) == "1723"
    names = [m.split(" ", 1)[1] for m in said if m.startswith("playlist/name/status ")]
    # At once the entry it interrupted resumes; else it was that one's turn to end.
    resumed = "Q" if command == "Insert Playlist Immediate" else "P"
    assert "Bad" in names and names[names.index("Bad") + 1] == resumed, said
    assert said.count("status idle") == 1, said
    warnings = status(fppd).get("warnings", [])
    assert any(warning in w and "Bad" in w for w in warnings), warnings


def test_prev_item_steps_back_into_the_lead_in(fppd):
    """Prev Playlist Item on the main section's first entry goes back to the
    lead-in's last entry when the playlist doesn't repeat, and to the main
    section's last entry when it does. Coverage, not a red check."""
    index = lambda: status(fppd).get("current_playlist", {}).get("index")
    # Positions: 1 the lead-in's reset, 2 step 1, 3 its pause, 4 the main
    # section's first pause, 5 step 2, 6 the last pause.
    fppd.write("playlists/P.json", playlist(
        "P", lead_in=[step(1), pause(30)], main=[pause(30), step(2), pause(30)]))
    fppd.start()
    for repeat, back_to in ((False, "3"), (True, "6")):
        start(fppd, "P", repeat=repeat)
        fppd.wait_for(lambda: index() == "3", timeout=10, interval=0.05, what="the lead-in's pause")
        fppd.command("Next Playlist Item")
        fppd.wait_for(lambda: index() == "4", timeout=10, interval=0.05, what="the main section")
        fppd.command("Prev Playlist Item")
        fppd.wait_for(lambda: index() == back_to, timeout=10, interval=0.05,
                      what=f"Prev to reach item {back_to} (repeat {repeat})")
        assert trace(fppd) == "1", "Prev ran an entry it only had to pass"
        fppd.command("Next Playlist Item")
        fppd.wait_for(lambda: index() == "4", timeout=10, interval=0.05, what="Next to come back")
        fppd.command("Stop Now")
        wait_idle(fppd)
