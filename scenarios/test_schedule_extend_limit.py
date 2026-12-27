"""Extend Schedule with a Limit: the schedule's events within the next Limit
seconds are moved by the same amount, and stay moved."""

import datetime
import time
from zoneinfo import ZoneInfo

import pytest

from test_command_presets import variable
from test_playlist_entries import pause, playlist
from test_schedule_calendar import YEAR, ZONE, entry
from test_scheduler import playing, reload_schedule, scheduled_show, status

TZ = ZoneInfo(ZONE)
DAY = f"{YEAR}-06-10"


def test_extending_does_not_move_the_start_of_the_run_in_progress(fppd):
    """With a Limit, Extend Schedule moves what is still to come; the
    scheduled playlist already running keeps its start, so the schedule shows
    one run of it, not that and a second one starting in the future.

    Regression: 8f1a4d91e. The start was moved whenever the limit lay ahead,
    for events already begun too, leaving a phantom run after the real one."""
    scheduled_show(fppd, -60, 600)
    fppd.start()
    fppd.wait_for(lambda: playing(fppd), timeout=30, interval=0.5, what="the scheduled playlist")
    before = [i["startTime"] for i in fppd.get("/fppd/schedule")["schedule"]["items"]]
    assert fppd.command("Extend Schedule", "120", "3600") == "Schedule Updated"
    time.sleep(4)  # the schedule reloads on the scheduler's next pass
    got = fppd.get("/fppd/schedule")["schedule"]["items"]
    assert [i["startTime"] for i in got] == before and len(before) == 1, \
        f"before {before}; after {[(i['startTimeStr'], i['endTimeStr']) for i in got]}"
    assert status(fppd).get("status_name") == "playing"


def starts(fppd, entry_id):
    """The start times the schedule holds for one entry."""
    return [datetime.datetime.fromtimestamp(i["startTime"], TZ).strftime("%Y-%m-%d %H:%M:%S")
            for i in fppd.get("/fppd/schedule")["schedule"]["items"] if i["id"] == entry_id]


def start_show(fppd, schedule, now):
    """fppd with its clock at `now`, in the middle of the scheduled playlist
    Show."""
    for name in ("Show", "Late"):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(600)]))
    fppd.write("config/schedule.json", schedule)
    fppd.start(fake_time=now, tz=ZONE)
    fppd.wait_for(lambda: playing(fppd), timeout=15, what="the scheduled playlist to start")


def clock_now(fppd):
    """fppd's own clock, as its status tells it."""
    return status(fppd)["scheduler"]["currentPlaylist"]["currentTime"]


def wait_clock(fppd, when, timeout=30):
    """Wait until fppd's own clock reads `when`."""
    t = datetime.datetime.strptime(when, "%Y-%m-%d %H:%M:%S").replace(tzinfo=TZ).timestamp()
    fppd.wait_for(lambda: clock_now(fppd) >= t,
                  timeout=timeout, interval=0.2, what=f"fppd's clock to reach {when}")


def extend(fppd, seconds, limit, entry_id, moved_to):
    """Extend Schedule, which moves the entry to `moved_to`."""
    assert fppd.command("Extend Schedule", str(seconds), str(limit)) == "Schedule Updated"
    fppd.wait_for(lambda: moved_to in starts(fppd, entry_id), timeout=6, interval=0.2,
                  what=f"entry {entry_id} to move to {moved_to}")


def command_entry(at):
    return entry(7, at, at, playlist="", command="Set Variable", args=["ran", "Value", "yes"], repeat=0)


def runs_at(fppd, when):
    """The moved command, entry 1, has run once the clock is a little past
    `when`, and not long before."""
    at = datetime.datetime.strptime(when, "%Y-%m-%d %H:%M:%S")
    wait_clock(fppd, str(at - datetime.timedelta(seconds=2)))
    assert variable(fppd, "ran") is None, f"the command ran before {when}"
    try:
        fppd.wait_for(lambda: variable(fppd, "ran") == "yes", timeout=10, interval=0.2, what="the command")
    except TimeoutError:
        pytest.fail(f"the command never ran; the schedule has it at {starts(fppd, 1)[:2]}")


