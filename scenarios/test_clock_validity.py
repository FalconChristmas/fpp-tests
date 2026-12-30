"""The scheduler's guard against a clock that is obviously wrong: a box with
no RTC boots with the time its filesystem was last written, and a schedule
run on that time starts the wrong show. fppd holds the scheduler, at
startup and in its main loop, while the clock reads earlier than the latest
FPP release it knows of (the newest release_date in the tree's
rpi-imager/rpi-imager_falcon_player.json)."""

import datetime
import json
import os
import time

TZ = "UTC"


def latest_release(fppd):
    with open(os.path.join(fppd.tree, "rpi-imager", "rpi-imager_falcon_player.json")) as f:
        dates = [e["release_date"] for e in json.load(f)["os_list"] if "release_date" in e]
    return datetime.date.fromisoformat(max(dates))


def install(fppd, day, start, end):
    """A playlist that plays for ten minutes and a daily entry running it
    from `start` to `end`, valid for years either side of `day`."""
    fppd.write("playlists/Show.json", {
        "name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
        "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 600}]})
    fppd.write("config/schedule.json", [{
        "enabled": 1, "day": 7, "playlist": "Show", "startTime": start, "endTime": end,
        "startDate": f"{day.year - 5}-01-01", "endDate": f"{day.year + 5}-12-31",
        "repeat": 0, "stopType": 0}])


def playing(fppd):
    return fppd.get("/fppd/status").get("status_name") == "playing"


def test_scheduler_does_not_start_an_entry_while_the_clock_is_years_behind(fppd):
    """With the clock in 2019, an entry due to start a few seconds after
    fppd is up is not started when its time comes.

    Regression: 827337660. The clock was checked only before the startup
    CheckIfShouldBePlayingNow(); the main loop called ScheduleProc() on every
    pass whatever the clock said, so the first entry to come due on the
    wrong clock started anyway."""
    day = datetime.date(2019, 3, 1)
    install(fppd, day, "12:00:20", "12:30:00")
    fppd.start(fake_time=f"{day.isoformat()} 12:00:10", tz=TZ)
    assert not playing(fppd), "playing before the entry's start time, so this proves nothing"
    assert "Clock appears incorrect" in fppd.log(), fppd.tail()
    time.sleep(16)  # past 12:00:20
    assert not playing(fppd), f"the scheduler started the entry on a 2019 clock\n{fppd.tail()}"


def test_a_clock_months_behind_the_latest_release_is_not_trusted(fppd):
    """With the clock 60 days before the newest FPP release (well inside
    six years of the year fppd was built), an entry already running at startup is not
    started, and the log says the clock is before the release.

    Regression: ef0d1d1d4. The clock counted as valid from six years before
    the build year, so a box that booted on a filesystem time from earlier
    in the same year -- a date no FPP release could be running on -- ran its
    schedule on that time."""
    day = latest_release(fppd) - datetime.timedelta(days=60)
    install(fppd, day, "11:00:00", "13:00:00")
    fppd.start(fake_time=f"{day.isoformat()} 12:00:00", tz=TZ)
    time.sleep(3)
    assert not playing(fppd), f"the scheduler ran on a clock before the latest release\n{fppd.tail()}"
    assert "before release), delaying scheduler start" in fppd.log(), fppd.tail()
    fppd.wait_for(lambda: CLOCK_WARNING in warnings(fppd), timeout=60, what="the clock banner")


CLOCK_WARNING = "System clock not set - scheduler start delayed until time sync"


def warnings(fppd):
    return fppd.get("/fppd/status").get("warnings", [])


def test_no_clock_banner_while_the_scheduler_is_disabled(fppd):
    """With DisableScheduler on and the clock before the newest release,
    there is no "scheduler start delayed" banner: there is no schedule for
    the clock to delay, and "FPP Scheduler is disabled" already shows. The
    wrong clock is still logged. The no-RTC show box runs off an
    FPPD_STARTED preset like this.

    Regression: 89958168c. fppd.cpp raised warning 55 whatever
    DisableScheduler said, so that box carried a banner nobody could
    clear."""
    day = latest_release(fppd) - datetime.timedelta(days=60)
    # An enabled entry, so the missing banner is down to DisableScheduler
    # and not to an empty schedule.
    install(fppd, day, "11:00:00", "13:00:00")
    fppd.settings(DisableScheduler="1")
    fppd.start(fake_time=f"{day.isoformat()} 12:00:00", tz=TZ)
    # The API (and warning 19) come up before the clock check; this line is
    # logged after it.
    fppd.wait_for(lambda: "Starting main processing loop" in fppd.log(), timeout=60, what="the main loop")
    w = warnings(fppd)
    assert "FPP Scheduler is disabled" in w, f"DisableScheduler did not take, so this proves nothing\n{w}"
    assert CLOCK_WARNING not in w, f"clock banner raised with the scheduler disabled\n{fppd.tail()}"
    assert "before release), scheduler is disabled" in fppd.log(), fppd.tail()


def entry(playlist="Show", enabled=1, **extra):
    return {"enabled": enabled, "day": 7, "playlist": playlist, "startTime": "11:00:00",
            "endTime": "13:00:00", "startDate": "2000-01-01", "endDate": "2099-12-31",
            "repeat": 0, "stopType": 0, **extra}


def start_before_release(fppd):
    day = latest_release(fppd) - datetime.timedelta(days=60)
    fppd.start(fake_time=f"{day.isoformat()} 12:00:00", tz=TZ)
    fppd.wait_for(lambda: "Starting main processing loop" in fppd.log(), timeout=60, what="the main loop")
    return day


def reload_schedule(fppd, entries):
    fppd.write("config/schedule.json", entries)
    fppd.post("/fppd/schedule", {"command": "reload"})


def test_no_clock_banner_without_an_enabled_schedule_entry(fppd):
    """With the clock before the newest release and a schedule whose only
    entry is disabled, there is no "scheduler start delayed" banner: the
    scheduler has nothing to delay. The wrong clock is still logged.

    Regression: dc3e39d57 (derwin12 on 89958168c). Warning 55 was raised
    whenever the scheduler was enabled, schedule or not."""
    install(fppd, latest_release(fppd), "11:00:00", "13:00:00")
    fppd.write("config/schedule.json", [entry(enabled=0)])
    start_before_release(fppd)
    assert "before release), no enabled schedule entries" in fppd.log(), fppd.tail()
    time.sleep(2)  # warnings reach the status through their own thread
    assert CLOCK_WARNING not in warnings(fppd), f"clock banner with no enabled entry\n{fppd.tail()}"


def test_clock_banner_follows_schedule_saves_while_the_clock_is_wrong(fppd):
    """Booted before the newest release with no enabled entry: enabling an
    entry and reloading raises the banner, and the entry (which covers now)
    still does not start; disabling it again and reloading clears the
    banner.

    Regression: dc3e39d57. With the banner decided once at startup, an
    entry added after boot on a wrong clock would wait silently for time
    sync; the clock gate also held the reload, so fppd never saw the save."""
    install(fppd, latest_release(fppd), "11:00:00", "13:00:00")
    fppd.write("config/schedule.json", [entry(enabled=0)])
    start_before_release(fppd)

    reload_schedule(fppd, [entry()])
    fppd.wait_for(lambda: CLOCK_WARNING in warnings(fppd), timeout=15, what="the clock banner")
    time.sleep(3)
    assert not playing(fppd), f"the reload on a wrong clock started the entry\n{fppd.tail()}"

    reload_schedule(fppd, [entry(enabled=0)])
    fppd.wait_for(lambda: CLOCK_WARNING not in warnings(fppd), timeout=15, what="the clock banner to clear")


def test_clock_banner_for_a_command_entry(fppd):
    """An enabled command-only entry is held by the clock gate like a
    playlist, so it raises the banner.

    Regression: dc3e39d57."""
    fppd.write("config/schedule.json", [entry(playlist="", command="Volume Set", args=["50"],
                                              multisyncCommand=False, multisyncHosts="")])
    start_before_release(fppd)
    fppd.wait_for(lambda: CLOCK_WARNING in warnings(fppd), timeout=15, what="the clock banner")


def test_clock_banner_for_an_entry_whose_playlist_is_missing(fppd):
    """An enabled entry whose playlist does not exist yet still counts: the
    playlist can be created before the clock is fixed, and the entry then
    runs late.

    Regression: dc3e39d57."""
    fppd.write("config/schedule.json", [entry(playlist="NotYetCreated")])
    start_before_release(fppd)
    fppd.wait_for(lambda: CLOCK_WARNING in warnings(fppd), timeout=15, what="the clock banner")


def test_a_playlist_ending_on_a_wrong_clock_does_not_start_the_schedule(fppd):
    """Booted before the newest release, with an enabled entry covering now
    held by the clock gate: a playlist started by hand (the FPPD_STARTED
    preset of a box with no RTC) plays, and when it ends, or is stopped, the
    entry still does not start.

    Regression: 552802ba7. The main loop asked the scheduler what should be playing
    whenever a playlist ended, whatever the clock said, so the entry the gate
    was holding started then."""
    install(fppd, latest_release(fppd), "11:00:00", "13:00:00")
    fppd.write("playlists/Short.json", {
        "name": "Short", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
        "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 3}]})
    start_before_release(fppd)
    assert not playing(fppd), "playing before anything was started, so this proves nothing"

    def current():
        return fppd.get("/fppd/status")["current_playlist"]["playlist"]

    for stop in (False, True):
        fppd.command("Start Playlist", "Short", "false", "false")
        fppd.wait_for(lambda: current() == "Short", timeout=15, interval=0.1, what="the playlist started by hand")
        if stop:
            fppd.command("Stop Now")
        fppd.wait_for(lambda: current() != "Short", timeout=20, interval=0.1, what="that playlist to end")
        time.sleep(3)
        assert not playing(fppd), f"{current()} was started on a wrong clock (stopped by hand: {stop})\n{fppd.tail()}"


def test_the_schedule_starts_once_the_clock_is_set(fppd):
    """Booted before the newest release, with an enabled entry covering now:
    when time sync puts the clock right, the banner goes and the entry
    starts, with nothing restarted. This is every boot of a player with no
    RTC whose network is slow to come up. Coverage, not a red check."""
    install(fppd, latest_release(fppd), "11:00:00", "13:00:00")
    start_before_release(fppd)
    fppd.wait_for(lambda: CLOCK_WARNING in warnings(fppd), timeout=15, what="the clock banner")
    assert not playing(fppd), "playing before the clock was set, so this proves nothing"

    day = latest_release(fppd) + datetime.timedelta(days=30)
    fppd.set_clock(f"{day.isoformat()} 12:00:00")
    fppd.wait_for(lambda: playing(fppd), timeout=15, what="the entry to start on the corrected clock")
    fppd.wait_for(lambda: CLOCK_WARNING not in warnings(fppd), timeout=15, what="the clock banner to clear")
