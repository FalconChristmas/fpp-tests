"""An inserted playlist's link to the playlist it interrupted, used from HTTP
threads while the main loop releases levels.

A race: red only under TSan (run.sh --flavor tsan); elsewhere coverage.
Entries append digits to a trace (see test_playlist_entries.py).
"""

import os
import threading
import time

import plugin_build
from test_playlist_b_races import hammer
from test_playlist_commands import start, status_name, wait_idle, wait_trace
from test_playlist_entries import pause, playlist, status, step, trace


def test_starts_and_stops_while_playlists_are_inserted(fppd):
    """Start Playlist from two HTTP threads and Stop Now from a third while a
    fourth keeps inserting a one-entry playlist, and status is polled: fppd
    keeps answering, and once they stop a playlist starts and plays on to
    its second entry.

    Regression: 4a22890ad. A Start Playlist reaching an inserted playlist
    stops it, and its SetIdle hands the player back to the parent, resumes
    it and reads its status. The parent was a raw pointer: a second Start
    Playlist that already saw the parent as current condemned it, and the
    main loop freed it while the first was still reading it -- a
    use-after-free (TSan: m_status read in SetIdle against the delete in
    DrainRetiredPlaylists).

    Regression: fpp 49f635194. A start handed on after that stop reached the
    parent while a new insert was playing under it, and PlayImpl stopped the
    insert under the parent's lock while a Stop Now of the insert, holding
    its lock, waited in Resume for the parent's: a lock-order deadlock that
    wedged every HTTP thread and the main loop. Timing-dependent -- it
    failed some nightlies and no local run; the fix was proved from the
    nightly's gdb backtrace, not red-before-green.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(1), step(2), pause(60)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7), pause(0.2)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "1")

    def starts():
        fppd.command("Start Playlist", "P", "false", "false", timeout=10)
        time.sleep(0.1)

    def starts_too():
        fppd.command("Start Playlist", "P", "false", "false", timeout=10)
        time.sleep(0.09)

    def stops():
        fppd.command("Stop Now", timeout=10)
        time.sleep(0.23)

    def inserts():
        fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false", timeout=10)
        time.sleep(0.07)

    hammer(fppd, 20, starts, starts_too, stops, inserts,
           lambda: fppd.get("/fppd/status", timeout=10))
    # Stop Now stops one level: one landing on an inserted Q resumes the
    # playlist under it, and inserts can stack up to 10 deep.
    for _ in range(12):
        fppd.command("Stop Now")
        if status_name(fppd) == "idle":
            break
    wait_idle(fppd)
    start(fppd, "P")
    wait_trace(fppd, "12")
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_toggle_now_stops_an_insert_that_is_just_starting(fppd):
    """Toggle Playlist with stop type "Now", sent while the playlist's
    finished entry is handing over to a playlist inserted after it, stops
    both: the player goes idle. A plugin holds the hand-over open, so the
    stop is sure to land in it.

    Regression: d785542c2. The stop of every level read the current
    playlist and its levels without a lock, before the insert was there,
    and then waited for the hand-over to end: it stopped only the playlist
    underneath, and the insert played on.
    """
    fppd.write("playlists/P.json", playlist("P", main=[pause(2), pause(60)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [pause(60)], "leadOut": []})
    hold = os.path.join(fppd.media, "qn-hold")
    plugin_build.build_and_install(fppd, "querynextplugin.cpp", "fpp-querynext")
    fppd.start(extra_env={"QN_HOLD": hold, "QN_PLAYLIST": "P"})
    start(fppd, "P")
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("type") == "pause",
                  timeout=10, interval=0.05, what="P's 2 s pause")
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    open(hold, "w").close()
    toggle = threading.Thread(target=lambda: fppd.command("Toggle Playlist", "P", "false", "Now", timeout=20))
    try:
        fppd.wait_for(lambda: os.path.exists(hold + ".in"), timeout=10, interval=0.02,
                      what="the plugin to hold the hand-over from P to Q")
        toggle.start()
        time.sleep(0.5)  # the stop is waiting for the hand-over
        assert toggle.is_alive(), "Toggle Playlist did not wait for the hand-over"
    finally:
        os.unlink(hold)
    toggle.join(20)
    time.sleep(0.5)
    s = status(fppd)
    assert s.get("status_name") == "idle", \
        f"still {s.get('status_name')} {s.get('current_playlist', {}).get('playlist')!r} after the stop"


def test_a_stop_drops_an_insert_still_waiting_to_start(fppd):
    """A playlist inserted to play after the current item, then Stop Now
    before that item ends: the insert goes with the stopped playlist, and the
    next playlist started plays without it.

    Regression: 416e319ec. The pending insert outlived the stop, and the
    next playlist started ran it after its first entry.
    """
    fppd.write("playlists/P.json", playlist("P", main=[step(1), pause(1), step(2), pause(60)]))
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [],
                                    "mainPlaylist": [step(7)], "leadOut": []})
    fppd.start()
    start(fppd, "P")
    wait_trace(fppd, "12")
    # The step has run but may still be the current entry for a moment, and
    # an insert after a finished entry starts on the next tick: Stop Now
    # would then stop Q (one level, as it is meant to) and P would resume.
    # Insert once P is in the 60 s pause, so the insert is still waiting.
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("type") == "pause",
                  what="P's 60 s pause")
    fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
    fppd.command("Stop Now")
    wait_idle(fppd)
    start(fppd, "P")
    fppd.wait_for(lambda: (trace(fppd) or "").endswith("2"), what="P's second entry")
    assert trace(fppd) == "12", "Q ran inside the new P: " + trace(fppd)
    assert status(fppd)["current_playlist"]["playlist"] == "P"
    fppd.command("Stop Now")
    wait_idle(fppd)
