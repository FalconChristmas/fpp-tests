"""A playlist caught between two items: the moments a playlist's position
or section are left pointing past the end of a section, or at an entry that
has finished, for the main loop's next pass to resolve, and the requests
from other threads that land there.

pl_slowloop.so slows the main loop to one pass every 400 ms while a test
wants it, so a state one pass leaves behind lasts long enough for requests
polled from other threads to be sure to land in it.

Entries append digits to a trace (see test_playlist_entries.py).
"""

import os
import re
import threading
import time

import pytest

import shims
from audio import write_tone_wav
from fseq import solid_frames, write_fseq
from show import playlist as show_playlist, sequence_entry
from test_media_lifecycle import media_entry
from test_playlist_commands import start, wait_idle, wait_trace
from test_playlist_entries import branch, pause, playlist, status, step, trace


def slow_loop(fppd, ms=400):
    """fppd started with pl_slowloop.so; returns the file that turns it on."""
    slow = os.path.join(fppd.media, "tmp", "slowloop")
    fppd.start(preload=[shims.build("pl_slowloop.c")],
               extra_env={"PL_SLOWLOOP_FILE": slow, "PL_SLOWLOOP_MS": str(ms)})
    return slow


def poll_until(fppd, done, seconds, *paths):
    """Poll each path from its own thread until done() or `seconds` pass;
    a request that fails (fppd gone or wedged) fails the test."""
    stop = threading.Event()
    errors = []

    def run(path):
        try:
            while not stop.is_set():
                fppd.get(path, timeout=10)
        except Exception as e:  # noqa: BLE001 -- reported below
            errors.append((path, e))
            stop.set()

    threads = [threading.Thread(target=run, args=(p,), daemon=True) for p in paths]
    for t in threads:
        t.start()
    deadline = time.monotonic() + seconds
    try:
        while not stop.is_set() and time.monotonic() < deadline and not done():
            time.sleep(0.05)
    finally:
        stop.set()
        for t in threads:
            t.join(20)
    assert not errors, f"{errors[0][0]}: {errors[0][1]}\n{fppd.tail()}"


def empty_the_lead_out(fppd, name):
    """Start a playlist with a lead-out, then save it without one while its
    main section plays (see the test below for what that leaves behind)."""
    path = os.path.join(fppd.media, "playlists", f"{name}.json")
    fppd.write(f"playlists/{name}.json",
               playlist(name, main=[step(1), pause(2)], lead_out=[step(9)],
                        globalPauseBetweenSequencesMS=1000))
    slow = slow_loop(fppd)
    start(fppd, name)
    wait_trace(fppd, "1")
    fppd.write(f"playlists/{name}.json",
               playlist(name, main=[step(1), pause(2)], globalPauseBetweenSequencesMS=1000))
    later = time.time() + 30
    os.utime(path, (later, later))
    return slow


def test_status_while_a_reload_empties_the_lead_out(fppd):
    """A playlist file saved without its lead-out while the main section
    plays: at the end of the main section fppd reloads the file and switches
    to the now-empty lead-out, leaving the playlist "playing" at position 0
    of an empty section until the main loop's next pass stops it. Status
    polled from three threads across that pass answers every time, and the
    playlist goes idle.

    Regression: e5c2e4120. GetCurrentStatus() indexed the current section
    with at() guarded only by a null check, so a status request landing
    while the position sat at the section's size threw std::out_of_range
    out of the HTTP handler and aborted fppd. The global pause between
    sequences keeps the switch from starting the (now gone) lead-out entry,
    so the position is left at the end of the section. Since f684ec6f5 the
    switch finds the lead-out empty and stops at once, so on later trees
    this no longer reaches that state (test_playlist_b_teardown.py has the
    red check for f684ec6f5)."""
    slow = empty_the_lead_out(fppd, "P")
    open(slow, "w").close()
    try:
        poll_until(fppd, lambda: status(fppd).get("status_name") == "idle", 15,
                   "/fppd/status", "/fppd/status", "/fppd/status")
    finally:
        os.unlink(slow)
    assert status(fppd).get("status_name") == "idle", "the playlist did not stop"


