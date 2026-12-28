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


def start_show(fppd, schedule, now, late=600):
    """fppd with its clock at `now`, in the middle of the scheduled playlist
    Show. Late is `late` seconds long."""
    for name, seconds in (("Show", 600), ("Late", late)):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(seconds)]))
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


def start_playlists(fppd, clock, entries, late_once=0):
    """fppd with its clock at `clock` and a schedule of playlists that stop
    hard: Show and Late, the first one with priority. With `late_once` Late
    doesn't repeat and is that many seconds long."""
    schedule = [entry(7, start, end, playlist=name, stopType=1, repeat=0 if late_once and name == "Late" else 1)
                for name, start, end in entries]
    start_show(fppd, schedule, f"{DAY} {clock}", late=late_once or 600)


def plays(fppd, name, timeout=15):
    fppd.wait_for(lambda: status(fppd).get("current_playlist", {}).get("playlist") == name,
                  timeout=timeout, interval=0.2, what=f"{name or 'nothing'} to play")


def on_now(fppd):
    """What plays until when: the playlist the player plays, with the player's
    stop time, and any the schedule still has to start."""
    now = clock_now(fppd)
    return [(i["args"][0], datetime.datetime.fromtimestamp(i["endTime"], TZ).strftime("%H:%M:%S"))
            for i in fppd.get("/fppd/schedule")["schedule"]["items"] if i["startTime"] <= now < i["endTime"]]


def stays(fppd, name, seconds):
    """`name` plays, or nothing, and nothing else for that long."""
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        got = status(fppd).get("current_playlist", {}).get("playlist")
        assert got == name, f"{got or 'nothing'} plays at {clock_now(fppd)}, not {name or 'nothing'}"
        time.sleep(0.3)


@pytest.mark.parametrize("extended, end", [("show", "12:10:20"), ("longer_playlist", "12:11:20")],
                         ids=["show", "longer_playlist"])
def test_a_playlist_behind_a_show_ends_once(fppd, extended, end):
    """Late, on from 11:50 to 12:10, is interrupted by Show from 12:01 to
    12:02 and starts again after it. A first extension of a minute, with a
    limit that ends long before 12:10, is made while Show plays, or while
    Late plays before it, which then goes on until 12:11. The schedule is
    saved once that limit is over, and shortly before Late's end Extend
    Schedule by 20 s with a Limit of a minute. Late stops 20 s later, and is
    not started again.

    Regression: 8f2126db20 (fpp#3400). The first minute counted for Late's
    end in the schedule although the player wasn't playing it, or played it
    in an earlier run: it came back until 12:11:20. 5a548a4427 keeps a minute
    that Late itself was given for the time after the show."""
    start_playlists(fppd, "12:00:50", [("Show", "12:01:00", "12:02:00"), ("Late", "11:50:00", "12:10:00")])
    if extended == "longer_playlist":
        assert fppd.command("Extend Schedule", "60", "5") == "Schedule Updated"
    plays(fppd, "Show")
    show_end = "12:02:00"
    if extended == "show":
        assert fppd.command("Extend Schedule", "60", "90") == "Schedule Updated"
        show_end = "12:03:00"
    shortly_before(fppd, f"{DAY} {show_end}")
    plays(fppd, "Late")
    reload_schedule(fppd)
    shortly_before(fppd, f"{DAY} {end[:-2]}00")
    extend_all(fppd, [(20, 60)])
    assert on_now(fppd) == [("Late", end)]
    shortly_before(fppd, f"{DAY} {end}")
    plays(fppd, "")
    stays(fppd, "", 5)


def test_a_playlist_that_was_shortened_does_not_come_back(fppd):
    """Show, on until 12:10, is shortened to 12:01 without a Limit, and Late
    starts. Extending Late, with a Limit that reaches 12:10, doesn't bring
    Show back.

    Regression: 8f2126db20 (fpp#3400). The schedule didn't know that Show
    was over, moved its end and started it again."""
    start_playlists(fppd, "12:00:50", [("Show", "12:00:00", "12:10:00"), ("Late", "11:50:00", "12:30:00")])
    assert status(fppd)["current_playlist"]["playlist"] == "Show"
    assert fppd.command("Extend Schedule", "-540") == "Schedule Updated"
    plays(fppd, "Late")
    assert fppd.command("Extend Schedule", "60", "900") == "Schedule Updated"
    stays(fppd, "Late", 5)


