"""Day offsets on holiday-anchored schedule dates ("7 days before
Thanksgiving", "Christmas + 2"), and schedule.json offsets fppd can't read.

As in test_holidays, fppd's clock is faked to the day in question and the
days it has scheduled are read back from GET /fppd/schedule.

Offsets are checked across several years, a leap year among them. Every
expected date is computed here (Thanksgiving is the fourth Thursday of
November, Memorial Day the last Monday of May, Labor Day the first Monday of
September, Easter by the anonymous Gregorian algorithm), not taken from fppd.

Two code paths resolve an offset, and both are checked:

- the live schedule (GET /fppd/schedule): pushStartEndTimes, for the days
  from fppd's (faked) clock on;
- the calendar (GET /fppd/schedule/range): GetOccurrencesOnDate, for any days.

Since e5995bf2b9 both take the holiday where it falls in the year of the day
that is looked at; before, the live schedule took the clock's year, rolling
forward to next year once the offset date had passed. Since 21f75334f3 both
ask ScheduleEntry::DateRangeIncludes(), which also knows the year an offset
date lands in: "Thanksgiving +40" in January is that of the Thanksgiving
before.

Left out, as fpp gets it wrong (PROBLEMS.md #12):

- Diwali, the commit's own roll-forward example, is not used: its date comes
  only from fppd's lookup table, and a lunar holiday that has passed rolls
  to next year's yearless month and day, which this year also matches
  (PROBLEMS.md #12), so an exact set of days can't be asserted for it.
  Thanksgiving goes through the same ResolveDate roll-forward logic.
"""

import bisect
import datetime
import os
import re

import pytest

from show import status
from test_holidays import islamic_date, scheduled_days, show
from test_lunar_holidays import diwali_new_moon, new_moon, passover, rosh_hashanah
from test_schedule_calendar import TZ, YEAR, ZONE, entry
from test_schedule_config import easter, warnings

DAY = datetime.timedelta(days=1)


def thanksgiving(year):
    d = datetime.date(year, 11, 1)
    d += datetime.timedelta(days=(3 - d.weekday()) % 7)  # first Thursday
    return d + datetime.timedelta(weeks=3)


def scheduled(fppd, entries, today):
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", entries)
    fppd.start(fake_time=f"{today.isoformat()} 12:00:00", tz=ZONE)
    return scheduled_days(fppd)


def test_start_offset_before_a_holiday(fppd):
    """A schedule from "Thanksgiving" with a start offset of -7 days to
    Christmas is running five days before Thanksgiving.

    Feature: 3db2b02d6."""
    tg = thanksgiving(YEAR)
    today = tg - datetime.timedelta(days=5)
    days = scheduled(fppd, [entry(7, "19:00:00", "20:00:00", startDate="Thanksgiving",
                                  startDateOffset=-7, endDate="Christmas")], today)
    assert today in days, f"Thanksgiving {YEAR} is {tg}; scheduled from {min(days, default=None)}"


def test_end_offset_after_a_holiday(fppd):
    """A schedule to "Christmas" with an end offset of +2 days still runs on
    December 26 and 27, and not on the 28th.

    Feature: 3db2b02d6. With an offset, the range rolls on to next year only
    once the offset date has passed, not the holiday itself."""
    today = datetime.date(YEAR, 12, 26)
    days = scheduled(fppd, [entry(7, "19:00:00", "20:00:00", startDate="Thanksgiving",
                                  endDate="Christmas", endDateOffset=2)], today)
    this_year = {d for d in days if d.year == YEAR}
    assert this_year == {today, today + datetime.timedelta(days=1)}, sorted(days)[:5]


def test_malformed_date_offset_counts_as_zero(fppd):
    """Date offsets that aren't numbers -- an object, an array, a fraction --
    don't stop fppd loading the schedule: each such entry is scheduled with
    no offset, with a warning naming the field. A null offset is no offset.

    Regression: aabdc187a. The offsets were read with asLargestInt(), which
    throws on an object or an array, so fppd died loading the schedule (and
    again on every restart); since 903dc31e6 the entry is skipped instead,
    which is still wrong: it is the offset that is bad, not the entry."""
    today = datetime.date(YEAR, 6, 10)
    bad = [{"x": 1}, [1], 1.5]
    entries = [entry(7, f"{18 + i}:00:00", f"{18 + i}:30:00", startDate=f"{YEAR}-06-01",
                     startDateOffset=v, endDateOffset=None) for i, v in enumerate(bad)]
    show(fppd)
    fppd.write("config/schedule.json", entries)
    fppd.start(fake_time=f"{today.isoformat()} 12:00:00", tz=ZONE)
    from zoneinfo import ZoneInfo
    got = fppd.get("/fppd/schedule")["schedule"]["items"]
    starts = {datetime.datetime.fromtimestamp(i["startTime"], ZoneInfo(ZONE)).strftime("%H:%M")
              for i in got if datetime.datetime.fromtimestamp(i["startTime"], ZoneInfo(ZONE)).date() == today}
    assert starts == {"18:00", "19:00", "20:00"}, (starts, status(fppd).get("warnings"))
    assert any("startDateOffset is not a number" in w for w in status(fppd).get("warnings", [])), \
        status(fppd).get("warnings")