@pytest.mark.parametrize("request_seconds", [2, 6], ids=["shorter_insert", "longer_insert"])
def test_status_while_an_insert_takes_over_and_hands_back(fppd, audio, request_seconds):
    """Insert Playlist After Current while a song plays: the song plays
    out, the inserted playlist's song plays, and the player goes back to
    the first playlist, which sits on its finished song until the main
    loop's next pass moves it on to the next one. Status polled through
    all of that never names the finished song with 0 s played, as if it
    had started over, and does read it in that last moment, at its end.
    The main loop is slowed while the insert plays, so that moment lasts a
    whole pass and the poll is sure to land in it.

    Regression: 52cce6104 (FalconChristmas/fpp#3269). A media entry's
    elapsed time is 0 once its output is closed, while its length stays
    put, so status read a finished song as just started with its whole
    length to go: once the insert handed the player back, and when a read
    that took the playlist before the insert took over got its lock after
    (too short a moment here to be sure of catching).

    Regression, longer_insert: 0035a9ba9. The finished song took the length of
    the longer one played after it, and read as that many seconds played.
    """
    for name, seconds in (("A", 3), ("Request", request_seconds), ("B", 2)):
        write_tone_wav(os.path.join(fppd.media, "music", f"{name}.wav"), seconds)
    fppd.write("playlists/Show.json",
               show_playlist("Show", [media_entry("A.wav"), media_entry("B.wav")]))
    fppd.write("playlists/Request.json", show_playlist("Request", [media_entry("Request.wav")]))
    slow = slow_loop(fppd)
    start(fppd, "Show")
    fppd.wait_for(lambda: status(fppd).get("current_song") == "A.wav" and
                  int(status(fppd).get("seconds_played", 0)) >= 1, timeout=10, interval=0.1,
                  what="A.wav to be under way")
    fppd.command("Insert Playlist After Current", "Request", "-1", "-1", "false")
    reads = []  # (playlist, song, played, remaining), each change once

    def read():
        s = status(fppd)
        r = (s.get("current_playlist", {}).get("playlist"), s.get("current_song"),
             int(s.get("seconds_played", 0)), int(s.get("seconds_remaining", 0)))
        if not reads or reads[-1] != r:
            reads.append(r)
        return r[1] == "B.wav"
    open(slow, "w").close()
    try:
        fppd.wait_for(read, timeout=20, interval=0.02, what="B.wav after the insert")
    finally:
        os.unlink(slow)
    restarted = [r for r in reads if r[1] == "A.wav" and r[2] == 0]
    assert not restarted, f"A.wav read as restarted after it had played: {reads}"
    too_long = [r for r in reads if r[1] == "A.wav" and r[2] + r[3] > 3]
    assert not too_long, f"A.wav, 3 s long, read as longer: {too_long} in {reads}"
    handed_back = reads[[r[0] for r in reads].index("Request"):]
    assert any(r[1] == "A.wav" and r[3] == 0 for r in handed_back), \
        f"A.wav not read at its end between the hand-back and B.wav: {reads}"
    fppd.command("Stop Now")
    wait_idle(fppd)


@pytest.mark.parametrize("first", ["Immediate", "After Current"])
def test_immediate_and_after_current_inserts_both_play(fppd, first):
    """Insert Playlist Immediate and Insert Playlist After Current sent back
    to back while a sequence plays, in either order: the immediate one starts
    at once, the sequence resumes and ends, the after current one plays, then
    the rest of the playlist.

    Regression: dbb7081e7 (fpp#3286). Both inserts waited in the same
    place until the main loop's next pass, so the second replaced the first.
    An After Current sent second started at once, over the paused sequence,
    and the immediate one never played; an Immediate sent second dropped the
    after current one.
    """
    write_fseq(os.path.join(fppd.media, "sequences", "P.fseq"), solid_frames(80, 30, 9))  # 4 s
    fppd.write("playlists/P.json", playlist("P", main=[step(1), sequence_entry("P.fseq"), step(2)]))
    for name, digit in (("Now", 8), ("Next", 7)):
        fppd.write(f"playlists/{name}.json", {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [],
                                               "mainPlaylist": [step(digit)], "leadOut": []})
    slow = slow_loop(fppd, 1500)
    start(fppd, "P")
    fppd.wait_for(lambda: status(fppd).get("current_sequence") == "P.fseq", timeout=10,
                  interval=0.05, what="P's sequence to play")
    inserts = [("Immediate", "Now"), ("After Current", "Next")]
    if first == "After Current":
        inserts.reverse()
    in_one_pass(fppd, slow, "1", *[(f"Insert Playlist {command}", name, "-1", "-1", "false")
                                   for command, name in inserts])
    fppd.wait_for(lambda: trace(fppd) != "1", timeout=5, interval=0.02, what="an insert to start")
    assert trace(fppd) == "18", f"the immediate insert did not start at once: trace {trace(fppd)!r}"

    def resumed():
        s = status(fppd)
        return s.get("status_name") == "playing" and s.get("current_sequence") == "P.fseq"
    fppd.wait_for(resumed, timeout=1, interval=0.05, what="the sequence to resume after the immediate insert")
    assert trace(fppd) == "18", f"the after current insert did not wait for the sequence: trace {trace(fppd)!r}"
    wait_idle(fppd)
    assert trace(fppd) == "1872", trace(fppd)


def in_one_pass(fppd, slow, want, *commands):
    """Send the commands within one slowed pass of the main loop, so none of
    them has been acted on when the last arrives: the trace is still `want`."""
    open(slow, "w").close()
    try:
        time.sleep(0.3)  # into the first slow pass
        for command in commands:
            fppd.command(*command)
        assert trace(fppd) == want, "precondition: the commands did not all land in one pass"
    finally:
        os.unlink(slow)