def test_taking_an_extension_back_without_a_limit_ends_the_playlist(fppd):
    """Show ends at 12:02. It is extended by a minute with a Limit, and just
    after 12:02 that is taken back without one: it stops, and stays stopped.

    Regression: 8f2126db20 (fpp#3400). The schedule didn't know about an
    extension without a Limit and played Show again until 12:03."""
    start_playlists(fppd, "12:01:40", [("Show", "12:00:00", "12:02:00")])
    extend_all(fppd, [(60, 300)])
    assert on_now(fppd) == [("Show", "12:03:00")]
    wait_clock(fppd, f"{DAY} 12:02:02")
    assert fppd.command("Extend Schedule", "-60") == "Schedule Updated"
    plays(fppd, "")
    stays(fppd, "", 5)


def test_an_extension_in_the_second_a_playlist_ends_leaves_it_ended(fppd):
    """Show ends at 12:01 and Late starts. A command at 12:01 extends the
    schedule: Late plays longer, and Show doesn't come back.

    Regression: 8f2126db20 (fpp#3400). An entry that ended in that very
    second still counted as running."""
    start_show(fppd, [entry(7, "12:00:00", "12:01:00", stopType=1),
                      entry(7, "12:01:00", "12:10:00", playlist="Late", stopType=1),
                      entry(7, "12:01:00", "12:01:00", playlist="", command="Extend Schedule",
                            args=["60", "3600"], repeat=0)], f"{DAY} 12:00:50")
    plays(fppd, "Late", timeout=20)
    fppd.wait_for(lambda: ("Late", "12:11:00") in on_now(fppd), timeout=6, interval=0.2,
                  what="the command to extend Late")
    stays(fppd, "Late", 5)
    assert on_now(fppd) == [("Late", "12:11:00")]


def test_extensions_during_an_inserted_playlist_count_for_the_scheduled_one(fppd):
    """While a playlist is inserted into Show, which is on until 12:10, Show is
    extended, and then shortened to 12:01 without a Limit. Both stop then and
    Late plays. When that is stopped by hand, Show doesn't come back.

    Regression: 8f2126db20 (fpp#3400). The schedule didn't know that Show
    was over, and started it again until 12:10."""
    fppd.write("playlists/Insert.json", playlist("Insert", main=[pause(600)]))
    start_playlists(fppd, "12:00:40", [("Show", "12:00:00", "12:10:00"), ("Late", "11:50:00", "12:30:00")])
    fppd.command("Insert Playlist Immediate", "Insert", "0", "0", "false")
    plays(fppd, "Insert")
    extend_all(fppd, [(60, 5), (60, 3600)])
    assert on_now(fppd)[0] == ("Insert", "12:12:00")
    assert fppd.command("Extend Schedule", "-660") == "Schedule Updated"
    plays(fppd, "Late", timeout=25)
    fppd.command("Stop Now")
    plays(fppd, "")
    stays(fppd, "", 5)


def times(fppd, entry_id):
    """When the schedule has an entry today, as (start, end)."""
    clock = lambda t: datetime.datetime.fromtimestamp(t, TZ).strftime("%Y-%m-%d %H:%M:%S")
    found = [(clock(i["startTime"]), clock(i["endTime"]))
             for i in fppd.get("/fppd/schedule")["schedule"]["items"] if i["id"] == entry_id]
    return [(a[11:], b[11:]) for a, b in found if a.startswith(DAY)]


def gone(fppd, entry_id):
    fppd.wait_for(lambda: not times(fppd, entry_id), timeout=6, interval=0.2,
                  what=f"entry {entry_id} to be skipped today")


