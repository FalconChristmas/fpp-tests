"""The power goes while the player saves a setting. The file is then the old
one or the new one, whole, whatever the moment.

cutsave.c ends the process after each step of the save in turn (the file
emptied, half written, written, renamed). That is the kindest power cut there
is: all that was written has reached the disk, in order.
"""

import json
import os
import time

import pytest

import shims
from fppinit import fppinit  # noqa: F401 -- the fixture
from phpapi import php_api
from test_audio_boot_cards import JACK, JACK_APLAY, one_card_box, setup_audio
from test_fppinit_audio_cards import carry

# A player's settings file: what a cut save must not lose.
SETTINGS = {"HostName": "Christmas", "fppMode": "player", "MultiSyncEnabled": "1", "volume": "63",
            "AudioOutput": "0", "LogLevel_General": "info", "TimeZone": "Australia/Adelaide"}


def settings_whole(text):
    """Every setting the player had is there, and the last line is complete."""
    lines = text.split("\n")
    return lines[-1] == "" and all(any(line.startswith(f"{k} = ") for line in lines) for k in SETTINGS)


def json_whole(*names):
    def check(text):
        try:
            data = json.dumps(json.loads(text))
        except ValueError:
            return False
        return all(n in data for n in names)
    return check


def run_each_step(fppd, path, save, whole):
    """save(env) once uncut, to count the save's steps, then once for each
    step, cut after it. Returns the steps, and {step: what was left} for the
    ones that left neither the old file nor the new one."""
    with open(path) as f:
        old = f.read()
    assert whole(old), "the file to start with (precondition)"
    log = os.path.join(fppd.media, "tmp", "cutsave.log")
    env = {"CUTSAVE_FILE": path, "CUTSAVE_LOG": log}

    def once(at):
        with open(path, "w") as f:
            f.write(old)
        if os.path.exists(log):
            os.unlink(log)
        died = save(dict(env, CUTSAVE_AT=str(at)))
        with open(path) as f:
            text = f.read()
        steps = open(log).read().splitlines() if os.path.exists(log) else []
        return died, steps, text

    died, steps, text = once(0)
    assert steps and not died, "the save was seen and finished (precondition)"
    assert whole(text) and text != old, f"the save changed the file (precondition): {text[:500]!r}"
    broken = {}
    for at in range(1, len(steps) + 1):
        died, seen, text = once(at)
        assert died and len(seen) == at, f"cut after step {at} (precondition): died {died}, {seen}, {text!r}"
        if not whole(text):
            broken[f"{at}: {steps[at - 1]}"] = text[-60:]
    return steps, broken


def fppd_saves(fppd, change):
    """save() for a file fppd writes: change(fppd) makes it save."""
    arm = os.path.join(fppd.media, "tmp", "arm")

    def save(env):
        if os.path.exists(arm):
            os.unlink(arm)
        fppd.start(preload=[shims.build("cutsave.c")], extra_env=dict(env, CUTSAVE_ARM=arm))
        open(arm, "w").close()
        try:
            change(fppd)
        except (OSError, AssertionError):
            pass  # it died answering
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and fppd.proc.poll() is None and env["CUTSAVE_AT"] != "0":
            time.sleep(0.05)
        died = fppd.proc.poll() is not None
        fppd.kill()
        fppd.out.close()
        return died
    return save


IN_PLACE = "fpp bug: {} empties the file and writes it again in place, so a power cut can lose all of it"


@pytest.mark.parametrize("what", [
    pytest.param("settings", marks=pytest.mark.xfail(
        strict=True, raises=AssertionError, reason=IN_PLACE.format("SettingsConfig::persistSetting()"))),
    pytest.param("variables", marks=pytest.mark.xfail(
        strict=True, raises=AssertionError, reason=IN_PLACE.format("SaveJsonToFile() (PutFileContents())"))),
])
def test_a_save_by_fppd_cut_short_leaves_a_whole_file(fppd, what):
    """fppd saves a log level to the settings file, or a persistent variable
    to variables.json, and the power goes: everything saved before is still
    there."""
    fppd.settings(**SETTINGS)
    fppd.exit_expected = True
    if what == "settings":
        path, whole = os.path.join(fppd.media, "settings"), settings_whole

        def change(f):
            f.post("/fppd/log/level/debug:Schedule", timeout=5)
    else:
        path = fppd.write("config/variables.json", {
            "Wins": {"value": "12", "persist": True, "lastUpdated": 1766000000}})
        whole = json_whole("Wins")

        def change(f):
            f.command("Set Variable", "Losses", "Value", "3", "1", "0", "100", "", "true", timeout=5)
    steps, broken = run_each_step(fppd, path, fppd_saves(fppd, change), whole)
    assert not broken, f"of {steps}, cut after: {broken}"


SCHEDULE = [{"enabled": 1, "playlist": "Show", "day": 7, "startTime": "18:00:00", "endTime": "22:00:00",
             "repeat": 1, "startDate": "2026-12-01", "endDate": "2026-12-31", "stopType": 0}]
OUTPUTS = {"channelOutputs": [{"type": "universes", "enabled": 1, "startChannel": 1, "channelCount": -1,
                               "universes": []}]}
PLAYLIST = {"name": "Show", "version": 3, "repeat": 0, "loopCount": 0, "desc": "Main show", "leadIn": [],
            "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 5}], "leadOut": [],
            "playlistInfo": {"total_duration": 5, "total_items": 1}}

