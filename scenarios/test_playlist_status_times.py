"""The elapsed and remaining time /fppd/status gives for the current entry:
of an entry whose length isn't known, and of one held by Pause Playlist."""

import time

import pytest

from test_playlist_commands import start, status_name, wait_idle
from test_playlist_entries import pause, playlist, script, status


def wait_into(fppd, kind, seconds):
    """Wait until an entry of type `kind` has run for `seconds`; the status."""
    def there():
        s = status(fppd)
        if s.get("current_playlist", {}).get("type") == kind and int(s["seconds_elapsed"]) >= seconds:
            return s
    return fppd.wait_for(there, timeout=10, interval=0.1, what=f"{seconds} s of the {kind} entry")


def times(s):
    return int(s["seconds_elapsed"]), int(s["seconds_remaining"]), s["time_remaining"]


@pytest.mark.parametrize("kind", ["pause", "script"])
def test_time_remaining_of_an_entry(fppd, kind):
    """2 s into an entry the time remaining is what is left of its length,
    and 0 for a script, whose length isn't known.

    Regression: 3f24822764. The script's 0 minus the time elapsed was worked
    out in unsigned numbers: "14714 days, 05:45:17" remaining.
    """
    if kind == "script":
        script(fppd, "wait.sh", "#!/bin/bash\nsleep 6\n")
        entry = {"type": "script", "enabled": 1, "playOnce": 0, "scriptName": "wait.sh",
                 "scriptArgs": "", "blocking": True}
    else:
        entry = pause(6)
    fppd.write("playlists/P.json", playlist("P", main=[entry]))
    fppd.start()
    start(fppd, "P")
    elapsed, remaining, shown = times(wait_into(fppd, kind, 2))
    if kind == "script":
        assert (remaining, shown) == (0, "00:00")
    else:
        # Both are rounded down.
        assert elapsed + remaining in (5, 6) and shown == f"00:0{remaining}"
    fppd.command("Stop Now")
    wait_idle(fppd)


def test_times_of_a_pause_entry_stand_still_while_the_playlist_is_paused(fppd):
    """Pause Playlist holds a pause entry's elapsed and remaining time, and
    Resume Playlist goes on from there.

    Regression: 1e6f7e67cc. The time spent paused counted as elapsed, also
    after the resume: held for longer than its length, the entry had nothing
    left while it had 4 s to go.
    """
    fppd.write("playlists/P.json", playlist("P", main=[pause(6)]))
    fppd.start()
    start(fppd, "P")
    wait_into(fppd, "pause", 2)
    fppd.command("Pause Playlist")
    assert status_name(fppd) == "paused"
    held = times(status(fppd))
    time.sleep(6)
    still = times(status(fppd))
    fppd.command("Resume Playlist")
    resumed = times(status(fppd))
    t0 = time.monotonic()
    wait_idle(fppd)
    left = time.monotonic() - t0
    # The entry itself always had the right time left; the control.
    assert held[1] - 1 < left < held[1] + 3, f"{left:.1f} s left after {held}"
    assert still == held
    assert resumed[0] in (held[0], held[0] + 1) and resumed[1] in (held[1], held[1] - 1), \
        f"(elapsed, remaining, shown) was {held} while paused and {resumed} after the resume"
