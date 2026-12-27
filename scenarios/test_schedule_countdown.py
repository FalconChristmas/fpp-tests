"""The "Playlist will start in ..." command presets (PLAYLIST_START_TMINUS_*):
which starts they count down to, and that each runs once."""

import datetime
import fcntl
import os
import threading
import time

import pytest

from show import status
from test_command_presets import variable
from test_playlist_entries import pause, playlist
from test_playlist_presets import preset
from test_schedule_calendar import YEAR, ZONE, entry, fppd_clock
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
    The "will start in 6 seconds" preset still runs once, and none twice. (A
    busy machine can make the scheduler miss a second: the others may be 0.)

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
    assert ran[6] == 1 and max(ran.values()) == 1, f"runs of each preset, by seconds to go: {ran}"


@pytest.mark.parametrize("back_to, runs", [("19:59:58", 1), ("19:59:50", 2)],
                         ids=["back_a_few_seconds", "back_more_than_five"])
def test_a_countdown_preset_after_the_clock_is_set_back(fppd, back_to, runs):
    """The clock is set back just after the one-minute preset of a 20:01
    show ran, and 20:00:00 comes round again. After a few seconds back it is
    the same minute to go, and the preset doesn't run again (the control).
    After more than 5, the clock was wrong and is right now: it runs again.

    Regression: af8fbb6c6a (FalconChristmas/fpp#3369). The second the preset
    had run for was still remembered when the clock came round to it."""
    day = datetime.date(YEAR, 6, 1)
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(60)]))
    fppd.write("config/commandPresets.json", {"commands": preset(
        "PLAYLIST_START_TMINUS_060",
        ("Set Variable", "ran", "Expression", "", "1", "0", "100", "=ran+1", "false"))})
    fppd.write("config/schedule.json", [entry(7, "20:01:00", "21:00:00")])
    fppd.start(fake_time=f"{day} 19:50:00", tz=ZONE)
    fppd.command("Set Variable", "ran", "Value", "0")
    fppd.set_clock(f"{day} 19:59:55")
    fppd.wait_for(lambda: float(variable(fppd, "ran")) == 1, timeout=20, interval=0.1, what="the one-minute preset")
    fppd.set_clock(f"{day} {back_to}")
    assert fppd_clock(fppd).time() < datetime.time(20, 0), "set back too late to see 20:00:00 again"
    fppd.wait_for(lambda: fppd_clock(fppd).time() >= datetime.time(20, 0, 3), timeout=40, interval=0.25,
                  what="the clock to pass 20:00:00 again")
    ran = float(variable(fppd, "ran"))
    assert ran == runs, f"the one-minute preset ran {ran:g} times"


def test_countdown_presets_after_a_step_back_while_a_playlist_loads(fppd):
    """The clock is set back while "Start Playlist At Item" loads a playlist
    the schedule has now. Once that is loaded, the command looks at the
    schedule again with the time it read before the step; the countdown
    presets still run at the right time after that.

    Regression: 67fc50fbeb (FalconChristmas/fpp#3369). That look stored the
    old time as the last second counted, and every countdown preset was
    dropped until the clock was there again."""
    day = datetime.date(YEAR, 6, 1)
    for name in ("Show", "Late"):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(600)]))
    fppd.write("config/commandPresets.json", {"commands": preset("PLAYLIST_START_TMINUS_060", note("Next"))})
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "21:00:00", repeat=1),
                                        entry(7, "20:00:00", "22:00:00", playlist="Late")])
    fppd.start(fake_time=f"{day} 19:40:00", tz=ZONE)
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="Show to play")
    fppd.command("Stop Now")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", what="Show to stop")

    fppd.set_clock(f"{day} 19:59:51")
    with open(os.path.join(fppd.media, "playlists", "Show.json")) as f:
        fcntl.flock(f, fcntl.LOCK_EX)  # the start waits for this to read it
        start = threading.Thread(target=fppd.command, args=("Start Playlist At Item", "Show", "1", "true"))
        start.start()
        time.sleep(1)
        assert start.is_alive(), "the start didn't wait for the playlist file"
        fppd.set_clock(f"{day} 19:50:00")
        # fppd doesn't answer /fppd/status while a playlist loads.
        fppd.wait_for(lambda: "Clock stepped back" in fppd.log(), timeout=20, interval=0.25,
                      what="the scheduler to see the clock set back")
        time.sleep(1)
    start.join(20)
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="Show to play again")
    fppd.set_clock(f"{day} 19:58:57")
    fppd.wait_for(lambda: variable(fppd, "Next") == "Late", timeout=20, what="the one-minute preset of Late")
