"""The "Playlist will start in ..." command presets (PLAYLIST_START_TMINUS_*):
which starts they count down to, and that each runs once."""

import time

import pytest

from show import status
from test_command_presets import variable
from test_playlist_entries import pause, playlist
from test_playlist_presets import preset
from test_scheduler import reload_schedule, schedule_entry, wall_of, window


def clock_offset():
    return time.time() - time.monotonic()


def note(name):
    """A preset command that stores which playlist the preset ran for."""
    return "Set Variable", name, "Value", "%PLAYLIST_NAME%", "1", "0", "100", ""


def command_entry(at):
    e = schedule_entry("", at, at, repeat=0)
    e.update(command="Set Variable", args=["other", "Value", "ran"])
    return e


@pytest.mark.parametrize("what, at", [("command", 155), ("command", 30), ("playlist", 30)],
                         ids=["command_after_the_start", "command_before_it", "playlist_before_it"])
def test_the_countdown_runs_with_another_entry_before_the_playlist(fppd, what, at):
    """The two-minute preset runs two minutes before a scheduled playlist,
    whether or not a scheduled command or another playlist comes in between.

    Regression: 215b7e90cf (FalconChristmas/fpp#3328). The scheduler counted
    down to the first future time in the schedule only."""
    for name in ("Show", "Other"):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(60)]))
    fppd.write("config/commandPresets.json", {"commands": preset("PLAYLIST_START_TMINUS_120", note("Next"))})
    fppd.start()
    start, end = window(125, 600)
    other = window(at, at + 60)
    fppd.write("config/schedule.json", [
        schedule_entry("Show", start, end),
        command_entry(other[0]) if what == "command" else schedule_entry("Other", *other)])
    reload_schedule(fppd)
    due = wall_of(start) - 120
    assert due - time.monotonic() > 2, "too late for the two-minute preset"
    time.sleep(due + 3 - time.monotonic())
    assert len(fppd.get("/fppd/schedule")["schedule"]["items"]) == 2
    assert variable(fppd, "Next") == "Show", "the two-minute preset did not run"


def test_a_repeating_entry_counts_down_to_its_next_start_only(fppd):
    """An entry that repeats every 5 minutes: five minutes before its next
    start its five-minute preset runs, and not the ten-minute one for the
    start after that.

    Guards 215b7e90cf, which made the scheduler look past the next start."""
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(60)]))
    fppd.write("config/commandPresets.json", {"commands":
               preset("PLAYLIST_START_TMINUS_300", note("Five")) +
               preset("PLAYLIST_START_TMINUS_600", note("Ten"))})
    fppd.start()
    start, end = window(305, 1500)
    fppd.write("config/schedule.json", [schedule_entry("Show", start, end, repeat=500)])
    reload_schedule(fppd)
    fppd.wait_for(lambda: variable(fppd, "Five") == "Show", timeout=15, what="the five-minute preset to run")
    time.sleep(2)
    assert variable(fppd, "Ten") is None, "the ten-minute preset ran for the start after the next one"


SECONDS = range(1, 10)


def count_down(fppd, stop_at):
    """Schedules Show 15 s ahead while Pre plays, and returns how often each
    countdown preset ran, by seconds to go. None if this machine's clock was
    set meanwhile: a second then comes twice, or not at all."""
    offset = clock_offset()
    for n in SECONDS:
        fppd.command("Set Variable", f"t{n}", "Value", "0")
    start, end = window(15, 600)
    fppd.write("config/schedule.json", [schedule_entry("Show", start, end)])
    reload_schedule(fppd)
    fppd.command("Start Playlist", "Pre", "false", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="Pre to play")
    due = wall_of(start)
    if stop_at:
        # In the middle of the second, after the scheduler's own look in it.
        time.sleep(due - stop_at + 0.5 - time.monotonic())
        fppd.command("Stop Now")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=2, what="Pre to stop")
    time.sleep(due + 2 - time.monotonic())
    ran = {n: int(float(variable(fppd, f"t{n}"))) for n in SECONDS}
    return ran if abs(clock_offset() - offset) < 0.2 else None


@pytest.mark.parametrize("stop_at", [None, 6], ids=["left_playing_until_then", "stopped_6_s_before"])
def test_each_countdown_preset_runs_once(fppd, stop_at):
    """A playlist is stopped by hand 6 s before the scheduled one starts.
    Each "will start in N seconds" preset still runs once.

    Regression: 3d29a1812b (FalconChristmas/fpp#3369). The scheduler looks at
    the schedule once more when a playlist has stopped, and counted down
    again for the second it had just done."""
    for name in ("Show", "Pre"):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(60)]))
    presets = []
    for n in SECONDS:
        presets += preset(f"PLAYLIST_START_TMINUS_{n:03d}",
                          ("Set Variable", f"t{n}", "Expression", "", "1", "0", "100", f"=t{n}+1", "false"))
    fppd.write("config/commandPresets.json", {"commands": presets})
    fppd.start()
    for _ in range(4):
        ran = count_down(fppd, stop_at)
        if ran:
            break
        fppd.command("Stop Now")
    else:
        pytest.skip("this machine's clock was set during every try")
    assert ran == {n: 1 for n in SECONDS}, f"runs of each preset, by seconds to go: {ran}"
