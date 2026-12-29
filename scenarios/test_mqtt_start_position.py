"""set/playlist/<name>/startPosition over MQTT: the item to play once the
current one ends.

Items are numbered as in the playlist file: from 0 across the lead-in, the
main playlist and the lead-out, a sub-playlist being one item. playlist()
puts the reset of the trace first in the lead-in, so that is item 0.
"""

import time

import pytest

from test_mqtt_control import HOST, PORT, broker, publish
from test_mqtt_playlist_status_topics import _connected, _start_p, _Subscriber
from test_playlist_commands import start, status_name, wait_idle, wait_in_pause, wait_trace
from test_playlist_entries import pause, playlist, status, step, trace

CONFIRMED = "playlist/position/status "
REFUSED = "as the next item of playlist"


def ask(fppd, item, name="P"):
    """Ask for the item, and wait for fppd to confirm it."""
    with _Subscriber("playlist/position/status") as s:
        time.sleep(0.3)  # a retained confirmation of the one before
        before = len(s.got)
        publish(f"set/playlist/{name}/startPosition", str(item))
        fppd.wait_for(lambda: CONFIRMED + str(item).strip() in s.got[before:], timeout=5, interval=0.05,
                      what=f"fppd to confirm item {item}; got {s.got}")


def ask_refused(fppd, item, name="P"):
    """Ask for an item that can't play next: logged, and not confirmed."""
    logged = fppd.log().count(REFUSED)
    with _Subscriber("playlist/position/status") as s:
        time.sleep(0.3)
        before = len(s.got)
        publish(f"set/playlist/{name}/startPosition", str(item))
        fppd.wait_for(lambda: fppd.log().count(REFUSED) == logged + 1, timeout=5, interval=0.05,
                      what=f"item {item!r} to be refused in the log")
        time.sleep(0.2)
        assert s.got[before:] == [], f"{item!r} was refused and confirmed"


# 0 reset, 1 step 1, 2 pause, 3 step 2 | 4 step 3, 5 step 4 | 6 step 5, 7 step 6
SECTIONS = {"lead_in": [step(1), pause(3), step(2)], "main": [step(3), step(4)],
            "lead_out": [step(5), step(6)]}


@pytest.mark.parametrize("topic", ["set/playlist/P/startPosition", "playlist/sectionPosition/set"])
@pytest.mark.parametrize("item, want", [(7, "16"), (5, "1456"), (1, "1" + "123456")])
def test_the_item_asked_for_plays_next(fppd, topic, item, want):
    """During the pause in the lead-in, an item of the lead-out, the main
    playlist or the lead-in itself is asked for. The pause runs to its end,
    then that item plays and the playlist goes on from there. The request is
    used once: asked for again, item 1 comes back past the pause only one
    more time.

    Regression: b3aa1f116 (fpp issue 3301). The number was confirmed on
    playlist/position/status and then never read: the playlist went on with
    its normal next item.
    """
    with broker():
        _start_p(fppd, **SECTIONS)
        began = time.monotonic()
        with _Subscriber("playlist/position/status") as s:
            publish(topic, str(item))
            fppd.wait_for(lambda: CONFIRMED + str(item) in s.got, timeout=5, interval=0.05,
                          what="fppd to confirm the item")
        assert trace(fppd) == "1", "the current item was cut short"
        wait_idle(fppd)
        assert time.monotonic() - began > 2, "the current item was cut short"
    assert trace(fppd) == want


def test_from_the_lead_out_back_to_the_main_playlist(fppd):
    """Asked for in the lead-out, an item of the main playlist plays next, and
    the lead-out follows again."""
    with broker():
        fppd.write("playlists/P.json", playlist("P", main=[step(1), step(2)],
                                                lead_out=[step(3), pause(3), step(4)]))
        fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
        fppd.start()
        _connected(fppd)
        start(fppd, "P")
        wait_in_pause(fppd, "123")
        ask(fppd, 2)
        wait_idle(fppd)
    assert trace(fppd) == "123" + "234"


def test_a_repeating_playlist_uses_the_request_once(fppd):
    """In a repeating playlist the item asked for plays next, also from the
    last item, and the passes after it are whole again."""
    with broker():
        # 0 reset | 1 step 1, 2 pause, 3 step 2, 4 step 3, 5 pause
        _start_p(fppd, repeat="true", main=[step(1), pause(3), step(2), step(3), pause(3)])
        ask(fppd, 4)
        wait_in_pause(fppd, "13")
        ask(fppd, 3)
        wait_in_pause(fppd, "1323")
        wait_in_pause(fppd, "13231")
        wait_in_pause(fppd, "1323123")
        fppd.command("Stop Now")


