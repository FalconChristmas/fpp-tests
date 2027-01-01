"""Holidays the regional locale tables name, as the scheduler resolves them.

A schedule entry names a holiday by its short name; fppd looks it up in the
Locale's table (plus the Global one) and schedules the entry on that day only.
A name the table lacks resolves to no date and the entry runs every day, so a
holiday dropped from a table shows as a schedule that never stops.
"""

import datetime

import pytest

from test_holidays import scheduled_days, show, warned_about
from test_schedule_calendar import YEAR, ZONE, entry


@pytest.mark.parametrize("locale, name, day", [
    ("USA", "BoxingDay", (12, 26)),
    ("Canada", "BoxingDay", (12, 26)),
    ("USA", "NewYearsEve", (12, 31)),
    ("Canada", "NewYearsEve", (12, 31)),
])
def test_a_regional_locale_schedules_its_holidays(fppd, locale, name, day):
    """An entry naming Boxing Day or New Year's Eve under the USA or Canada
    locale runs on that day only.

    Regression: 3cc470862. The USA table had no Boxing Day, so an entry
    naming it under that locale was scheduled every day. Also e30e91bd6: the
    New Year's Eve entries in both tables, whose display names got their
    apostrophes (that part is seen on the Scheduler page, in
    scheduler-locale-holidays.spec.ts)."""
    show(fppd)
    fppd.settings(Locale=locale)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate=name, endDate=name)])
    fppd.start(fake_time=f"{YEAR}-12-20 12:00:00", tz=ZONE)
    days = scheduled_days(fppd)
    want = datetime.date(YEAR, *day)
    assert days == {want}, f"{locale} {name} is {want}; scheduled on {sorted(days)[:5]}"


@pytest.mark.parametrize("locale, name, first, last", [
    ("UK", "Christmas", (12, 25), (12, 25)),
    ("UK", "NewYearsEve", (12, 31), (12, 31)),
    ("USA", "ChineseNewYear", (1, 21), (2, 21)),
    ("Canada", "ChineseNewYear", (1, 21), (2, 21)),
])
def test_a_regional_locale_knows_the_global_holidays_too(fppd, locale, name, first, last):
    """The Scheduler page offers the Global holidays with every Locale. An
    entry on one that the Locale's own file doesn't have runs on its day, and
    nothing is warned about.

    Regression: 5c09670b24 (FalconChristmas/fpp#3329). fppd read the Locale's
    own file only, and the UK's has two holidays: a show until Christmas
    was on an unknown holiday."""
    first, last = (datetime.date(YEAR, *d) for d in (first, last))
    show(fppd)
    fppd.settings(Locale=locale)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate=name, endDate=name)])
    fppd.start(fake_time=f"{first - datetime.timedelta(days=5)} 12:00:00", tz=ZONE)
    days = scheduled_days(fppd)
    assert warned_about(fppd, name) == []
    assert len(days) == 1 and first <= min(days) <= last, f"{locale} {name}; scheduled on {sorted(map(str, days))[:5]}"


def test_a_holiday_of_the_users_own_goes_before_a_global_one(fppd):
    """A user with the USA Locale has a ChineseNewYear of their own, from the
    time fppd didn't know one with that Locale: it keeps its date.

    Guards 5c09670b24, which added the Global holidays to every Locale."""
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/user-holidays.json", [{"name": "Chinese New Year", "shortName": "ChineseNewYear",
                                              "month": 6, "day": 20}])
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate="ChineseNewYear", endDate="ChineseNewYear")])
    fppd.start(fake_time=f"{YEAR}-06-15 12:00:00", tz=ZONE)
    assert scheduled_days(fppd) == {datetime.date(YEAR, 6, 20)}