def memorial_day(year):
    """US Memorial Day: the last Monday of May."""
    last = datetime.date(year, 5, 31)
    return last - datetime.timedelta(days=last.weekday())


def labor_day(year):
    """US Labor Day: the first Monday of September."""
    first = datetime.date(year, 9, 1)
    return first + datetime.timedelta(days=-first.weekday() % 7)


def fixed(month, day):
    return lambda year: datetime.date(year, month, day)


# (holiday shortName, its date in a year, day offset). The holiday names are
# the USA locale's.
CASES = [
    ("Thanksgiving", thanksgiving, -7),        # the Thursday before
    ("Christmas", fixed(12, 25), 2),           # December 27
    ("MemorialDay", memorial_day, -3),         # a "tail" holiday: the Friday before
    ("LaborDay", labor_day, -7),               # back across the month, into August
    ("Easter", easter, -46),                   # Ash Wednesday, across one or two months
    ("NewYearsDay", fixed(1, 1), 59),          # March 1, or February 29 in a leap year
    ("Christmas", fixed(12, 25), 10),          # January 4 of the next year
    ("NewYearsDay", fixed(1, 1), -3),          # December 29 of the year before
    ("NewYearsDay", fixed(1, 1), 366),         # the upper bound
    ("NewYearsDay", fixed(1, 1), -366),        # the lower bound
]


def on_day(name, offset, start="19:00:00", end="20:00:00", **extra):
    """An every-day entry whose start and end date are both `name` shifted
    by `offset` days: it runs on that one day."""
    e = entry(7, start, end, startDate=name, endDate=name,
              startDateOffset=offset, endDateOffset=offset)
    e.update(extra)
    return e


def expected_in(year, holiday, offset):
    """The days in `year` an entry on `holiday` + `offset` runs on: those of
    the holidays of that year and the ones around it that land in it. Next to
    a leap year that can be none or two for an offset of 366 days."""
    days = {holiday(y) + offset * DAY for y in range(year - 2, year + 3)}
    return {d for d in days if d.year == year}


def local_midnight(day):
    return int(datetime.datetime(day.year, day.month, day.day, tzinfo=TZ).timestamp())


def range_days(fppd, first, last, args=""):
    """{entry id: the set of days it runs on} from first to last inclusive,
    from the calendar's /fppd/schedule/range."""
    got = fppd.get(f"/fppd/schedule/range?start={local_midnight(first)}"
                   f"&end={local_midnight(last + DAY) - 1}{args}")["schedule"]["items"]
    days = {}
    for i in got:
        days.setdefault(i["id"], set()).add(
            datetime.datetime.fromtimestamp(i["startTime"], TZ).date())
    return days


def live_days(fppd):
    """{entry id: the set of days it runs on} from the live schedule."""
    days = {}
    for i in fppd.get("/fppd/schedule")["schedule"]["items"]:
        days.setdefault(i["id"], set()).add(
            datetime.datetime.fromtimestamp(i["startTime"], TZ).date())
    return days


def warning_ids(fppd, text):
    return [w.get("id") for w in fppd.get("/fppd/warnings_full") if text in w.get("message", "")]


def entries(fppd):
    return fppd.get("/fppd/schedule")["schedule"]["entries"]


# The next five years, and the next year of each shape 557a9d4fd broke: a
# month that starts on its holiday's weekday (November 1 a Thursday for
# Thanksgiving, September 1 a Monday for Labor Day). Picked from the date,
# not written in, so the five-year window moving on never drops them.
FIRST_DAY_YEARS = [next(y for y in range(YEAR, YEAR + 15) if datetime.date(y, month, 1).weekday() == wday)
                   for month, wday in ((11, 3), (9, 0))]
YEARS = sorted({YEAR + n for n in range(5)} | set(FIRST_DAY_YEARS))

# Not a check of fppd: in at least one of the years, each case has to run on
# a different day than its holiday does (New Year's Day + 366 is January 1
# again in a leap year).
for _name, _holiday, _offset in CASES:
    assert any(expected_in(y, _holiday, _offset) != expected_in(y, _holiday, 0) for y in YEARS), _name