def test_a_random_playlist_plays_the_item_asked_for_then_the_rest(fppd):
    """The number is the item's in the playlist file, also in a shuffled
    playlist. The others play after it, each once, as after Start Playlist At
    Item. Three times, as the shuffle alone gets it right one time in six."""
    fppd.write("playlists/P.json", playlist("P", lead_in=[pause(2)], main=[step(d) for d in range(1, 7)],
                                            random=1))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        for digit in (4, 2, 5):
            start(fppd, "P")
            wait_in_pause(fppd, "")
            ask(fppd, 1 + digit)
            wait_idle(fppd)
            got = trace(fppd)
            assert got[0] == str(digit), f"item {1 + digit} asked for, played {got}"
            assert sorted(got) == list("123456"), got


@pytest.mark.parametrize("item, want", [(3, "15623"), (5, "13"), (4, "123")])
def test_a_sub_playlist_is_one_item(fppd, item, want):
    """Items are numbered as in the playlist file, not as loaded, where a
    sub-playlist's own items are counted one by one."""
    fppd.write("playlists/Sub.json", {"name": "Sub", "repeat": 0, "loopCount": 0, "leadIn": [],
                                      "mainPlaylist": [step(5), step(6)], "leadOut": []})
    with broker():
        # 0 reset | 1 step 1, 2 pause, 3 Sub, 4 step 2, 5 step 3
        _start_p(fppd, main=[step(1), pause(3), {"type": "playlist", "enabled": 1, "playOnce": 0, "name": "Sub"},
                             step(2), step(3)])
        ask(fppd, item)
        wait_idle(fppd)
    assert trace(fppd) == want


def test_a_number_the_playlist_does_not_have_changes_nothing(fppd):
    """Numbers out of range and a payload that is no number are refused with a
    line in the log. They aren't confirmed, and the item asked for before
    them still plays next. With nothing playing, any number is refused."""
    fppd.write("playlists/None.json", {"name": "None", "repeat": 0, "loopCount": 0, "leadIn": [],
                                       "mainPlaylist": [], "leadOut": []})
    with broker():
        # 0 reset | 1 step 1, 2 pause, 3 step 2, 4 step 3, 5 an empty playlist
        _start_p(fppd, main=[step(1), pause(8), step(2), step(3),
                             {"type": "playlist", "enabled": 1, "playOnce": 0, "name": "None"}])
        ask(fppd, "4\n")  # the line end is no part of the number
        for item in ("-1", "5", "6", "4294967300", "99999999999999999999", "four", "3x", "3.9", ""):
            ask_refused(fppd, item)
        assert trace(fppd) == "1"
        wait_idle(fppd)
        assert trace(fppd) == "13"
        ask_refused(fppd, 1)
        assert status_name(fppd) == "idle"


# 0 reset | 1 step 1, 2 pause, 3 step 2, 4 step 3, 5 step 4 | 6 step 5, 7 step 6
FORGET = {"main": [step(1), pause(4), step(2), step(3), step(4)], "lead_out": [step(5), step(6)]}


@pytest.mark.parametrize("command, want", [
    (("Next Playlist Item",), "123456"),
    (("Prev Playlist Item",), "1123456"),
    # Which counts from 1: step 1
    (("Start Playlist At Item", "P", "2", "false", "false"), "1123456"),
    (("Start Playlist", "Q", "false", "false"), "789"),
    (("Stop Gracefully",), "156"),
    (("Stop Gracefully", "true"), "123456"),
], ids=["next", "prev", "start at item", "another playlist", "stop gracefully", "stop after loop"])
def test_what_forgets_the_request(fppd, command, want):
    """Next, Prev, a stop and a start after the request: the playlist goes on
    as they say, without the item asked for before.

    Not a red check: before the fix, no request was used at all."""
    fppd.write("playlists/Q.json", playlist("Q", main=[step(7), pause(1), step(8), step(9)]))
    with broker():
        _start_p(fppd, **FORGET)
        ask(fppd, 5)
        fppd.command(*command)
        wait_idle(fppd)
    assert trace(fppd) == want


def test_no_request_brings_a_stopping_playlist_back(fppd):
    """Once Stop Gracefully is on, an item asked for is refused, in the main
    playlist, in the lead-out, and with the stopping playlist paused. While
    stopping after the loop it plays, but not once the lead-out has begun."""
    # 0 reset | 1 step 1, 2 pause, 3 step 2, 4 step 3 | 5 step 4, 6 pause, 7 step 5
    sections = {"main": [step(1), pause(4), step(2), step(3)], "lead_out": [step(4), pause(4), step(5)]}
    with broker():
        _start_p(fppd, repeat="true", **sections)
        fppd.command("Stop Gracefully")
        ask_refused(fppd, 4)
        fppd.command("Pause Playlist")
        fppd.wait_for(lambda: status_name(fppd) == "paused", timeout=3, interval=0.05, what="the pause")
        ask_refused(fppd, 4)
        fppd.command("Resume Playlist")
        wait_in_pause(fppd, "14")
        ask_refused(fppd, 3)
        wait_idle(fppd)
        assert trace(fppd) == "145"

        start(fppd, "P", repeat=True)
        wait_in_pause(fppd, "1")
        fppd.command("Stop Gracefully", "true")
        ask(fppd, 4)
        wait_in_pause(fppd, "134")
        ask_refused(fppd, 3)
        wait_idle(fppd)
        assert trace(fppd) == "1345"


