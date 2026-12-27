"""Holidays the scheduler knows by name: the locale's tables plus the user's
own, from config/user-holidays.json. Both can change while fppd runs (the
holiday editor on the Scheduler page, the Locale setting), and a schedule
reload after the change has to see them."""

import datetime
import math
import time

import pytest

from test_schedule_calendar import YEAR, ZONE, entry
from test_schedule_config import easter
from test_scheduler import reload_schedule


def scheduled_days(fppd):
    from zoneinfo import ZoneInfo
    got = fppd.get("/fppd/schedule")["schedule"]["items"]
    return {datetime.datetime.fromtimestamp(i["startTime"], ZoneInfo(ZONE)).date() for i in got}


def days_after_reload(fppd, want, timeout=10):
    """Reload the schedule until it is scheduled on `want` or `timeout`
    passes, and return the days it is scheduled on. A reload is queued for
    the main loop, and a settings change is noticed asynchronously, so one
    reload read back at once can be too early."""
    deadline = time.monotonic() + timeout
    while True:
        reload_schedule(fppd)
        time.sleep(0.5)
        days = scheduled_days(fppd)
        if days == want or time.monotonic() > deadline:
            return days


def show(fppd):
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0,
                                       "leadIn": [], "leadOut": [], "mainPlaylist": []})


def test_user_holiday_added_while_running_is_scheduled(fppd):
    """A holiday added in the holiday editor while fppd runs is known to the
    next schedule reload, so an entry naming it runs on that day only.

    Regression: f97987d31. fppd read the holiday tables once and cached them. The
    editor asked fppd to clear the cache over the command socket with a
    command the socket doesn't have, so fppd kept the old tables, didn't know
    the new name, and ran the entry across its whole date range until it was
    restarted.

    Also guards aa115948a, which merged user-holidays.json into the locale's
    holidays: without the merge FamilyDay is unknown and the entry runs
    every day.
    """
    day = datetime.date(YEAR, 6, 20)
    show(fppd)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate="FamilyDay", endDate="FamilyDay")])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    fppd.write("config/user-holidays.json", [{"name": "Family Day", "shortName": "FamilyDay",
                                              "year": 0, "month": day.month, "day": day.day}])
    days = days_after_reload(fppd, {day})
    assert days == {day}, f"FamilyDay is {day}; scheduled on {sorted(days)[:5]}"


def test_locale_changed_while_running_is_used(fppd):
    """Changing the Locale setting while fppd runs switches the holiday
    table the next schedule reload uses: Mothering Sunday is a UK holiday,
    unknown to the Global table.

    Regression: f97987d31. The cached table was never dropped when Locale changed, so
    fppd kept scheduling with the old locale's holidays until restarted.

    Also guards a9b35b23e, which added Mothering Sunday to the UK table.
    """
    want = easter(YEAR) - datetime.timedelta(days=21)
    show(fppd)
    fppd.write("config/schedule.json", [entry(7, "10:00:00", "11:00:00",
                                              startDate="MotheringSunday",
                                              endDate="MotheringSunday")])
    fppd.start(fake_time=f"{(want - datetime.timedelta(days=5)).isoformat()} 12:00:00", tz=ZONE)
    assert scheduled_days(fppd) != {want}, "Global already knows Mothering Sunday; this proves nothing"
    fppd.settings(Locale="UK")
    days = days_after_reload(fppd, {want})
    assert days == {want}, f"Mothering Sunday {YEAR} is {want}; scheduled on {sorted(days)[:5]}"


def islamic_date(hijri_year, month, day=1):
    """The tabular (arithmetic) Islamic calendar's Gregorian date: the
    standard civil epoch, 30-year leap cycle. Observed dates can differ by a
    day, which the check allows."""
    jdn = day + math.ceil(29.5 * (month - 1)) + (hijri_year - 1) * 354 + \
        (3 + 11 * hijri_year) // 30 + 1948440 - 1
    return datetime.date.fromordinal(jdn - 1721425)