assert any(y % 4 == 0 for y in YEARS), "no leap year among the years checked"


@pytest.mark.parametrize("year", YEARS, ids=[f"{y}{'-leap' if y % 4 == 0 else ''}" for y in YEARS])
def test_holiday_with_an_offset_runs_on_the_shifted_day(fppd, year):
    """Each entry in CASES runs on its holiday shifted by its offset, and on
    no other day of the year: in the live schedule (fppd's clock at January
    1 of that year, scheduling a year ahead; checked through November) and
    in the calendar's walk of the whole year. The years include a leap
    year, where New Year's Day + 59 is February 29 and the +-366 bounds
    land a day apart from other years (counted from the year before or after
    since 21f75334f3; before, from the same year). A literal YYYY-MM-DD date ignores
    its offset, and the offsets are echoed back in the schedule's entries.

    Feature: 3db2b02d6.

    Also 8914969c9: ScheduleDistance="365" is what lets the live schedule
    reach a holiday months ahead (with the weekly loop held to 28 days, the
    November holidays are missing from it).

    Regression: 557a9d4fd. A first-/second-... weekday holiday in a month
    that starts on that weekday was put a week late (Thanksgiving in a year
    whose November 1 is a Thursday, Labor Day in one whose September 1 is a
    Monday; FIRST_DAY_YEARS keeps one of each among the years)."""
    show(fppd)
    fppd.settings(Locale="USA", ScheduleDistance="365")
    schedule = [on_day(name, offset) for name, _, offset in CASES]
    literal = datetime.date(year, 7, 4)
    schedule.append(on_day(literal.isoformat(), 5))
    fppd.write("config/schedule.json", schedule)
    fppd.start(fake_time=f"{year}-01-01 12:00:00", tz=ZONE)

    want = {i: expected_in(year, holiday, offset) for i, (_, holiday, offset) in enumerate(CASES)}
    want[len(CASES)] = {literal}
    # The live schedule reaches about a year ahead, depending on the weekday,
    # so it is compared up to the end of November.
    live_end = datetime.date(year, 11, 30)
    live = {i: {d for d in days if d.year == year and d <= live_end} for i, days in live_days(fppd).items()}
    cal = range_days(fppd, datetime.date(year, 1, 1), datetime.date(year, 12, 31))
    for i, w in want.items():
        name, offset = schedule[i]["startDate"], schedule[i]["startDateOffset"]
        lw = {d for d in w if d <= live_end}
        assert live.get(i, set()) == lw, \
            f"live schedule {year} to {live_end}: {name} {offset:+d} should run on {sorted(lw)}; " \
            f"runs on {sorted(live.get(i, ()))}"
        assert cal.get(i, set()) == w, \
            f"calendar {year}: {name} {offset:+d} should run on {sorted(w)}; runs on {sorted(cal.get(i, ()))}"

    got = entries(fppd)
    assert [(e["startDateOffset"], e["endDateOffset"]) for e in got] == \
        [(e["startDateOffset"], e["endDateOffset"]) for e in schedule], got


@pytest.mark.parametrize("year", [YEAR, YEAR + 1])
def test_offset_range_across_new_year(fppd, year):
    """A range from New Year's Day - 3 to Christmas + 10 runs every day from
    December 29 to January 4, across the year boundary, and not outside it:
    in the live schedule with the clock at December 27, and in the calendar
    from December 1 to January 31.

    Feature: 3db2b02d6."""
    show(fppd)
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate="NewYearsDay", startDateOffset=-3,
                                              endDate="Christmas", endDateOffset=10)])
    fppd.start(fake_time=f"{year}-12-27 12:00:00", tz=ZONE)
    first = datetime.date(year + 1, 1, 1) - 3 * DAY
    last = datetime.date(year, 12, 25) + 10 * DAY
    want = {first + n * DAY for n in range((last - first).days + 1)}
    assert len(want) == 7, sorted(want)
    days = scheduled_days(fppd)
    assert days == want, f"should run {first} to {last}; runs on {sorted(days)}"
    cal = range_days(fppd, datetime.date(year, 12, 1), datetime.date(year + 1, 1, 31))
    assert cal.get(0) == want, f"calendar: should run {first} to {last}; runs on {sorted(cal.get(0, ()))}"


# Years whose Thanksgiving + 7 is in December, so that on December 1 a bare
# Thanksgiving has already rolled forward to next year (fppd rolls a
# "fourth Thursday of November" holiday forward once November is over).
ROLL_YEARS = [y for y in range(YEAR, YEAR + 12) if (thanksgiving(y) + 7 * DAY).month == 12][:3]


