"""Schedule entries a person or a program got wrong, and a scheduled command
that fails: what fppd says of them, and that the rest of the schedule runs.

Entries of the wrong JSON type are in test_schedule_config.py."""

import datetime
import re
import time
from zoneinfo import ZoneInfo

import pytest

from ddp import DdpReceiver
from fseq import solid_frames
from show import CHANNELS, ddp_output, install, status
from test_schedule_calendar import YEAR, ZONE, entry, items
from test_schedule_config import warnings
from test_schedule_threads import slow_command_plugin


def starts(got):
    """{"HH:MM"} of the scheduled items."""
    return {datetime.datetime.fromtimestamp(i["startTime"], ZoneInfo(ZONE)).strftime("%H:%M") for i in got}


def without(e, key):
    return {k: v for k, v in e.items() if k != key}


def test_entries_without_their_times_are_skipped_and_named(fppd):
    """Entries with no start time, an empty one, or no end time are left out,
    each with a warning naming its playlist; one with a stop type there isn't
    is kept, stopping gracefully; the good one after them all is scheduled.

    Coverage, not a red check: no fix is behind it."""
    good = entry(7, "20:00:00", "21:00:00")
    got = items(fppd, [
        without(dict(good, playlist="NoStart"), "startTime"),
        dict(good, playlist="EmptyStart", startTime=""),
        without(dict(good, playlist="NoEnd"), "endTime"),
        entry(7, "18:00:00", "19:00:00", stopType=9),
        good], f"{YEAR}-06-10 12:00:00")
    assert starts(got) == {"18:00", "20:00"}, got[:4]
    fppd.wait_for(lambda: len([w for w in warnings(fppd) if "Schedule: missing" in w]) == 3,
                  timeout=10, what="a warning for each of the three")
    said = " ".join(warnings(fppd))
    for name, which in (("NoStart", "start"), ("EmptyStart", "start"), ("NoEnd", "end")):
        assert f"missing or invalid {which} time for playlist '{name}'" in said, said
    stops = {e.get("stopTypeStr", e["stopType"]) for e in fppd.get("/fppd/schedule")["schedule"]["entries"]
             if e["startTime"].startswith("18:00")}
    assert stops <= {0, "Graceful"} and stops, stops


@pytest.mark.parametrize("name", [
    "Halloween",
    pytest.param("CompanyPicnic", marks=pytest.mark.xfail(
        strict=True, raises=AssertionError,
        reason="fpp bug: ScheduleEntry::LoadFromJson() takes a holiday it does not know for the first or last "
               "day of all time, so its entry runs every day")),
])
def test_an_entry_for_a_holiday_fpp_no_longer_knows(fppd, name):
    """An entry for one day, a holiday that is not in the table: a user
    holiday since deleted, or one of another locale's after the locale was
    changed. It does not run every day of the year. (Halloween, which the
    table has, is the control: it runs on that day alone.)"""
    fppd.settings(Locale="USA")
    got = items(fppd, [entry(7, "20:00:00", "21:00:00", startDate=name, endDate=name)], f"{YEAR}-10-29 12:00:00")
    days = {i["startDateInt"] % 10000 for i in got}
    assert days <= {1031}, f"{name} is scheduled on {sorted(days)[:6]}"
    assert name != "Halloween" or days, "Halloween was not scheduled"


def command_at(when, name, *args):
    hms = when.strftime("%H:%M:%S")
    return {"enabled": 1, "day": 7, "playlist": "", "command": name, "args": list(args),
            "multisyncCommand": False, "multisyncHosts": "", "startTime": hms, "endTime": hms,
            "startDate": "2020-01-01", "endDate": "2099-12-31", "repeat": 0, "stopType": 0}


def failed_command(fppd, kind):
    """A plugin's command run by the schedule throws `kind`; returns once it has."""
    slow_command_plugin(fppd, name="fpp-throwcmd", source="schedule_throwcmd.cpp")
    install(fppd, solid_frames(600, CHANNELS, 55))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    when = datetime.datetime.now() + datetime.timedelta(seconds=14)
    fppd.write("config/schedule.json", [
        command_at(when, "Throw Test Command", kind),
        command_at(when + datetime.timedelta(seconds=3), "Set Variable", "After", "Value", "yes")])
    fppd.start()
    fppd.command("Start Playlist", "Show", "true", "false")
    fppd.wait_for(lambda: re.search(r'Command "Throw Test Command.*failed', fppd.log()),
                  timeout=40, interval=0.2, what="the scheduled command to fail")


@pytest.mark.parametrize("kind", ["exception", "other"])
def test_a_scheduled_command_that_throws_leaves_the_show_running(fppd, kind):
    """A plugin's command run by the schedule throws, a std::exception or
    something else, while a playlist plays. The sequence keeps going out, and
    the next scheduled command runs.

    Coverage, not a red check: no fix is behind it."""
    with DdpReceiver(CHANNELS) as rx:
        failed_command(fppd, kind)
        fppd.wait_for(lambda: (fppd.get("/variables") or {}).get("After", {}).get("value") == "yes",
                      timeout=15, interval=0.2, what="the next scheduled command")
        assert status(fppd)["status_name"] == "playing"
        n = len(rx.snapshot())
        time.sleep(1)
        assert len(rx.snapshot()) >= n + 10, "the sequence stopped going out"
        assert rx.last()[:3] == bytes([55] * 3)


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: CommandManager::run() catches what a command throws, so the warning "
                          "Scheduler::doScheduledCommand() has for it is never raised")
def test_a_scheduled_command_that_throws_is_warned_of(fppd):
    """As above: a warning says which scheduled command failed, and why. (The
    control is the test above: the command ran, and threw.)"""
    failed_command(fppd, "exception")
    time.sleep(2)
    assert any("Throw Test Command" in w for w in warnings(fppd)), \
        f"nothing says the scheduled command failed: {warnings(fppd)}"