# (holiday, Hijri year, Islamic month) for the first occurrence in each
# Gregorian year from 2030: Ramadan 1451 starts in January 2030 and 1452 in
# December, so 2031's is 1453.
ISLAMIC = [("Ramadan", 1451, 9), ("Ramadan", 1453, 9), ("Ramadan", 1454, 9),
           ("Ramadan", 1455, 9), ("Ramadan", 1456, 9), ("Ramadan", 1457, 9),
           ("EidAlFitr", 1451, 10), ("EidAlFitr", 1452, 10), ("EidAlFitr", 1453, 10),
           ("EidAlFitr", 1454, 10), ("EidAlFitr", 1456, 10), ("EidAlFitr", 1457, 10)]


@pytest.mark.parametrize("name, hijri, month", ISLAMIC,
                         ids=[f"{n}-{islamic_date(h, m).year}" for n, h, m in ISLAMIC])
def test_islamic_holidays_fall_on_their_dates(fppd, name, hijri, month):
    """An entry on Ramadan or Eid al-Fitr runs on that year's date (within
    a day of the tabular Islamic calendar).

    Regression: 5f90e21ce. The lookup tables from 2031 (Ramadan) and 2034
    (Eid) on held the previous Gregorian year's date, 11 or 12 days late:
    Ramadan 2032 on December 15 instead of the 4th.

    Also guards a9b35b23e, which added the "lunar" holiday type these
    entries use; without it they resolve to no date and run every day."""
    want = islamic_date(hijri, month)
    show(fppd)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate=name, endDate=name)])
    fppd.start(fake_time=f"{(want - datetime.timedelta(days=5)).isoformat()} 12:00:00", tz=ZONE)
    days = scheduled_days(fppd)
    assert len(days) == 1 and abs((next(iter(days)) - want).days) <= 1, \
        f"{name} {want.year} is about {want}; scheduled on {sorted(days)[:5]}"


@pytest.mark.parametrize("name, day", [("NewYearsEve", (12, 31)), ("NewYearsDay", (1, 1))])
def test_the_global_locale_knows_new_years(fppd, name, day):
    """The Global holiday table, the default locale's, has New Year's Eve
    and New Year's Day, so an entry naming one runs on that day only.

    Regression: 5a1fc61ae. Global had only Christmas Eve and Christmas, so
    on the default locale neither name was known and the entry ran every
    day."""
    want = datetime.date(YEAR if day[0] == 12 else YEAR + 1, *day)
    show(fppd)
    fppd.settings(Locale="Global")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate=name, endDate=name)])
    fppd.start(fake_time=f"{YEAR}-12-28 12:00:00", tz=ZONE)
    days = scheduled_days(fppd)
    assert days == {want}, f"{name} is {want}; scheduled on {sorted(days)[:5]}"


FAMILY_DAY = [{"name": "Family Day", "shortName": "FamilyDay", "year": 0, "month": 6, "day": 20}]


def warned_about(fppd, name):
    return [w["message"] for w in fppd.get("/fppd/warnings_full") if name in w.get("message", "")]


def test_an_entry_on_a_deleted_holiday_is_warned_about_and_not_scheduled(fppd):
    """A one-day entry on a holiday of the user's own. The holiday is
    deleted: a warning names it and the playlist, and the show is on no day.
    It is added again: the warning goes and the show is on its day. A
    disabled entry on a holiday nobody has is no reason for a warning.

    Regression: be274a9d93 (FalconChristmas/fpp#3329). The deleted holiday's
    name was replaced by 2019-01-01 and 2099-12-31 without a word, and the
    one-day show was scheduled every day."""
    day = datetime.date(YEAR, 6, 20)
    show(fppd)
    fppd.write("config/user-holidays.json", FAMILY_DAY)
    off = entry(7, "21:00:00", "22:00:00", startDate="NoSuchDay", endDate="NoSuchDay")
    off["enabled"] = 0
    fppd.write("config/schedule.json", [off, entry(7, "19:00:00", "20:00:00",
                                                   startDate="FamilyDay", endDate="FamilyDay")])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    assert scheduled_days(fppd) == {day}
    assert warned_about(fppd, "FamilyDay") == []

    fppd.write("config/user-holidays.json", [])
    days, warned = days_after_reload(fppd, set()), warned_about(fppd, "FamilyDay")
    assert len(warned) == 1 and "Show" in warned[0], \
        f"warned: {warned}; the one-day show is scheduled on {len(days)} days"
    assert days == set()

    fppd.write("config/user-holidays.json", FAMILY_DAY)
    assert days_after_reload(fppd, {day}) == {day}
    assert warned_about(fppd, "FamilyDay") == [], "the holiday is back, and the warning still up"
    assert warned_about(fppd, "NoSuchDay") == [], "a warning for a disabled entry"