@pytest.mark.parametrize("year", ROLL_YEARS)
def test_offset_window_keeps_running_after_its_holiday(fppd, year):
    """A Thanksgiving to Thanksgiving + 7 entry, with fppd (re)started on
    December 1, still runs the days left in the window: from December 1 to
    Thanksgiving + 7, and nothing else in the next four weeks.

    fppd resolves "Thanksgiving + 7" in this year and only rolls it to next
    year once that day has passed. Taken from next year's Thanksgiving, as a
    bare Thanksgiving is by then, it would end in November and the rest of
    this year's window would be dropped.

    Feature: 3db2b02d6."""
    assert len(ROLL_YEARS) == 3, ROLL_YEARS
    end = thanksgiving(year) + 7 * DAY
    now = datetime.date(year, 12, 1)
    # Not a check of fppd: the window taken from next year's Thanksgiving
    # has to give a different answer, or this would prove nothing.
    rolled = thanksgiving(year + 1) + 7 * DAY
    rolled = datetime.date(year, rolled.month, rolled.day)
    assert {now + n * DAY for n in range((rolled - now).days + 1)} != \
        {now + n * DAY for n in range((end - now).days + 1)}
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00",
                                              startDate="Thanksgiving",
                                              endDate="Thanksgiving", endDateOffset=7)])
    fppd.start(fake_time=f"{now.isoformat()} 12:00:00", tz=ZONE)
    want = {now + n * DAY for n in range((end - now).days + 1)}
    days = scheduled_days(fppd)
    assert days == want, f"Thanksgiving {year} + 7 is {end}; from {now} runs on {sorted(days)}"


OUT_OF_RANGE = [367, -367, 10 ** 12, "400"]


def test_offset_out_of_range_is_ignored_with_a_warning(fppd):
    """An offset outside -366..366 days (367, -367, 10^12, or "400" as a
    string) is ignored: the entry runs on its holiday itself, its offset
    reads back as 0, and warning 47 says which offset was out of range. An
    offset given as a string ("-7") is read as a number.

    Feature: 3db2b02d6."""
    show(fppd)
    fppd.settings(Locale="USA")
    schedule = [on_day("NewYearsDay", 0, startDateOffset=v) for v in OUT_OF_RANGE] + \
               [on_day("NewYearsDay", 0, endDateOffset=v) for v in OUT_OF_RANGE] + \
               [on_day("Thanksgiving", "-7")]
    fppd.write("config/schedule.json", schedule)
    fppd.start(fake_time=f"{YEAR}-01-01 12:00:00", tz=ZONE)
    cal = range_days(fppd, datetime.date(YEAR, 1, 1), datetime.date(YEAR, 12, 31))
    got = entries(fppd)
    for i, e in enumerate(schedule[:-1]):
        assert cal.get(i) == {datetime.date(YEAR, 1, 1)}, \
            f"entry {i} ({e['startDateOffset']!r}, {e['endDateOffset']!r}) runs on {sorted(cal.get(i, ()))}"
        assert (got[i]["startDateOffset"], got[i]["endDateOffset"]) == (0, 0), got[i]
    tg = len(schedule) - 1
    assert cal.get(tg) == {thanksgiving(YEAR) - 7 * DAY}, \
        f"Thanksgiving {YEAR} - 7 is {thanksgiving(YEAR) - 7 * DAY}; runs on {sorted(cal.get(tg, ()))}"
    assert (got[tg]["startDateOffset"], got[tg]["endDateOffset"]) == (-7, -7), got[tg]
    for key in ("startDateOffset", "endDateOffset"):
        assert warning_ids(fppd, f"{key} out of range") == [47], fppd.get("/fppd/warnings_full")


# What JSON types other than a whole number or a string do (aabdc187a reads
# with isIntegral() first): null is 0 without a word; anything else that is
# not a whole number -- including a bool, which jsoncpp's isIntegral() calls
# not integral -- is ignored with warning 47. A whole-number double counts.
# (offset, days after Christmas it runs, warns)
TYPES = [(1.5, 0, True), (True, 0, True), (False, 0, True), (None, 0, False), (2.0, 2, False)]


@pytest.mark.parametrize("value, shift, warns", TYPES,
                         ids=["1.5", "true", "false", "null", "2.0"])
