"""A player started with what a power cut left of its files: one of them
empty, or the first half of itself. The show that doesn't need that file
goes on, and the log names the file, so there is something to find.

test_power_cut_saves.py is how they get that way; test_config_robustness.py
and test_config_root_shape.py have whole files with the wrong contents.
"""

import json
import time

import pytest

from ddp import DdpReceiver
from fseq import unique_frames
from show import CHANNELS, install, playlist, sequence_entry
from test_playback import assert_faithful, start, wait_idle

ENTRY = {"enabled": 1, "playlist": "Show", "day": 7, "startTime": "18:00:00", "endTime": "22:00:00", "repeat": 1,
         "startDate": "2026-12-01", "endDate": "2026-12-31", "stopType": 0}

FILES = {
    "schedule.json": [ENTRY],
    "variables.json": {"Wins": {"value": "12", "persist": True, "lastUpdated": 1766000000}},
    "commandPresets.json": {"commands": [{"name": "P", "command": "All Lights Off", "args": [], "presetSlot": 1}]},
    "model-overlays.json": {"models": [{"Name": "M", "Type": "Channel", "StartChannel": 1000, "ChannelCount": 30,
                                        "Orientation": "horizontal", "StartCorner": "TL", "StringCount": 1,
                                        "StrandsPerString": 1, "ChannelCountPerNode": 3}]},
    "gpio.json": [{"pin": "P1-7", "enabled": False, "mode": "gpio_pu"}],
    "recurringtasks.json": [{"name": "T", "enabled": False, "command": "All Lights Off", "args": []}],
    "co-other.json": {"channelOutputs": [{"type": "GenericUDP", "enabled": 0}]},
    "co-pixelStrings.json": {"channelOutputs": [{"type": "RPIWS281X", "enabled": 0, "outputs": []}]},
    "channeloutputs.json": {"channelOutputs": [{"type": "LEDPanelMatrix", "enabled": 0}]},
    "ci-universes.json": {"channelInputs": [{"type": "universes", "enabled": 0, "universes": []}]},
    "outputprocessors.json": {"outputProcessors": [{"type": "Brightness", "active": 0}]},
    "sensors.json": {"sensors": []},
}


def damage(fppd, name, how):
    """Save FILES[name] as a cut save leaves it."""
    text = json.dumps(FILES[name], indent=4)
    fppd.write(f"config/{name}", "" if how == "empty" else text[:len(text) // 2])


def show_with(fppd, damaged, how):
    """Play the show with those files damaged: what the controller got, and
    the frames sent."""
    frames = unique_frames(40, CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        for name in damaged:
            damage(fppd, name, how)
        fppd.start()
        start(fppd)
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        return frames, rx.snapshot()


@pytest.mark.parametrize("how", ["empty", "half"])
def test_the_show_plays_with_the_files_it_does_not_need_damaged(fppd, how):
    """Every config file but the outputs' and the output processors' is
    empty, or half of itself. fppd starts, and the sequence reaches the
    controller whole.

    Coverage, not a red check: no fix is behind it."""
    assert_faithful(*show_with(fppd, [n for n in FILES if n != "outputprocessors.json"], how))


@pytest.mark.parametrize("how", ["empty", "half"])
def test_the_show_plays_with_the_output_processors_damaged(fppd, how):
    """outputprocessors.json is empty, or half of itself: the show plays
    without them, as with no such file, rather than going dark.

    Regression: 579bb2227."""
    assert_faithful(*show_with(fppd, ["outputprocessors.json"], how))


def test_damaged_output_processors_are_warned_about_until_saved_again(fppd):
    """fppd started with half an outputprocessors.json warns that it could not
    be parsed; saving a good one takes the warning down.

    Regression: 579bb2227."""
    def warned():
        return [w for w in fppd.get("/fppd/status").get("warnings", []) if "outputprocessors.json" in w]

    damage(fppd, "outputprocessors.json", "half")
    fppd.start()
    fppd.wait_for(warned, timeout=10, what="the warning")
    assert len(warned()) == 1, warned()
    time.sleep(1.1)
    fppd.write("config/outputprocessors.json", FILES["outputprocessors.json"])
    fppd.wait_for(lambda: not warned(), timeout=10, what="the warning to go")


@pytest.mark.parametrize("how", ["empty", "half"])
def test_a_playlist_that_was_cut_short_does_not_stop_the_others(fppd, how):
    """Starting a playlist whose file is empty or cut short leaves the
    player idle, and the next playlist plays.

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(40, CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        text = json.dumps(playlist("Cut", [sequence_entry("Show.fseq")]), indent=4)
        fppd.write("playlists/Cut.json", "" if how == "empty" else text[:len(text) // 2])
        fppd.start()
        try:
            fppd.command("Start Playlist", "Cut", "false", "false")
        except OSError:
            pass  # refused, which is an answer too
        time.sleep(1)
        assert fppd.get("/fppd/status")["status_name"] == "idle"
        since = time.monotonic()
        start(fppd)
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        assert_faithful(frames, rx.snapshot(since=since))


# Read with LoadJsonFromFile(), whose error for text that isn't JSON quotes the
# text and not the file; the others' readers add a line of their own.
UNNAMED = {"schedule.json", "variables.json", "commandPresets.json", "gpio.json", "recurringtasks.json", "sensors.json"}


@pytest.mark.parametrize("name", [
    pytest.param(n, marks=pytest.mark.xfail(strict=True, raises=AssertionError,
                                            reason="fpp bug: LoadJsonFromFile() doesn't say which file it couldn't parse"
                                            )) if n in UNNAMED else n for n in FILES])
def test_a_file_cut_short_is_named_in_the_log(fppd, name):
    """Half a config file is not JSON. The log says which file it is."""
    damage(fppd, name, "half")
    fppd.start()
    time.sleep(1)
    lines = fppd.log().splitlines()
    assert any("Error parsing JSON" in l or name in l for l in lines), "it was read (precondition)"
    assert any(name in l for l in lines), \
        "only: " + "\n".join(l for l in lines if "Error parsing JSON" in l)[:600]