def test_asked_for_while_the_playlist_is_paused(fppd):
    """Paused, the playlist stays on its item. Resumed, that item plays the
    rest of its time and the one asked for follows."""
    with broker():
        _start_p(fppd, **FORGET)
        fppd.command("Pause Playlist")
        fppd.wait_for(lambda: status_name(fppd) == "paused", timeout=3, interval=0.05, what="the pause")
        ask(fppd, 5)
        time.sleep(4)
        assert trace(fppd) == "1" and status_name(fppd) == "paused"
        fppd.command("Resume Playlist")
        wait_idle(fppd)
    assert trace(fppd) == "1456"


def test_asked_for_in_the_global_pause(fppd):
    """In the Global Pause Between Sequences nothing plays, so the item asked
    for plays next, in place of the one that waits, and without a second
    pause before it."""
    gap = 4
    fppd.write("playlists/P.json", {
        "name": "P", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
        "mainPlaylist": [step(1), step(2), step(3), step(4)], "globalPauseBetweenSequencesMS": gap * 1000})
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        fppd.command("Set Variable", "trace", "Value", "0")
        start(fppd, "P")
        began = time.monotonic()
        fppd.wait_for(lambda: trace(fppd) == "1" and status(fppd)["global_pause"]["active"], timeout=5,
                      interval=0.05, what="the first gap")
        time.sleep(1)
        ask(fppd, 3)
        assert trace(fppd) == "1", "it didn't wait for the pause to end"
        wait_trace(fppd, "14")
        took = time.monotonic() - began
        wait_idle(fppd)
    assert trace(fppd) == "14"
    assert gap - 0.5 < took < gap + 1.5, f"the pause of {gap} s took {took:.1f} s"


def test_asked_for_in_a_playlist_of_commands_only(fppd):
    """A repeating playlist whose items take no time makes one pass a second
    and holds the next one between them. The item asked for in that time
    starts the next pass.

    A pass that is slow on a busy machine isn't followed by a hold, so there
    are a few tries."""
    fppd.write("playlists/P.json", {"name": "P", "repeat": 1, "loopCount": 0, "leadIn": [], "leadOut": [],
                                    "mainPlaylist": [step(1), step(2)]})
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    seen = []
    with broker():
        fppd.start()
        _connected(fppd)
        fppd.command("Set Variable", "trace", "Value", "0")
        start(fppd, "P", repeat=True)
        for _ in range(5):
            fppd.wait_for(lambda: (trace(fppd) or "").endswith("12"), timeout=5, interval=0.02, what="a pass")
            fppd.command("Set Variable", "trace", "Value", "0")
            publish("set/playlist/P/startPosition", "1")
            fppd.wait_for(lambda: len(trace(fppd) or "") >= 3, timeout=6, interval=0.02, what="the next passes")
            seen.append(trace(fppd))
            if "22" in "2" + seen[-1]:
                break
        fppd.command("Stop Now")
    assert "22" in "2" + seen[-1], f"item 1 never started a pass: {seen}"


def test_with_a_playlist_inserted(fppd):
    """A playlist inserted after the current item plays first, and the item
    asked for before follows when it has ended. While it plays, a request is
    for the inserted playlist: of a range of two items only those two are
    taken, and one asked for from the last of them plays again."""
    # 0 step 5, 1 step 6, 2 pause, 3 step 7
    fppd.write("playlists/Q.json", {"name": "Q", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                    "mainPlaylist": [step(5), step(6), pause(3), step(7)]})
    with broker():
        _start_p(fppd, **FORGET)
        ask(fppd, 5)
        fppd.command("Insert Playlist After Current", "Q", "2", "3", "false")  # counted from 1
        wait_in_pause(fppd, "16")
        ask_refused(fppd, 0)
        ask_refused(fppd, 3)
        ask(fppd, 1)
        wait_in_pause(fppd, "166")
        wait_idle(fppd)
    assert trace(fppd) == "166" + "456"


def test_an_insert_at_the_end_does_not_lose_the_request(fppd):
    """The request is made on the last item of an inserted playlist, and then
    another playlist is inserted. That one normally takes the place of a
    playlist that is over, but this one still has an item to play."""
    for name, items in (("Q", [step(2), step(5), pause(4)]), ("R", [step(6)])):
        fppd.write(f"playlists/{name}.json", {"name": name, "repeat": 0, "loopCount": 0, "leadIn": [],
                                               "leadOut": [], "mainPlaylist": items})
    with broker():
        _start_p(fppd, main=[step(1), pause(2), step(9)])
        fppd.command("Insert Playlist After Current", "Q", "-1", "-1", "false")
        wait_in_pause(fppd, "125")
        ask(fppd, 1)
        fppd.command("Insert Playlist After Current", "R", "-1", "-1", "false")
        wait_in_pause(fppd, "12565")
        wait_idle(fppd)
    assert trace(fppd) == "125659"