def test_offset_that_is_not_a_whole_number(fppd, value, shift, warns):
    """A date offset of 1.5, true or false is ignored with warning 47
    ("is not a number"), null is taken as 0 without one, and 2.0 is 2: the
    entry runs on Christmas plus that, and fppd keeps running.

    Since aabdc187a. (None of these aborted fppd before it: jsoncpp's
    asLargestInt() takes a fractional double, a bool or null without
    throwing. So this isn't the regression check;
    test_malformed_offset_does_not_abort_fppd is.)"""
    show(fppd)
    fppd.write("config/schedule.json",
               [entry(7, "19:00:00", "20:00:00", startDate="Christmas", endDate="Christmas",
                      startDateOffset=value, endDateOffset=value)])
    fppd.start(fake_time=f"{YEAR}-12-15 12:00:00", tz=ZONE)
    want = {datetime.date(YEAR, 12, 25) + shift * DAY}
    days = scheduled_days(fppd)
    assert days == want, f"offset {value!r}: should run on {sorted(want)}; runs on {sorted(days)}"
    got = entries(fppd)[0]
    assert (got["startDateOffset"], got["endDateOffset"]) == (shift, shift), got
    for key in ("startDateOffset", "endDateOffset"):
        assert warning_ids(fppd, f"{key} is not a number") == ([47] if warns else []), \
            fppd.get("/fppd/warnings_full")


def test_offset_too_big_for_an_integer_counts_as_zero(fppd):
    """An entry whose date offset is a double too big for an integer (1e300)
    loads with that offset taken as 0 and warning 47 ("is not a number"):
    fppd keeps running and schedules the entry on its date, here a literal
    one. (test_malformed_date_offset_counts_as_zero covers an object, an
    array and a fraction.)

    Regression: aabdc187a. The offset was read with asLargestInt(), which
    throws on a double out of Int64 range; nothing caught it, so fppd
    aborted at schedule load, and again on every restart."""
    key, value = "startDateOffset", 1e300
    day = datetime.date(YEAR, 6, 12)
    show(fppd)
    e = entry(7, "19:00:00", "20:00:00", startDate=day.isoformat(), endDate=day.isoformat())
    e[key] = value
    fppd.write("config/schedule.json", [e])
    fppd.start(fake_time=f"{YEAR}-06-10 12:00:00", tz=ZONE)
    days = scheduled_days(fppd)
    assert days == {day}, f"should run on {day}; runs on {sorted(days)}"
    assert entries(fppd)[0][key] == 0, entries(fppd)[0]
    assert any(f"{key} is not a number" in w for w in warnings(fppd)), warnings(fppd)


def later_next_year(holiday, offset):
    """The first year from YEAR in which next year's `holiday` + offset is
    later in the calendar than this year's (and by a week or more)."""
    def month_day(y):
        d = holiday(y) + offset * DAY
        return datetime.date(2000, d.month, d.day)
    return next(y for y in range(YEAR, YEAR + 12) if (month_day(y + 1) - month_day(y)).days >= 7)


@pytest.mark.parametrize("offset", [0, -7], ids=["easter", "easter_minus_7"])
def test_a_holiday_with_an_offset_runs_once_a_year(fppd, offset):
    """An entry for the day a week before Easter does not run again this year
    once that day has passed. Next year's date has another month and day,
    which must not be taken for one in this year. The day itself (no offset)
    is the control.

    Regression, easter_minus_7: e5995bf2b9 (fpp#3307)."""
    year = later_next_year(easter, -7)
    day = easter(year) + offset * DAY
    show(fppd)
    fppd.settings(Locale="USA", ScheduleDistance="60")
    fppd.write("config/schedule.json", [on_day("Easter", offset)])
    fppd.start(fake_time=f"{day + 5 * DAY} 12:00:00", tz=ZONE)
    again = sorted(d for d in scheduled_days(fppd) if d.year == year)
    calendar = range_days(fppd, datetime.date(year, 1, 1), datetime.date(year, 12, 31))
    assert calendar[0] == {day}, "the calendar"
    assert again == [], f"ran on {day}, and is scheduled again on {[str(d) for d in again]}"


@pytest.mark.parametrize("offset", [0, 1], ids=["easter", "easter_plus_1"])
def test_a_range_that_starts_a_day_after_a_holiday_has_no_gap(fppd, offset):
    """From the day after Easter to Memorial Day: three days in, it still runs
    every day. A range from Easter itself is the control.

    Regression, easter_plus_1: e5995bf2b9 (fpp#3307). Its start had moved on to
    next year's date, later in the calendar, and nothing ran until then."""
    year = later_next_year(easter, 1)
    today = easter(year) + 4 * DAY
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate="Easter",
                                              startDateOffset=offset, endDate="MemorialDay")])
    fppd.start(fake_time=f"{today} 12:00:00", tz=ZONE)
    want = {today + n * DAY for n in range(14)}
    assert max(want) < memorial_day(year)
    missing = sorted(want - scheduled_days(fppd))
    assert want <= range_days(fppd, today, today + 20 * DAY)[0], "the calendar"
    assert missing == [], f"{today}: not scheduled on {[str(d) for d in missing]}"