API = {
    # file -> (contents, whole, method, path, body)
    "settings": (None, settings_whole, "PUT", "/settings/volume", "42"),
    "config/plugin.fpp-Show": ("".join(f'{k} = "{v}"\n' for k, v in SETTINGS.items()), settings_whole,
                               "PUT", "/plugin/fpp-Show/settings/volume", "42"),
    "config/schedule.json": (SCHEDULE, json_whole("Show"), "POST", "/schedule",
                             [dict(SCHEDULE[0], startTime="17:00:00")]),
    "config/co-universes.json": (OUTPUTS, json_whole("universes"), "POST", "/channel/output/universeOutputs",
                                 {"channelOutputs": [dict(OUTPUTS["channelOutputs"][0], enabled=0)]}),
    "playlists/Show.json": (PLAYLIST, json_whole("Main show"), "POST", "/playlist/Show",
                            dict(PLAYLIST, repeat=1)),
}
BAD = {"settings", "config/plugin.fpp-Show"}


@pytest.mark.parametrize("name", [
    pytest.param(n, marks=pytest.mark.xfail(strict=True, raises=AssertionError,
                                            reason=IN_PLACE.format("WriteSettingToFile()")) if n in BAD else ())
    for n in API])
def test_a_save_by_the_web_ui_cut_short_leaves_a_whole_file(fppd, name):
    """The web UI saves a setting, a plugin's setting, the schedule, the
    channel outputs or a playlist, and the power goes: the file is the old
    one or the new one."""
    contents, whole, method, api_path, body = API[name]
    fppd.settings(**SETTINGS)
    os.makedirs(os.path.join(fppd.media, "plugins", "fpp-Show"), exist_ok=True)
    path = fppd.write(name, contents) if contents is not None else os.path.join(fppd.media, name)

    def save(env):
        with php_api(fppd, dict(env, LD_PRELOAD=shims.build("cutsave.c"))) as api:
            answer = api.request(method, api_path, body)
            return answer is None and api.died()
    steps, broken = run_each_step(fppd, path, save, whole)
    assert not broken, f"of {steps}, cut after: {broken}"


def test_what_a_cut_save_leaves_behind_is_harmless(fppd):
    """A save cut before its rename leaves its temporary file beside the
    playlist. It isn't offered as a playlist, fppd starts, the playlist is
    there as it was, and saving it again works.

    Coverage, not a red check: no fix is behind it."""
    contents, whole, method, api_path, body = API["playlists/Show.json"]
    path = fppd.write("playlists/Show.json", contents)
    env = {"CUTSAVE_FILE": path, "CUTSAVE_AT": "1", "CUTSAVE_LOG": os.path.join(fppd.media, "tmp", "cutsave.log"),
           "LD_PRELOAD": shims.build("cutsave.c")}
    with php_api(fppd, env) as api:
        assert api.request(method, api_path, body) is None and api.died(), "it was cut (precondition)"
    left = [f for f in os.listdir(os.path.dirname(path)) if f != "Show.json"]
    assert left, "it left a temporary file (precondition)"
    fppd.start()
    with php_api(fppd) as api:
        assert json.loads(api.request("GET", "/playlists")) == ["Show"], left
        assert "Main show" in json.dumps(json.loads(api.request("GET", "/playlist/Show")))
        with open(path) as f:
            before = f.read()
        api.request(method, api_path, body)
        with open(path) as f:
            after = f.read()
        assert whole(after) and after != before, "the next save was not kept"


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: every boot with a sound card rewrites the settings file in place "
                          "(setupAudio's setRawSetting(\"AudioCardType\"), which doesn't look whether it changed)")
def test_power_lost_again_while_booting_leaves_the_settings(fppinit):
    """The power comes back, the player boots, and the power goes again as
    fppinit sets up a sound card that has not changed since the last boot:
    the settings are all still there.

    This is the likeliest moment of all for a player on a generator or a
    time switch, and nobody was saving anything."""
    fppinit.settings(**SETTINGS)
    maps = one_card_box(fppinit, JACK, JACK_APLAY, "Headphones")
    path = os.path.join(fppinit.media, "settings")
    for _ in range(2):
        setup_audio(fppinit, maps)
        carry(fppinit)
    with open(path) as f:
        settled = f.read()
    assert settings_whole(settled), f"a boot that is let finish keeps them (precondition): {settled}"
    with open(shims.build("cutsave.c"), "rb") as f:
        fppinit.write_bytes("cutsave.so", f.read())
    r = fppinit._run(["/usr/bin/env", "LD_PRELOAD=/fpp-test-media/fakesys.so /fpp-test-media/cutsave.so",
                      "FAKESYS=" + maps, "ASAN_OPTIONS=verify_asan_link_order=0:detect_leaks=0",
                      "CUTSAVE_AT=1", "CUTSAVE_FILE=/home/fpp/media/settings",
                      "CUTSAVE_LOG=/home/fpp/media/tmp/cutsave.log",
                      "/opt/fpp/src/fppinit", "setupAudio"], timeout=240, media_home=True)
    with open(path) as f:
        left = f.read()
    assert settings_whole(left), (f"cut after {fppinit.media_file('tmp/cutsave.log')!r}, fppinit's exit {r.returncode}: "
                                  f"{len(left)} of {len(settled)} bytes left: {left!r}")