@pytest.mark.parametrize("back, moved_to, loaded", [
    ([75], "12:10:00", True),
    ([60], "12:09:45", True),
    ([75], "12:10:00", False),
    ([5, 5, 50], "12:09:45", True),
], ids=["all_of_it", "part_of_it", "before_the_schedule_is_loaded", "in_steps"])
def test_undoing_a_shortening_brings_a_command_back(fppd, back, moved_to, loaded):
    """A command is due at 12:10:00. At 12:09:05 Extend Schedule by -75 s
    moves it to 12:08:45, which has passed, so it is skipped. Taking all or
    part of that back puts it at a time still to come, and it runs then.

    Regression: 5a548a4427 (fpp#3400). It counted as one that had run at
    12:08:45 and stayed there. (Before b501bca726 it came back.)"""
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), command_entry("12:10:00")], f"{DAY} 12:09:05")
    assert fppd.command("Extend Schedule", "-75", "14400") == "Schedule Updated"
    if loaded:
        gone(fppd, 1)
    for seconds in back[:-1]:
        extend_all(fppd, [(seconds, 14400)])
        assert times(fppd, 1) == [], "the command is back at a time that has passed"
    extend(fppd, back[-1], 14400, 1, f"{DAY} {moved_to}")
    shortly_before(fppd, f"{DAY} {moved_to}")
    runs_at(fppd, f"{DAY} {moved_to}")


def test_a_command_that_ran_early_is_not_run_again(fppd):
    """A command due at 12:02:05 is moved to 12:01:05 and runs then. Undoing
    that doesn't run it a second time at 12:02:05.

    Regression: b501bca726 (fpp#3400). Undoing it put the command back at
    12:02:05."""
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), command_entry("12:02:05")], f"{DAY} 12:00:05")
    extend(fppd, -60, 3600, 1, f"{DAY} 12:01:05")
    shortly_before(fppd, f"{DAY} 12:01:05")
    runs_at(fppd, f"{DAY} 12:01:05")
    fppd.command("Set Variable", "ran", "Value", "once")
    extend_all(fppd, [(60, 3600)])
    shortly_before(fppd, f"{DAY} 12:02:05")
    wait_clock(fppd, f"{DAY} 12:02:08")
    assert variable(fppd, "ran") == "once", "the command ran again"


@pytest.mark.parametrize("seconds", [75, 720], ids=["start_has_passed", "end_has_passed_too"])
def test_undoing_a_shortening_brings_a_waiting_playlist_back(fppd, seconds):
    """Late, 12:10 to 12:20, waits behind Show. At 12:09:05 Extend Schedule
    moves its start, or all of it, to a time that has passed. Undoing that
    puts it back at 12:10 to 12:20.

    Regression: 5a548a4427 (fpp#3400). What had been moved into the past stayed
    there. (Before b501bca726 it came back.)"""
    start_playlists(fppd, "12:09:05", [("Show", "12:00:00", "13:00:00"), ("Late", "12:10:00", "12:20:00")])
    assert fppd.command("Extend Schedule", str(-seconds), "14400") == "Schedule Updated"
    fppd.wait_for(lambda: times(fppd, 1) == ([("12:08:45", "12:18:45")] if seconds == 75 else []),
                  timeout=6, interval=0.2, what="Late to move")
    assert fppd.command("Extend Schedule", str(seconds), "14400") == "Schedule Updated"
    fppd.wait_for(lambda: times(fppd, 1) == [("12:10:00", "12:20:00")], timeout=6, interval=0.2,
                  what="Late to be back at its own times")


def test_undoing_a_shortening_does_not_play_a_playlist_again(fppd):
    """Late, 12:10 to 12:20 and without repeat, starts at once when it is
    moved to 12:08:45, and ends after 5 s. Undoing the move while Show plays
    on doesn't play it a second time, now or at 12:10.

    Regression: b501bca726 (fpp#3400). It went back to 12:10. From then until
    5a548a4427 it started again at once, as its end had moved."""
    start_playlists(fppd, "12:09:05", [("Late", "12:10:00", "12:20:00"), ("Show", "12:00:00", "13:00:00")],
                    late_once=5)
    assert fppd.command("Extend Schedule", "-75", "14400") == "Schedule Updated"
    plays(fppd, "Late")
    plays(fppd, "Show")
    assert fppd.command("Extend Schedule", "75", "14400") == "Schedule Updated"
    stays(fppd, "Show", 4)
    assert times(fppd, 0) == [], "Late is planned again"
    shortly_before(fppd, f"{DAY} 12:10:00")
    stays(fppd, "Show", 11)