def test_the_log_marks_an_entry_outside_its_range_only(fppd):
    """The schedule table fppd logs has a "!" for an entry outside its dates
    (Thanksgiving to Christmas, in spring), and none for one that runs today
    (from the day after Easter to Memorial Day).

    Regression: 21f75334f3. The mark went by next year's Easter, which is
    later in the calendar, once this year's had passed."""
    today = easter(later_next_year(easter, 1)) + 4 * DAY
    days = scheduled(fppd, [
        entry(7, "19:00:00", "20:00:00", startDate="Easter", startDateOffset=1, endDate="MemorialDay"),
        entry(7, "19:00:00", "20:00:00", startDate="Thanksgiving", endDate="Christmas")], today)
    assert today in days
    with open(os.path.join(fppd.media, "logs", "fppd.log")) as f:
        marks = re.findall(r"Scheduler\.cpp:\d+: \+(.)\*. \d{4}-", f.read())
    assert marks[:2] == [" ", "!"], marks


def first_year(fits):
    """The first year from YEAR that fits."""
    return next(y for y in range(YEAR, YEAR + 12) if fits(y))


def new_year_cases():
    """(now, entry dates, the days it runs in the 20 days from now) for
    holidays whose offset carries them over New Year, on both sides of it."""
    def start(y):
        return easter(y) - 100 * DAY  # December 22 to January 16

    def end(y):
        return thanksgiving(y) + 40 * DAY  # January 1 to 7

    def days(first, last, now):
        return {now + n * DAY for n in range(20) if first <= now + n * DAY <= last}

    before_easter = dict(startDate="Easter", startDateOffset=-100, endDate="Easter")
    after_thanksgiving = dict(startDate="Thanksgiving", endDate="Thanksgiving", endDateOffset=40)
    # Next year's start is in this December, this year's was in January
    y = first_year(lambda y: start(y).year == y and start(y + 1).year == y)
    for now in (datetime.date(y, 12, 20), datetime.date(y, 12, 29), datetime.date(y + 1, 1, 3)):
        yield pytest.param(now, before_easter, days(start(y + 1), easter(y + 1), now),
                           id=f"easter_minus_100_starts_{start(y + 1)}_on_{now}")
    # The other way round: this year's start was last December
    y = first_year(lambda y: start(y).year == y - 1 and start(y + 1).year == y + 1)
    for now in (datetime.date(y, 12, 20), datetime.date(y + 1, 1, 3)):
        yield pytest.param(now, before_easter, days(start(y + 1), easter(y + 1), now),
                           id=f"easter_minus_100_starts_{start(y + 1)}_on_{now}")
    # The end is later, and earlier, in January than the one a year on
    for later in (True, False):
        y = first_year(lambda y: (end(y) - datetime.date(y + 1, 1, 1) >
                                  end(y + 1) - datetime.date(y + 2, 1, 1)) == later)
        for now in (datetime.date(y, 12, 29), datetime.date(y + 1, 1, 1)):
            yield pytest.param(now, after_thanksgiving, days(thanksgiving(y), end(y), now),
                               id=f"thanksgiving_plus_40_ends_{end(y)}_on_{now}")


@pytest.mark.parametrize("shown_by", ["live_schedule", "calendar"])
@pytest.mark.parametrize("now, dates, want", new_year_cases())
def test_an_offset_that_crosses_new_year_goes_with_its_holiday(fppd, now, dates, want, shown_by):
    """From 100 days before Easter to Easter, and from Thanksgiving to 40 days
    after it: around New Year the days are those of the holiday the offset is
    counted from, though it is in the next or the last year, in the live
    schedule and in the calendar.

    Regression: 21f75334f3. In December both counted from this year's Easter,
    and in January from the coming Thanksgiving, so days were missing or too
    many. The live schedule had the December ones right until e5995bf2b9
    (fpp#3307)."""
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", **dates)])
    fppd.start(fake_time=f"{now} 12:00:00", tz=ZONE)
    last = now + 19 * DAY
    if shown_by == "calendar":
        got = range_days(fppd, now, last).get(0, set())
    else:
        got = {d for d in scheduled_days(fppd) if d <= last}
    assert [str(d) for d in sorted(got)] == [str(d) for d in sorted(want)]