@pytest.mark.parametrize("name", ["4thofJuly", "1stofJuly0"], ids=["nine_letters", "as_long_as_a_date"])
def test_a_holiday_whose_name_starts_with_a_digit(fppd, name):
    """The holiday editor makes 4thofJuly from "4th of July". An entry on it
    runs on that day only. Deleted, a warning names it, and the show is on no
    day, as with any other holiday.

    Regression: ad6fbcd32d (FalconChristmas/fpp#3329). A name that starts with
    a digit was taken for a date: the show ran every day, with the holiday in
    the list and without it."""
    day = datetime.date(YEAR, 7, 4)
    holiday = [{"name": "4th of July", "shortName": name, "year": 0, "month": day.month, "day": day.day}]
    show(fppd)
    fppd.write("config/user-holidays.json", holiday)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate=name, endDate=name)])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    known = scheduled_days(fppd)
    fppd.write("config/user-holidays.json", [])
    deleted = days_after_reload(fppd, set())
    warned = warned_about(fppd, name)
    assert (known, deleted) == ({day}, set()), f"on {len(known)} days, and on {len(deleted)} once it is deleted"
    assert warned == [f"Schedule: unknown holiday '{name}', so 'Show' is not scheduled"]


def test_two_unknown_holidays_in_an_entry_are_both_named(fppd):
    """An entry from one unknown holiday to another: the warnings name both.
    One of them on both dates is named once.

    Regression: caf5cc2029 (FalconChristmas/fpp#3329). Only the first was
    named, and the second came up once that was added again."""
    show(fppd)
    fppd.write("config/schedule.json", [
        entry(7, "19:00:00", "20:00:00", startDate="NoFirstDay", endDate="NoLastDay"),
        entry(7, "21:00:00", "22:00:00", startDate="NoOneDay", endDate="NoOneDay")])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    assert scheduled_days(fppd) == set()
    assert [len(warned_about(fppd, n)) for n in ("NoOneDay", "NoFirstDay", "NoLastDay")] == [1, 1, 1]


@pytest.mark.parametrize("dates", [("MothersDay", "Christmas"), ("NewYearsDay", "MothersDay")],
                         ids=["starts_on_it", "ends_on_it"])
def test_an_entry_on_a_holiday_the_locale_does_not_have_is_warned_about(fppd, dates):
    """An entry that starts or ends on Mother's Day runs with the USA Locale.
    The Global one has no MothersDay: a warning names it, and the entry is
    not scheduled.

    Regression: be274a9d93 (FalconChristmas/fpp#3329). MothersDay is 10
    letters long, so it was taken for a date and read as 0, which matches by
    the day of the month alone."""
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate=dates[0], endDate=dates[1])])
    fppd.start(fake_time=f"{YEAR}-{'06-15' if dates[0] == 'MothersDay' else '02-15'} 12:00:00", tz=ZONE)
    assert len(scheduled_days(fppd)) >= 28
    assert warned_about(fppd, "MothersDay") == []
    fppd.settings(Locale="Global")
    days, warned = days_after_reload(fppd, set()), warned_about(fppd, "MothersDay")
    assert len(warned) == 1, f"warned: {warned}; scheduled on {sorted(str(d) for d in days)[:5]}..."
    assert days == set()


def test_a_holiday_whose_date_cannot_be_worked_out_is_not_called_unknown(fppd):
    """A holiday of the user's own has a calculation type FPP doesn't have.
    The entry on it is not scheduled, and the warning says that the holiday
    has no date: it is in the list, so adding it again is no help.

    Regression: 886fa30060 (FalconChristmas/fpp#3329). The warning said
    "unknown holiday"."""
    show(fppd)
    fppd.write("config/user-holidays.json", [{"name": "Solstice", "shortName": "Solstice", "year": 0, "month": 0,
                                              "day": 0, "calc": {"type": "solar"}}])
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate="Solstice", endDate="Solstice")])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    assert scheduled_days(fppd) == set()
    assert len(warned_about(fppd, "'solar'")) == 1
    assert warned_about(fppd, "Solstice") == ["Schedule: holiday 'Solstice' has no date, so 'Show' is not scheduled"]