def shortly_before(fppd, when):
    """Step fppd's clock to 8 s before `when`: the scenario has a minute to
    set up, and doesn't wait for the rest of it."""
    at = datetime.datetime.strptime(when, "%Y-%m-%d %H:%M:%S") - datetime.timedelta(seconds=8)
    assert clock_now(fppd) < at.replace(tzinfo=TZ).timestamp(), f"past {at} already"
    fppd.set_clock(str(at))


@pytest.mark.parametrize("between", ["nothing", "reload", "second_extend"])
def test_a_moved_command_runs_at_its_new_time(fppd, between):
    """A command due at 12:01:05 and moved to 12:01:20 runs then, also when
    the schedule is loaded again between the two: by a save, or by a second
    extension, which moves it on to 12:01:25. It does not run at its old
    time.

    Regression, but for "nothing": b501bca726 (fpp#3306). Each load worked
    the move out again from the configured time, and only while that was
    ahead: a load after it put the command back at 12:01:05, where it was
    taken for one that had run."""
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), command_entry("12:01:05")], f"{DAY} 12:00:05")
    moved_to = f"{DAY} 12:01:20"
    extend(fppd, 15, 3600, 1, moved_to)
    shortly_before(fppd, f"{DAY} 12:01:05")
    wait_clock(fppd, f"{DAY} 12:01:08")
    if between == "reload":
        reload_schedule(fppd)
    elif between == "second_extend":
        moved_to = f"{DAY} 12:01:25"
        extend(fppd, 5, 3600, 1, moved_to)
    runs_at(fppd, moved_to)


def test_a_moved_command_runs_after_the_limit_is_over(fppd):
    """A command due at 12:01:05, moved to 12:02:05 with a Limit of a minute,
    runs then when the schedule is loaded again after that minute.

    Regression: b501bca726 (fpp#3306). Once the limit was over a load put the
    command back at its old time, which had passed."""
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), command_entry("12:01:05")], f"{DAY} 12:00:06")
    extend(fppd, 60, 60, 1, f"{DAY} 12:02:05")
    shortly_before(fppd, f"{DAY} 12:02:00")  # a step this long loads the schedule
    runs_at(fppd, f"{DAY} 12:02:05")


@pytest.mark.parametrize("clock, command, moved_to", [
    ("23:58:10", "23:59:20", f"{DAY} 23:59:35"),
    ("23:58:42", "23:59:52", f"{YEAR}-06-11 00:00:07"),
], ids=["before_midnight", "past_midnight"])
def test_a_command_moved_past_midnight_runs(fppd, clock, command, moved_to):
    """A command that Extend Schedule moves past midnight runs at its new
    time, as one moved to a time before midnight does.

    Regression, past midnight: b501bca726 (fpp#3306). fppd loads the schedule
    again at midnight by itself, and that load dropped the command."""
    start_show(fppd, [entry(7, "23:00:00", "23:59:58"), command_entry(command)], f"{DAY} {clock}")
    extend(fppd, 15, 3600, 1, moved_to)
    shortly_before(fppd, f"{DAY} {command}")
    runs_at(fppd, moved_to)


def test_a_moved_playlist_waits_for_its_new_time(fppd):
    """A higher-priority playlist due at 12:01:05 and moved to 12:01:20 takes
    over then, not at 12:01:08, when the schedule is saved.

    Regression: b501bca726 (fpp#3306). That load put its start back at
    12:01:05, which had passed, so it started at once."""
    start_show(fppd, [entry(7, "12:01:05", "12:30:00", playlist="Late", stopType=1),
                      entry(7, "12:00:00", "13:00:00", stopType=1)], f"{DAY} 12:00:05")
    extend(fppd, 15, 600, 0, f"{DAY} 12:01:20")
    shortly_before(fppd, f"{DAY} 12:01:05")
    wait_clock(fppd, f"{DAY} 12:01:08")
    reload_schedule(fppd)
    name = lambda: status(fppd).get("current_playlist", {}).get("playlist")
    time.sleep(4)  # loaded on the scheduler's next pass
    assert name() == "Show", "the moved playlist started at the reload"
    fppd.wait_for(lambda: name() == "Late", timeout=15, interval=0.2,
                  what="the moved playlist to start at its new time")