@pytest.mark.parametrize("now, offset, first, last", [
    ("2031-01-05", 0, "2031-01-05", "2031-01-24"),  # Eid al-Fitr is on January 25
    ("2030-12-20", 0, "2030-12-26", "2031-01-08"),  # the second Ramadan of 2030
    ("2033-11-15", 0, "2033-11-23", "2033-12-04"),  # Ramadan starts on November 23
    ("2033-12-15", 0, "2033-12-15", "2033-12-24"),  # the second Eid of 2033 is on December 23
    ("2034-03-01", 0, None, None),
    ("2033-12-04", 20, "2033-12-13", "2033-12-23"),
    ("2034-06-01", 20, None, None),
])
@pytest.mark.parametrize("shown_by", ["live_schedule", "calendar"])
def test_ramadan_to_eid_in_the_years_that_have_one_of_them_twice(fppd, now, offset, first, last, shown_by):
    """From Ramadan, or 20 days into it, to the day after Eid al-Fitr: 2030
    has two Ramadans and 2033 two Eids, and fppd's tables hold only the first.
    In the 20 days from `now` the entry runs during Ramadan, up to the day
    after Eid, and not in the spring after.

    Regression: c38e7f7dea. With the second Eid of 2033 missing the entry ran
    every night until the next one, in December 2034, and with the second
    Ramadan of 2030 missing it did not run in January 2031. d60f1f3e48: the
    twelve days from Ramadan + 20 still ran for the year. And 6cebdafa42: the
    second Ramadan and the second Eid themselves were not there, so nothing
    ran from December 26 to 31, 2030, and the entry went on after Eid until
    December 31, 2033."""
    now = datetime.date.fromisoformat(now)
    show(fppd)
    fppd.settings(Locale="Global")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate="Ramadan",
                                              startDateOffset=offset, endDate="EidAlFitr",
                                              endDateOffset=1)])
    fppd.start(fake_time=f"{now} 12:00:00", tz=ZONE)
    until = now + 19 * DAY
    if shown_by == "calendar":
        got = range_days(fppd, now, until).get(0, set())
    else:
        got = {d for d in scheduled_days(fppd) if d <= until}
    want = {d for d in (now + n * DAY for n in range(20)) if first and first <= str(d) <= last}
    assert [str(d) for d in sorted(got)] == [str(d) for d in sorted(want)]


def test_a_range_from_a_shifted_holiday_to_february_29(fppd):
    """From 60 days before Easter to February 29: in a year without one the
    last day is February 28.

    Regression: c38e7f7dea. The entry ran on March 1 too."""
    year = first_year(lambda y: y % 4 != 0 and easter(y) - 60 * DAY < datetime.date(y, 2, 20))
    now = datetime.date(year, 2, 22)
    show(fppd)
    fppd.settings(Locale="USA")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate="Easter",
                                              startDateOffset=-60, endDate="2028-02-29")])
    fppd.start(fake_time=f"{now} 12:00:00", tz=ZONE)
    want = {now + n * DAY for n in range(7)}
    assert scheduled_days(fppd) == want == range_days(fppd, now, now + 20 * DAY)[0]


@pytest.mark.parametrize("shown_by", ["live_schedule", "calendar"])
def test_the_month_of_ramadan_after_new_year(fppd, shown_by):
    """From Ramadan to 29 days after it: Ramadan starts on December 15, 2031,
    so on January 5, 2032 the entry runs until the 13th.

    Regression: 6cebdafa42. It stopped on January 2, 29 days after the Ramadan
    that starts in December 2032, as the days near the missing second Ramadan
    of 2030 went by the month and day in their own year."""
    now = datetime.date(2032, 1, 5)
    show(fppd)
    fppd.settings(Locale="Global")
    fppd.write("config/schedule.json", [entry(7, "19:00:00", "20:00:00", startDate="Ramadan",
                                              endDate="Ramadan", endDateOffset=29)])
    fppd.start(fake_time=f"{now} 12:00:00", tz=ZONE)
    until = now + 19 * DAY
    if shown_by == "calendar":
        got = range_days(fppd, now, until).get(0, set())
    else:
        got = {d for d in scheduled_days(fppd) if d <= until}
    assert [str(d) for d in sorted(got)] == [str(now + n * DAY) for n in range(9)]


def chinese_new_year(year):
    """The new moon in China (UTC+8) from January 21 to February 20."""
    first = datetime.date(year, 1, 21)
    k = int((year - 2000) * 12.3685) - 2
    moons = ((new_moon(k + n) + datetime.timedelta(hours=8)).date() for n in range(6))
    return next(d for d in moons if first <= d <= first + 30 * DAY)


