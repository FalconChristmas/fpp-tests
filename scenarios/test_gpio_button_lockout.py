"""A GPIO input's re-enable mode (how long the button is ignored after a press)
and its button LED, on fppd's TF-n test pins, so they run in Docker: an input
is high while /tmp/GPIO-TF-n exists, and an LED pin is on while its file does.
"""

import contextlib
import os
import threading
import time

import pytest

from test_conditions import variable

BUTTON, LED = "/tmp/GPIO-TF-6", "/tmp/GPIO-TF-7"
PRESSES, RELEASES = "ButtonPresses", "ButtonReleases"


def count(name):
    return {"command": "Set Variable", "args": [name, "Increment", "", "1", "0", "100", ""]}


def counted(fppd, name=PRESSES):
    return int(float(variable(fppd, name) or 0))


@pytest.fixture
def button(fppd):
    """button(**settings) starts fppd with the one input, counting presses."""
    def clear():
        for f in (BUTTON, LED):
            with contextlib.suppress(FileNotFoundError):
                os.unlink(f)

    def start(**settings):
        fppd.write("config/gpio.json", [{
            "pin": "TF-6", "enabled": True, "mode": "gpio", "desc": "button",
            "debounceTime": 50, "debounceEdge": "both",
            "rising": [count(PRESSES)], "falling": [], "holdTime": 0, "hold": [], **settings}])
        fppd.start()
        if "TF-6" not in [p.get("pin") for p in fppd.get("/gpio") or []]:
            pytest.skip("no TmpFile pins (TF-1...) in this build: a device build has the board's")
        time.sleep(1)  # the input reads the line low first

    clear()
    yield start
    clear()


def down():
    open(BUTTON, "w").close()


def up():
    os.unlink(BUTTON)


def press(seconds=0.3):
    """Down for seconds, then up long enough for the release to be seen."""
    down()
    time.sleep(seconds)
    up()
    time.sleep(0.3)


def pressed(fppd, times, what):
    fppd.wait_for(lambda: counted(fppd) == times, timeout=5, what=what)


@contextlib.contextmanager
def watched_led():
    """Yields a list that is filled, on leaving, with [on, start, seconds] for
    each state of the LED. fppd removes and remakes the pin's file to set a pin
    that is already on, so a gap under 20 ms is no change."""
    seen, done, t0 = [], threading.Event(), time.monotonic()

    def watch():
        while not done.is_set():
            seen.append((time.monotonic() - t0, os.path.exists(LED)))
            time.sleep(0.005)

    t = threading.Thread(target=watch)
    t.start()
    states = []
    try:
        yield states
    finally:
        done.set()
        t.join()
        runs = []
        for at, on in seen:
            if not runs or runs[-1][0] != on:
                runs.append([on, at, 0])
            runs[-1][2] = at - runs[-1][1]
        for on, at, _ in (r for r in runs if r[2] >= 0.02):
            if not states or states[-1][0] != on:
                states.append([on, at, 0])
        for i, s in enumerate(states):
            s[2] = (states[i + 1][1] if i + 1 < len(states) else seen[-1][0]) - s[1]


def test_a_button_with_a_timed_lockout_ignores_presses_until_it_ends(fppd, button):
    """reEnableMode timed, 4 s: the first press runs its command, presses in the
    next seconds run neither the press nor the release command, and one after
    the 4 s runs both again."""
    button(reEnableMode="timed", reEnableDelay=4000, falling=[count(RELEASES)])
    start = time.monotonic()
    press()
    pressed(fppd, 1, "the first press to run its command")
    press()
    press()
    assert time.monotonic() - start < 3.5, "too slow to have pressed inside the lockout"
    assert (counted(fppd), counted(fppd, RELEASES)) == (1, 0), "a locked-out button ran a command"
    time.sleep(max(0, start + 5 - time.monotonic()))
    assert counted(fppd) == 1, "an ignored press ran its command when the lockout ended"
    press()
    pressed(fppd, 2, "a press after the lockout to run its command")
    # That press starts a lockout of its own, so its release is ignored too.
    assert counted(fppd, RELEASES) == 0