def test_an_extension_counts_only_for_the_playlist_that_plays(fppd):
    """Late runs from 16:00 to 22:30, with Show on top of it from 20:00 to
    20:30. Extending Show by 15 minutes says nothing about Late's end: when
    Late is extended by 5 minutes at 22:00, it ends at 22:35, and the
    schedule doesn't start it again.

    Regression: 8f2126db20 (fpp#3400). The schedule had it end at 22:50."""
    start_playlists(fppd, "20:00:05", [("Show", "20:00:00", "20:30:00"), ("Late", "16:00:00", "22:30:00")])
    extend_all(fppd, [(900, 3600)])
    assert sorted(on_now(fppd)) == [("Late", "22:30:00"), ("Show", "20:45:00")]
    fppd.set_clock(f"{DAY} 22:00:00")
    plays(fppd, "Late")
    extend_all(fppd, [(300, 3600)])
    assert on_now(fppd) == [("Late", "22:35:00")]
    shortly_before(fppd, f"{DAY} 22:35:00")
    plays(fppd, "")
    stays(fppd, "", 5)


def test_shortening_one_run_leaves_the_others(fppd):
    """Show starts every 30 minutes from 12:00 to 14:00. Shortening the first
    run by 10 minutes, without a Limit, ends that one at 12:20; the last one
    is still 13:30 to 14:00.

    Regression: 5a548a4427 (fpp#3400). The last run ended at 13:50."""
    start_show(fppd, [entry(7, "12:00:00", "14:00:00", repeat=3000)], f"{DAY} 12:00:05")
    extend_all(fppd, [(-600, 0)])
    assert show_ends(fppd) == "12:20"
    assert times(fppd, 0) == [("12:00:00", "12:20:00"), ("12:30:00", "13:00:00"),
                              ("13:00:00", "13:30:00"), ("13:30:00", "14:00:00")]


def test_undoing_a_shortening_keeps_the_times_of_repeated_commands(fppd):
    """A command every 10 minutes from 12:10 to 12:40. Moved back 75 s at
    12:09:05, its first time has passed; undone, it runs at 12:10 again and
    not from 12:18:45 on.

    Regression: 5a548a4427 (fpp#3400). The start stayed at 12:08:45."""
    tick = command_entry("12:10:00")
    tick.update(endTime="12:40:00", repeat=1000)
    start_show(fppd, [entry(7, "12:00:00", "13:00:00"), tick], f"{DAY} 12:09:05")
    assert fppd.command("Extend Schedule", "-75", "14400") == "Schedule Updated"
    fppd.wait_for(lambda: f"{DAY} 12:18:45" in starts(fppd, 1), timeout=6, interval=0.2, what="the command to move")
    assert f"{DAY} 12:08:45" not in starts(fppd, 1), "a time that has passed is still planned"
    extend(fppd, 75, 14400, 1, f"{DAY} 12:10:00")
    assert starts(fppd, 1)[:3] == [f"{DAY} 12:10:00", f"{DAY} 12:20:00", f"{DAY} 12:30:00"]


@pytest.mark.parametrize("repeat", [1, 0], ids=["repeating", "once"])
def test_a_playlist_finishing_its_last_song_is_not_started_again(fppd, repeat):
    """Show stops gracefully at 12:01, and its last item goes on until about
    12:01:15. An extension while it does leaves it stopping: it ends then,
    and doesn't start again.

    Regression: 5a548a4427 (fpp#3400). The schedule moved Show's end to 12:02,
    and it was played again from the beginning."""
    fppd.write("playlists/Show.json", playlist("Show", main=[pause(25)]))
    fppd.write("config/schedule.json", [entry(7, "12:00:00", "12:01:00", repeat=repeat)])
    fppd.start(fake_time=f"{DAY} 12:00:50", tz=ZONE)
    plays(fppd, "Show")
    fppd.wait_for(lambda: "stopping" in status(fppd).get("status_name"), timeout=15, interval=0.2,
                  what="Show to stop gracefully")
    assert fppd.command("Extend Schedule", "60", "300") == "Schedule Updated"
    plays(fppd, "", timeout=25)
    stays(fppd, "", 5)


