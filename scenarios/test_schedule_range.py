"""The calendar's view of the schedule (GET /fppd/schedule/range) against an
independent expansion of the same entries, done here in Python: every day
type, a window past midnight, a repeating command, across the November
clock change -- and against the scheduler's own plan (GET /fppd/schedule),
which is a separate expansion of the same file."""

import datetime

import pytest

from test_holidays import show
from test_schedule_calendar import YEAR, ZONE, entry
from zoneinfo import ZoneInfo

TZ = ZoneInfo(ZONE)
EPOCH = datetime.date(2013, 7, 15)  # FPP's odd/even day epoch

# weekday() numbers: Monday 0 .. Sunday 6
DAYS = {
    7: set(range(7)), 8: {0, 1, 2, 3, 4}, 9: {5, 6}, 10: {0, 2, 4}, 11: {1, 3},
    12: {6, 0, 1, 2, 3}, 13: {4, 5}, 3: {2},
    0x10000 | 0x01000 | 0x00100: {1, 5},  # a custom mask: Tuesday and Saturday
}


def on_day(day_index, d):
    if day_index in (14, 15):
        odd = (d - EPOCH).days % 2 == 1
        return odd == (day_index == 14)
    return d.weekday() in DAYS[day_index]


def local(d, hms):
    h, m, s = map(int, hms.split(":"))
    return int(datetime.datetime(d.year, d.month, d.day, h, m, s, tzinfo=TZ).timestamp())