def test_a_button_that_starts_a_playlist_is_ignored_until_the_player_is_idle(fppd, button):
    """reEnableMode player_idle: presses while the playlist the button started
    is playing do nothing, however long it plays, and the button works again
    once the player is idle."""
    fppd.write("playlists/Show.json", {
        "name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
        "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 6}]})

    def playing():
        return fppd.get("/fppd/status").get("status_name") == "playing"

    button(reEnableMode="player_idle", rising=[
        count(PRESSES), {"command": "Start Playlist", "args": ["Show", "false", "false"]}])
    press()
    fppd.wait_for(playing, what="the button's playlist to play")
    ignored = 0
    # Past the 2 s a button that starts nothing is locked for.
    for _ in range(5):
        press()
        ignored += playing()
        time.sleep(0.3)
    assert ignored >= 4, "the playlist ended too soon to say anything"
    assert counted(fppd) == 1, "a press during the playlist ran the button's commands"
    fppd.wait_for(lambda: not playing(), timeout=15, what="the playlist to end")
    time.sleep(1.5)  # the player is looked at every half second
    press()
    pressed(fppd, 2, "the button to work once the player is idle")


def test_a_button_that_starts_nothing_works_again_without_a_playlist(fppd, button):
    """reEnableMode player_idle on a button whose command starts no playlist:
    it is not locked for good, but comes back after about two seconds."""
    button(reEnableMode="player_idle")
    start = time.monotonic()
    press()
    press()
    assert time.monotonic() - start < 1.8, "too slow to have pressed inside the lockout"
    time.sleep(0.3)
    assert counted(fppd) == 1, "the button was not locked at all"
    time.sleep(max(0, start + 4 - time.monotonic()))
    press()
    pressed(fppd, 2, "the button to come back with nothing played")


@pytest.mark.parametrize("how, holds", [("held", 1), ("one_short_press", 0), ("two_short_presses", 0)])
def test_hold_needs_one_press_as_long_as_the_hold_time(fppd, button, how, holds):
    """Hold Time 2 s and a re-enable delay of 4 s: only a press of 2 s or more
    runs the Hold commands, also when the button is down again 2 s after a
    short press began.

    Regression, two short presses: 639e41793c (fpp#3373). The release was
    ignored in the lockout, the hold timer went on, and it found the button
    down when it ran out."""
    button(reEnableMode="timed", reEnableDelay=4000, holdTime=2000, hold=[count("Holds")])
    start = time.monotonic()

    def at(seconds):
        time.sleep(max(0, start + seconds - time.monotonic()))

    down()
    if how != "held":
        at(0.3)
        up()
    if how == "two_short_presses":
        at(1.6)
        down()
        assert time.monotonic() - start < 1.9, "too slow to have the button down when the time ran out"
    at(2.6)
    if how != "one_short_press":
        up()
    at(3.3)
    assert counted(fppd) == 1, "the first press runs its command, a second one is locked out"
    assert counted(fppd, "Holds") == holds, f"{how}: Hold ran {counted(fppd, 'Holds')} times"


def test_a_press_ignored_after_a_hold_runs_no_release_command(fppd, button):
    """A press runs its Hold commands, and the next one begins in the lockout
    and ends after it: that press was ignored, and its release runs nothing.

    Guards bbe2d51695 (fpp#3373): the first version of that fix, 639e41793c,
    forgot in the lockout that the Hold had run, and the release command ran."""
    button(reEnableMode="timed", reEnableDelay=4000, holdTime=1000, hold=[count("Holds")],
           falling=[count(RELEASES)])
    start = time.monotonic()
    down()
    fppd.wait_for(lambda: counted(fppd, "Holds") == 1, timeout=3, what="the Hold commands to run")
    up()
    time.sleep(0.3)  # for the release to be seen
    down()
    assert time.monotonic() - start < 3.5, "too slow to have pressed inside the lockout"
    time.sleep(max(0, start + 5 - time.monotonic()))
    up()
    time.sleep(0.3)
    press()  # its release is in the lockout it starts, so it runs nothing either
    pressed(fppd, 2, "a press after the lockout to run its command")
    assert (counted(fppd, RELEASES), counted(fppd, "Holds")) == (0, 1), "the ignored press ran a command"


@pytest.mark.parametrize("active_high", [True, False], ids=["active-high", "active-low"])
def test_a_button_led_follows_the_button(fppd, button, active_high):
    """ledTriggerMode follow_input: lit while the button is down, dark again on
    release, with the pin the other way up for an active-low LED."""
    button(ledPin="TF-7", ledActiveHigh=active_high, ledIdleMode="off", ledTriggerMode="follow_input")

    def lit():
        return os.path.exists(LED) == active_high

    fppd.wait_for(lambda: not lit(), timeout=3, what="the LED to be dark at rest")
    for _ in range(2):
        down()
        fppd.wait_for(lit, timeout=3, what="the LED to light with the button down")
        time.sleep(0.5)
        assert lit(), "the LED went out with the button still down"
        up()
        fppd.wait_for(lambda: not lit(), timeout=3, what="the LED to go dark on release")


def test_a_button_led_flashes_as_often_as_asked(fppd, button):
    """ledTriggerMode flash, 4 times: a press gives four flashes of about
    150 ms, then the LED rests as its idle mode says, here on."""
    button(ledPin="TF-7", ledActiveHigh=True, ledIdleMode="on", ledTriggerMode="flash", ledTriggerParam=4)
    fppd.wait_for(lambda: os.path.exists(LED), timeout=3, what="the LED to be on at rest")
    with watched_led() as states:
        press()
        time.sleep(2.5)
    # On at rest runs into the first flash, and the last dark half into rest:
    # four flashes are four dark spells.
    dark = [s for s in states if not s[0]]
    assert len(dark) == 4, f"LED states {states}"
    assert all(0.08 < s[2] < 0.4 for s in dark), f"LED states {states}"
    assert states[-1][0] and states[-1][2] > 0.8, f"the LED did not come to rest on: {states}"


def test_a_button_led_stays_on_for_the_time_asked(fppd, button):
    """ledTriggerMode timed_on, 1500 ms: a short press lights the LED for
    1.5 s, not only while the button is down."""
    button(ledPin="TF-7", ledActiveHigh=True, ledIdleMode="off", ledTriggerMode="timed_on", ledTriggerParam=1500)
    with watched_led() as states:
        press()
        time.sleep(2.5)
    lit = [s for s in states if s[0]]
    assert len(lit) == 1 and 1.3 < lit[0][2] < 2.0, f"LED states {states}"
    assert not states[-1][0], f"the LED stayed on: {states}"


def test_a_pulsing_button_led_is_steady_while_pressed_and_pulses_again(fppd, button):
    """ledIdleMode pulse, 200 ms: the LED blinks at rest, is lit without a
    break while the button is down, and blinks again after."""
    button(ledPin="TF-7", ledActiveHigh=True, ledIdleMode="pulse", ledPulseRateMs=200,
           ledTriggerMode="follow_input")

    def assert_pulsing(when):
        with watched_led() as states:
            time.sleep(2)
        whole = states[1:-1]
        assert len(whole) >= 5 and all(0.1 < s[2] < 0.4 for s in whole), f"not pulsing {when}: {states}"

    assert_pulsing("at rest")
    down()
    pressed(fppd, 1, "the press to be seen")
    time.sleep(0.3)
    with watched_led() as states:
        time.sleep(1)
    assert [s[0] for s in states] == [True], f"not steady with the button down: {states}"
    up()
    time.sleep(0.3)
    assert_pulsing("after the press")


def test_a_button_led_left_out_of_presses_keeps_its_idle_state(fppd, button):
    """ledTriggerMode none: a press runs its command and the LED stays as it
    was."""
    button(ledPin="TF-7", ledActiveHigh=True, ledIdleMode="on", ledTriggerMode="none")
    fppd.wait_for(lambda: os.path.exists(LED), timeout=3, what="the LED to be on at rest")
    with watched_led() as states:
        press()
        press()
    pressed(fppd, 2, "both presses to run")
    assert [s[0] for s in states] == [True], f"LED states {states}"


@pytest.mark.parametrize("trigger", ["flash", pytest.param("follow_input", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: the release is ignored in the lockout, so the LED stays lit until it ends"))])
def test_a_locked_out_buttons_led_is_dark_until_it_can_be_pressed(fppd, button, trigger):
    """A button whose LED is on when it is ready: after a press the LED is dark
    for the rest of the lockout, and on again when the button works."""
    button(ledPin="TF-7", ledActiveHigh=True, ledIdleMode="on", ledTriggerMode=trigger, ledTriggerParam=1,
           reEnableMode="timed", reEnableDelay=4000)
    fppd.wait_for(lambda: os.path.exists(LED), timeout=3, what="the LED to be on at rest")
    with watched_led() as states:
        press()
        time.sleep(5)
    assert [s[0] for s in states] == [True, False, True], f"LED states {states}"
    assert 2.5 < states[1][2] < 4.5, f"not dark for the lockout: {states}"
    press()
    pressed(fppd, 2, "the button to work with its LED on again")