@pytest.mark.parametrize("first, over, want", [
    (None, False, "12:32"),
    ("3600", False, "12:33"),
    ("4", True, "12:32"),
], ids=["one_extension", "two_that_both_move_it", "first_ones_limit_is_over"])
def test_an_extension_whose_limit_is_over_is_not_added_to_the_next(fppd, first, over, want):
    """Extend Schedule 60 with a Limit of 4 s moves nothing, as nothing
    starts within 4 s. Once those are over, Extend Schedule 120 with a Limit
    of an hour moves the 12:30 entry by its own two minutes only.

    Regression, first_ones_limit_is_over: b501bca726 (fpp#3326). The seconds
    were one running total, which the second one applied to its events."""
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), entry(7, "12:30:00", "12:45:00")], f"{DAY} 12:00:05")
    if over:
        assert fppd.command("Extend Schedule", "60", first) == "Schedule Updated"
        time.sleep(int(first) + 2)
        assert starts(fppd, 1)[0] == f"{DAY} 12:30:00", "the first extension moved it"
    elif first:
        extend(fppd, 60, first, 1, f"{DAY} 12:31:00")
    assert fppd.command("Extend Schedule", "120", "3600") == "Schedule Updated"
    time.sleep(4)  # loaded on the scheduler's next pass
    assert starts(fppd, 1)[0] == f"{DAY} {want}:00"


def show_ends(fppd):
    """When the player stops the running playlist."""
    end = status(fppd)["scheduler"]["currentPlaylist"]["actualEndTime"]
    return datetime.datetime.fromtimestamp(end, TZ).strftime("%H:%M")


def extend_all(fppd, extensions):
    for seconds, limit in extensions:
        assert fppd.command("Extend Schedule", str(seconds), str(limit)) == "Schedule Updated"
        time.sleep(2.5)  # loaded on the scheduler's next pass


@pytest.mark.parametrize("seconds, want", [(600, "12:30"), (-600, "12:10")], ids=["extended_again", "taken_back"])
def test_a_second_extension_moves_the_show_and_what_follows_it_together(fppd, seconds, want):
    """The show ends at 12:10, and a command is due then. Extend Schedule
    moves both to 12:20, and a second one within the same quarter of an hour
    moves both again: on to 12:30, or back to 12:10.

    Regression: b83134d6a3. The second one left the command at 12:20, as that
    was past its own limit: ten minutes before the end of the show, or after
    it."""
    start_show(fppd, [entry(7, "12:00:00", "12:10:00"), command_entry("12:10:00")], f"{DAY} 12:00:05")
    extend_all(fppd, [(600, 900)])
    assert (show_ends(fppd), starts(fppd, 1)[0]) == ("12:20", f"{DAY} 12:20:00")
    extend_all(fppd, [(seconds, 900)])
    assert (show_ends(fppd), starts(fppd, 1)[0]) == (want, f"{DAY} {want}:00")


@pytest.mark.parametrize("limits", [(900, 7200), (7200, 60)], ids=["first_ends_before", "second_ends_before"])
def test_an_extended_playlist_that_ends_early_is_not_played_again(fppd, limits):
    """A playlist without repeat, scheduled from 12:00 to 13:00, ends after
    25 s. It is not started again, after two extensions of which only one
    has a limit that reaches 13:00.

    Regression, first_ends_before: b83134d6a3. The schedule's end had moved
    by one extension and the player's by both, so the scheduler took it for
    another run. (Before b501bca726 it used both, which was right.)"""
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(25)]))
    fppd.write("config/schedule.json", [entry(7, "12:00:00", "13:00:00", repeat=0)])
    fppd.start(fake_time=f"{DAY} 12:00:05", tz=ZONE)
    fppd.wait_for(lambda: playing(fppd), timeout=15, what="the scheduled playlist to start")
    started = time.monotonic()
    extend_all(fppd, [(600, limit) for limit in limits])
    assert playing(fppd) and show_ends(fppd) == "13:20"
    # It has ended by then; a second run would go on for 17 s more
    time.sleep(started + 33 - time.monotonic())
    assert not playing(fppd), "the playlist was started again"