def test_after_current_insert_plays_when_the_immediate_one_is_refused(fppd):
    """Ten playlists deep, the most that inserts may nest, and in the last
    entry of the tenth: Insert Playlist Immediate, Resume Playlist (so that
    insert waits for the entry to end) and Insert Playlist After Current. The
    immediate insert would be an eleventh level and is refused with a
    warning; the after current one then takes the ending playlist's place and
    plays, before the nine others play out.

    Regression: f0dd21da6 (fpp#3291). The refusal put the after current insert
    back without starting it, although the entry it waited for had ended, and
    the playlist ending there dropped it.
    """
    def insert(name):
        return {"type": "command", "enabled": 1, "playOnce": 0, "command": "Insert Playlist After Current",
                "args": [name, "-1", "-1", "false"]}

    def inserted(name, *entries):
        fppd.write(f"playlists/{name}.json", {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [],
                                               "mainPlaylist": list(entries), "leadOut": []})
    fppd.write("playlists/L1.json", playlist("L1", main=[insert("L2"), step(2)]))
    for level in range(2, 10):
        # Something left to play, so that the next level nests under it.
        inserted(f"L{level}", insert(f"L{level + 1}"), pause(0.1))
    inserted("L10", step(1), pause(4))
    inserted("Now", step(8))
    inserted("Next", step(7))
    slow = slow_loop(fppd, 1500)
    start(fppd, "L1")
    wait_trace(fppd, "1")
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("type") == "pause",
                  timeout=5, interval=0.05, what="the tenth level's pause")
    in_one_pass(fppd, slow, "1",
                ("Insert Playlist Immediate", "Now", "-1", "-1", "false"),
                ("Resume Playlist",),
                ("Insert Playlist After Current", "Next", "-1", "-1", "false"))
    fppd.wait_for(lambda: any("too many nested inserts" in w for w in status(fppd).get("warnings", [])),
                  timeout=10, interval=0.1, what="the immediate insert to be refused")
    wait_idle(fppd, timeout=30)
    assert trace(fppd) == "172", trace(fppd)


def test_after_current_insert_is_prepared_while_the_immediate_one_ends(fppd, audio):
    """Insert Playlist Immediate, Resume Playlist and Insert Playlist After
    Current, sent before the main loop starts the first: at the end of the
    entry the immediate insert plays, then the after current one, whose song
    is prepared in the immediate one's last moments, as any next song is.

    Regression: f0dd21da6 (fpp#3291). The playlist an immediate insert hands
    back to prepared nothing when it had an insert of its own waiting, so the
    song's pipeline was only built once it was due to play.
    """
    write_tone_wav(os.path.join(fppd.media, "music", "Next.wav"), 2)
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(4), step(2)]))
    fppd.write("playlists/Now.json", show_playlist("Now", [step(8), pause(3)]))
    fppd.write("playlists/Next.json", show_playlist("Next", [media_entry("Next.wav")]))
    fppd.settings(LogLevel_MediaOut="debug")
    slow = slow_loop(fppd, 1500)
    start(fppd, "P")
    fppd.wait_for(lambda: trace(fppd) == "1" and
                  status(fppd).get("current_playlist", {}).get("type") == "pause",
                  timeout=10, interval=0.05, what="P's pause")
    in_one_pass(fppd, slow, "1",
                ("Insert Playlist Immediate", "Now", "-1", "-1", "false"),
                ("Resume Playlist",),
                ("Insert Playlist After Current", "Next", "-1", "-1", "false"))
    wait_trace(fppd, "18")
    fppd.wait_for(lambda: status(fppd).get("current_song") == "Next.wav", timeout=10, interval=0.05,
                  what="the after current insert's song to play")
    assert re.search(r"Using \S*Next\.wav prepared for slot 1", fppd.log()), "Next.wav was not prepared ahead"
    wait_idle(fppd)
    assert trace(fppd) == "182", trace(fppd)


def test_next_as_a_branchs_playlist_hands_back_does_not_run_the_branch_again(fppd):
    """A playlist whose last item is a Branch to another playlist: Next
    Playlist Item after that one has ended, before the main loop's next pass
    ends the first one too, ends it. The Branch has run and does not run
    again.

    Regression: 79c63c3cb7 (fpp#3305). A last Branch that wasn't playing was
    taken for one still waiting in the global pause, and the other playlist
    played twice."""
    fppd.write("playlists/Other.json", {"name": "Other", "repeat": 0, "loopCount": 0, "leadIn": [],
                                        "mainPlaylist": [step(5)], "leadOut": []})
    fppd.write("playlists/P.json", playlist("P", main=[
        step(1), pause(2), branch("Loop", true_type="Playlist", trueBranchPlaylist="Other")]))
    slow = slow_loop(fppd, ms=1000)
    start(fppd, "P")
    wait_trace(fppd, "1")
    open(slow, "w").close()
    try:
        fppd.wait_for(lambda: trace(fppd) == "15" and
                      status(fppd).get("current_playlist", {}).get("playlist") == "P",
                      timeout=20, interval=0.02, what="P to be current again after Other")
        fppd.command("Next Playlist Item")
    finally:
        os.unlink(slow)
    wait_idle(fppd)
    assert trace(fppd) == "15"