# The Global locale's holidays, by calendars worked out here. Good to a day:
# Ramadan and Eid go by observation, and Diwali is on its new moon's day or
# the day before.
HOLIDAYS = {
    "NewYearsDay": fixed(1, 1), "ChineseNewYear": chinese_new_year, "Passover": passover,
    "Easter": easter, "RoshHashanah": rosh_hashanah, "Diwali": diwali_new_moon,
    "ChristmasEve": fixed(12, 24), "Christmas": fixed(12, 25), "NewYearsEve": fixed(12, 31),
}
TABLE_YEARS = range(2024, 2036)
ISLAMIC = {"Ramadan": 9, "EidAlFitr": 10}


def test_every_range_between_holidays_runs_from_one_to_the_next(fppd):
    """Entries from each holiday to each other one, and to itself, with day
    offsets, for the years fppd has dates for (2026 to 2035): each runs from
    every start to the first end that follows it, and on no other day.

    The days a holiday falls on are fppd's own, from entries for that one
    day, checked against calendars worked out here. The second Ramadan of
    2030 and the second Eid of 2033, which fppd's tables don't have, are the
    tabular Islamic calendar's. The ranges are then put together here, from
    the lists of days. The entries are disabled, as only the calendar is
    asked.

    Regression: 6cebdafa42. Around those two dates, ranges with Ramadan or Eid in
    them were days off, in 2030 to 2034. Also guards 21f75334f3, c38e7f7dea
    and d60f1f3e48."""
    names = [*HOLIDAYS, *ISLAMIC]
    ranges = [(s, 0, e, 1) for s in names for e in names]
    ranges += [(s, -30, e, 10) for s in names for e in names if {s, e} & {*ISLAMIC}]
    ranges += [(n, a, n, b) for n in names for a, b in ((0, 29), (20, 40))]
    ranges += [("Ramadan", 20, "EidAlFitr", 1), ("EidAlFitr", 5, "Ramadan", -5)]
    show(fppd)
    fppd.settings(Locale="Global")
    fppd.write("config/schedule.json", [
        entry(7, "19:00:00", "20:00:00", enabled=0, startDate=s, startDateOffset=a, endDate=e, endDateOffset=b)
        for s, a, e, b in [(n, 0, n, 0) for n in names] + ranges])
    fppd.start(fake_time=f"{YEAR}-01-01 12:00:00", tz=ZONE)

    ran = {}
    starts = [datetime.date(y, m, 1) for y in TABLE_YEARS for m in (1, 4, 7, 10)]
    for first, after in zip(starts, starts[1:] + [datetime.date(TABLE_YEARS[-1] + 1, 1, 1)]):
        for i, days in range_days(fppd, first, after - DAY, "&includeDisabled=1").items():
            ran.setdefault(i, set()).update(days)

    falls_on = {}
    for i, name in enumerate(names):
        days = falls_on[name] = sorted(ran[i])
        if name in ISLAMIC:
            dates = [islamic_date(h, ISLAMIC[name]) for h in range(1440, 1465)]
            dates = [d for d in dates if d.year in TABLE_YEARS]
            missing = [d for prev, d in zip(dates, dates[1:]) if d.year == prev.year]
            assert len(missing) == 1, (name, missing)
            days[:] = sorted({*days, *missing})
        else:
            dates = [HOLIDAYS[name](y) for y in TABLE_YEARS]
        assert len(days) == len(dates) and all(abs(d - w) <= DAY for d, w in zip(days, dates)), \
            f"{name}: {[str(d) for d in days]}, expected about {[str(d) for d in dates]}"

    # Two years in, whatever is still going on started and ended in the table
    first = datetime.date(TABLE_YEARS[0] + 2, 1, 1)
    last = datetime.date(TABLE_YEARS[-1], 12, 31) - 30 * DAY  # after that 2036's dates count too
    wrong = []
    for i, (s, a, e, b) in enumerate(ranges, len(names)):
        ends = [d + b * DAY for d in falls_on[e]]
        want = set()
        for start in (d + a * DAY for d in falls_on[s]):
            n = bisect.bisect_left(ends, start)
            end = ends[n] if n < len(ends) else last
            want.update(start + k * DAY for k in range((end - start).days + 1))
        off = sorted(d for d in want ^ ran.get(i, set()) if first <= d <= last)
        if off:
            wrong.append(f"{s} {a:+d} to {e} {b:+d}: {len(off)} days, the first {off[0]}")
    assert not wrong, f"{len(wrong)} of {len(ranges)} ranges are wrong:\n" + "\n".join(wrong)
