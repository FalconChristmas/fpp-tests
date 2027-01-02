"""Extend Schedule with a Limit: the schedule's events within the next Limit
seconds are moved by the same amount."""

import time

from test_schedule_calendar import YEAR, ZONE, entry
from test_scheduler import playing, scheduled_show, status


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


def test_extending_tonight_leaves_the_other_nights_alone(fppd):
    """Extend Schedule moves the end of the run in progress; the same entry
    still ends at its usual time on the days after."""
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 1, "loopCount": 0, "leadIn": [], "leadOut": [],
                                       "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0,
                                                         "duration": 600}]})
    fppd.write("config/schedule.json", [entry(7, "20:00:00", "22:00:00")])
    fppd.start(fake_time=f"{YEAR}-06-10 20:00:05", tz=ZONE)
    fppd.wait_for(lambda: playing(fppd), timeout=15, interval=0.5, what="the scheduled playlist")

    def ends():
        return [i["endTime"] for i in fppd.get("/fppd/schedule")["schedule"]["items"]]
    before = ends()
    assert len(before) > 3, before
    assert fppd.command("Extend Schedule", "300", "7200") == "Schedule Updated"
    fppd.wait_for(lambda: ends()[0] == before[0] + 300, timeout=10, interval=0.5,
                  what="tonight's end to move five minutes")
    time.sleep(3)  # past the reload on the scheduler's next pass
    assert ends() == [before[0] + 300] + before[1:]