def expand(entries, first, last):
    """Occurrences (entry index, start, end) of entries on days first..last."""
    out = set()
    d = first
    while d <= last:
        for i, e in enumerate(entries):
            if not on_day(e["day"], d):
                continue
            start, end = local(d, e["startTime"]), local(d, e["endTime"])
            if end < start:  # past midnight: ends the next day
                end = local(d + datetime.timedelta(days=1), e["endTime"])
            step = (e["repeat"] // 100) * 60 if not e["playlist"] else 0
            if step:
                t = start
                while t < end:
                    out.add((i, t, t))  # a command is a point in time
                    t += step
            else:
                out.add((i, start, end))
        d += datetime.timedelta(days=1)
    return out


def entries():
    e = []
    for k, day in enumerate([7, 8, 9, 10, 11, 12, 13, 14, 15, 3, 0x10000 | 0x01000 | 0x00100]):
        e.append(entry(day, f"{6 + k:02d}:00:00", f"{6 + k:02d}:30:00", repeat=0))
    e.append(entry(7, "23:30:00", "00:45:00", repeat=0))  # past midnight
    e.append(entry(7, "05:00:00", "06:00:00", playlist="", command="Set Variable",
                   args=["X", "Value", "1"], repeat=1500))  # every 15 minutes
    return e


def fall_back():
    d = datetime.date(YEAR, 11, 1)
    return d + datetime.timedelta(days=(6 - d.weekday()) % 7)  # first Sunday


def test_calendar_range_matches_the_schedule(fppd):
    """Every occurrence the calendar shows for a week is one the entries
    really have -- no more, no fewer, at the right instants -- including on
    the 25-hour day. Covers c0778b26f, which added the range API."""
    sched = entries()
    sunday = fall_back()
    first = sunday - datetime.timedelta(days=4)  # the Wednesday before
    last = first + datetime.timedelta(days=7)
    show(fppd)
    fppd.write("config/schedule.json", sched)
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    r0, r1 = local(first, "00:00:00"), local(last, "00:00:00")
    got = fppd.get(f"/fppd/schedule/range?start={r0}&end={r1}")["schedule"]["items"]
    shown = {(i["id"], i["startTime"], i["endTime"]) for i in got}
    want = {o for o in expand(sched, first - datetime.timedelta(days=1), last)
            if o[2] >= r0 and o[1] <= r1}
    missing, extra = sorted(want - shown), sorted(shown - want)
    assert not missing and not extra, f"missing {missing[:5]}, extra {extra[:5]}"


def test_calendar_day_summary_counts(fppd):
    """The month view's day summary: one item per entry per day, with the
    repeating command's four occurrences counted."""
    sched = entries()
    first = fall_back() - datetime.timedelta(days=4)
    show(fppd)
    fppd.write("config/schedule.json", sched)
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    r0, r1 = local(first, "00:00:00"), local(first, "23:59:59")
    got = fppd.get(f"/fppd/schedule/range?start={r0}&end={r1}&summary=1")["schedule"]["items"]
    cmd = [i for i in got if i["id"] == len(sched) - 1 and i["startDateInt"] == int(first.strftime("%Y%m%d"))]
    assert len(cmd) == 1 and cmd[0]["count"] == 4, cmd


@pytest.mark.parametrize("query", ["start=0&end=10", "start=100&end=50",
                                   "start=1000&end=999999999", "start=abc&end=def", ""])
def test_calendar_range_bad_queries_are_400(fppd, query):
    """A range that is empty, backwards or over 420 days is refused."""
    import urllib.error
    fppd.start()
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.get("/fppd/schedule/range?" + query)
    assert e.value.code == 400


def test_the_schedulers_plan_matches_the_calendar(fppd):
    """What the scheduler plans to start over the next two days is what the
    calendar shows for them: two expansions of one schedule.json. The two
    days span the fall-back Sunday. (Further out the plan is deliberately
    thinner -- repeating entries stop at a two-day horizon, odd/even days
    at the end of the ScheduleDistance week count -- and it is rebuilt every
    midnight.)"""
    sched = entries()
    saturday = fall_back() - datetime.timedelta(days=1)
    show(fppd)
    fppd.write("config/schedule.json", sched)
    fppd.start(fake_time=f"{saturday.isoformat()} 03:00:00", tz=ZONE)
    now = local(saturday, "03:00:00")
    horizon = now + 2 * 86400 - 1
    plan = fppd.get("/fppd/schedule")["schedule"]["items"]
    planned = {(i["id"], i["startTime"]) for i in plan if now <= i["startTime"] <= horizon}
    got = fppd.get(f"/fppd/schedule/range?start={now}&end={horizon}")["schedule"]["items"]
    shown = {(i["id"], i["startTime"]) for i in got if now <= i["startTime"] <= horizon}
    assert planned == shown, (f"planned only: {sorted(planned - shown)[:5]}, "
                              f"shown only: {sorted(shown - planned)[:5]}")
    assert len(planned) > 10, planned


def test_each_day_choice_runs_on_its_days_of_the_week(fppd):
    """What the scheduler plans to start over a whole week is right for every
    choice in the Day box: one day, everyday, weekdays, weekends, a day mask,
    odd and even days."""
    sched = entries()[:-1]  # without the repeating command, which is planned two days ahead
    first = datetime.date(YEAR, 6, 1)
    first += datetime.timedelta(days=(2 - first.weekday()) % 7)  # a Wednesday
    show(fppd)
    fppd.write("config/schedule.json", sched)
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    end = local(first + datetime.timedelta(days=7), "00:00:00")
    plan = fppd.get("/fppd/schedule")["schedule"]["items"]
    planned = {(i["id"], i["startTime"]) for i in plan if i["startTime"] < end}
    want = {(k, t) for k, t, _ in expand(sched, first, first + datetime.timedelta(days=6))}
    assert planned == want, (f"planned only: {sorted(planned - want)[:5]}, "
                             f"missing: {sorted(want - planned)[:5]}")


@pytest.mark.parametrize("start", [100000000000000000, 400000000000000000])
def test_calendar_range_past_any_year_answers(fppd, start):
    """A range whose start is too far out for a calendar date answers at
    once, with nothing in it, and fppd goes on answering.

    Regression: 698a3e910. The date conversion of such a start failed,
    and the day-by-day walk began from an uninitialized date that came out
    near the epoch: about 10^12 steps holding an API thread, so the request
    never answered.
    """
    show(fppd)
    fppd.write("config/schedule.json", entries())
    fppd.start()
    got = fppd.get(f"/fppd/schedule/range?start={start}&end={start + 86400}", timeout=10)
    assert got["schedule"]["items"] == [], got
    fppd.get("/fppd/status", timeout=5)


def test_calendar_names_each_stop_type(fppd):
    """Each occurrence in the calendar names its entry's stop type."""
    names = {0: "Graceful", 1: "Hard", 2: "Graceful Loop"}
    first = fall_back() - datetime.timedelta(days=4)
    show(fppd)
    fppd.write("config/schedule.json", [entry(7, f"1{t}:00:00", f"1{t}:30:00", stopType=t) for t in names])
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    r0, r1 = local(first, "00:00:00"), local(first, "23:59:59")
    got = fppd.get(f"/fppd/schedule/range?start={r0}&end={r1}")["schedule"]["items"]
    assert {i["id"]: i["stopTypeStr"] for i in got} == names, got


def test_day_summary_is_overridden_only_if_every_occurrence_is(fppd):
    """A day's summary of an entry is flagged overridden only when all of that
    day's occurrences are: part of the entry still plays."""
    first = fall_back() - datetime.timedelta(days=4)
    show(fppd)
    fppd.write("config/schedule.json", [
        entry(7, "12:00:00", "12:20:00"),
        entry(7, "11:00:00", "13:00:00", repeat=6000),  # hourly: 11:00 plays; 12:00 is under entry 0
    ])
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    r0, r1 = local(first, "00:00:00"), local(first, "23:59:59")
    url = f"/fppd/schedule/range?start={r0}&end={r1}"
    full = [i["overridden"] for i in fppd.get(url)["schedule"]["items"] if i["id"] == 1]
    assert sorted(full) == [False, True], full
    summary = [i for i in fppd.get(url + "&summary=1")["schedule"]["items"] if i["id"] == 1]
    assert len(summary) == 1 and summary[0]["count"] == 2 and not summary[0]["overridden"], summary


def test_a_disabled_playlist_overrides_nothing(fppd):
    """With disabled entries included (the calendar's "Show disabled
    entries"), a disabled playlist above another does not flag it overridden:
    the scheduler never runs a disabled entry, so it blocks nothing.  The
    enabled entry an enabled one covers is still flagged.

    Regression: 9ea849418. The range collected every playlist's windows before checking
    the entry was enabled, so the calendar's "Hide overridden" took a playlist
    that would play off the calendar as soon as disabled entries were shown."""
    first = fall_back() - datetime.timedelta(days=4)
    show(fppd)
    fppd.write("config/schedule.json", [
        entry(7, "12:00:00", "14:00:00", enabled=0),
        entry(7, "13:00:00", "13:30:00"),            # under the disabled entry 0: plays
        entry(7, "13:10:00", "13:20:00"),            # under entry 1, enabled: skipped
    ])
    fppd.start(fake_time=f"{first.isoformat()} 03:00:00", tz=ZONE)
    r0, r1 = local(first, "00:00:00"), local(first, "23:59:59")
    for summary in ("", "&summary=1"):
        url = f"/fppd/schedule/range?start={r0}&end={r1}&includeDisabled=1{summary}"
        got = {i["id"]: i["overridden"] for i in fppd.get(url)["schedule"]["items"]}
        assert got == {0: False, 1: False, 2: True}, (summary, got)
    # Without disabled entries, as before.
    url = f"/fppd/schedule/range?start={r0}&end={r1}"
    got = {i["id"]: i["overridden"] for i in fppd.get(url)["schedule"]["items"]}
    assert got == {1: False, 2: True}, got