def test_undoing_a_shortening_brings_the_other_runs_back(fppd):
    """Show starts every 10 minutes from 12:00 to 12:40. At 12:25:05 Extend
    Schedule by -15 minutes ends the run that plays, and leaves no time for
    another one. Undoing that while Late plays brings back the run at 12:30.

    Regression: b476daecd6 (fpp#3400). The end of all runs stayed at 12:25, so
    Late went on. (Before b501bca726 it came back.)"""
    for name in ("Show", "Late"):
        fppd.write(f"playlists/{name}.json", playlist(name, main=[pause(600)]))
    fppd.write("config/schedule.json", [entry(7, "12:00:00", "12:40:00", repeat=1000, stopType=1),
                                        entry(7, "11:50:00", "13:30:00", playlist="Late", stopType=1)])
    fppd.start(fake_time=f"{DAY} 12:25:05", tz=ZONE)
    plays(fppd, "Show")
    assert fppd.command("Extend Schedule", "-900", "14400") == "Schedule Updated"
    plays(fppd, "Late")
    gone(fppd, 0)
    assert fppd.command("Extend Schedule", "900", "14400") == "Schedule Updated"
    fppd.wait_for(lambda: times(fppd, 0)[-1:] == [("12:30:00", "12:40:00")], timeout=6, interval=0.2,
                  what="the run at 12:30 to be back")
    shortly_before(fppd, f"{DAY} 12:30:00")
    stays(fppd, "Late", 4)
    plays(fppd, "Show")


def test_a_later_extension_does_not_bring_a_skipped_command_back(fppd):
    """A command due at 12:10 is skipped: at 12:09:05 Extend Schedule by -75 s
    moves it to a time that has passed. An extension of an hour at 12:40 has
    nothing to do with it, as its own time has passed too.

    Regression: b476daecd6 (fpp#3400). The command was planned at 13:08:45, in
    the middle of the show. (Before b501bca726 it wasn't.)"""
    start_show(fppd, [entry(7, "12:00:00", "14:00:00"), command_entry("12:10:00")], f"{DAY} 12:09:05")
    assert fppd.command("Extend Schedule", "-75", "600") == "Schedule Updated"
    gone(fppd, 1)
    fppd.set_clock(f"{DAY} 12:40:00")
    extend_all(fppd, [(3600, 600)])
    assert show_ends(fppd) == "14:58"
    assert times(fppd, 1) == [], "the command is planned again"


@pytest.mark.parametrize("late, seconds, back", [
    ({"startTime": "12:09:35", "endTime": "12:20:00"}, 20, [("12:09:35", "12:20:00")]),
    ({"startTime": "12:09:35", "endTime": "12:10:00"}, 45, [("12:09:35", "12:10:00")]),
    ({"startTime": "12:10:00", "endTime": "12:20:00", "repeat": 500}, 45,
     [("12:10:00", "12:15:00"), ("12:15:00", "12:20:00")]),
], ids=["start_of_a_waiting_playlist", "end_of_a_waiting_playlist", "start_of_a_repeating_one"])
def test_undoing_works_until_the_own_time_has_passed(fppd, late, seconds, back):
    """Late waits behind Show. At 12:09:05 Extend Schedule moves its start or
    end to 12:09:15, which passes while Show plays. Undoing that puts Late back
    at its own times, as those are still ahead.

    Regression: b476daecd6 (fpp#3400). A time that had passed was over, also for
    a playlist that hadn't played. (Before b501bca726 it came back.)"""
    schedule = [entry(7, "12:00:00", "13:00:00", stopType=1), entry(7, "", "", playlist="Late", stopType=1)]
    schedule[1].update(late)
    start_show(fppd, schedule, f"{DAY} 12:09:05")
    assert fppd.command("Extend Schedule", str(-seconds), "14400") == "Schedule Updated"
    wait_clock(fppd, f"{DAY} 12:09:18")
    assert times(fppd, 1) != back, "the extension didn't move Late"
    assert fppd.command("Extend Schedule", str(seconds), "14400") == "Schedule Updated"
    time.sleep(2.5)  # loaded on the scheduler's next pass
    assert times(fppd, 1) == back
