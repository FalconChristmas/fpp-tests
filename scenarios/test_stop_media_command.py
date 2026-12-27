"""Stop Media: stops the file Play Media started, by name."""

import os
import time

import pytest

from audio import write_tone_wav
from test_commands import preset, set_variable, variable
from test_media_commands import slot_status, sounding_seconds


def playing(fppd, *slots):
    return [s for s in slots if (slot_status(fppd, s) or {}).get("status") == "playing"]


def test_stop_media_stops_the_named_file_and_only_that_one(fppd, audio):
    """Stop Media with a file name silences what Play Media started for it,
    leaves a different file playing, and answers "Media Not Running" for a
    name that isn't playing.

    Regression: d97cb8c5e. There was no command to stop a Play Media
    started in the background short of Stop All Media."""
    for name, freq in (("A.wav", 500), ("B.wav", 900)):
        write_tone_wav(os.path.join(fppd.media, "music", name), 20, freq=freq)
    fppd.start()
    fppd.command("Play Media", "A.wav", "1", "0", "1", timeout=10)
    fppd.command("Play Media", "B.wav", "1", "0", "2", timeout=10)
    for slot in (1, 2):
        fppd.wait_for(lambda: (slot_status(fppd, slot) or {}).get("status") == "playing", timeout=5,
                      what=f"slot {slot} to play")
    assert fppd.command("Stop Media", "Nothing.wav", timeout=10) == "Media Not Running"
    assert fppd.command("Stop Media", "A.wav", timeout=10) == "Stopped"
    fppd.wait_for(lambda: (slot_status(fppd, 1) or {}).get("status") != "playing", timeout=5,
                  what="A.wav to stop")
    assert (slot_status(fppd, 2) or {}).get("status") == "playing", slot_status(fppd, 2)
    time.sleep(0.5)
    rec = audio.record()
    time.sleep(1.5)
    heard = sounding_seconds(rec.stop())
    assert heard > 1.0, f"B.wav should still sound, heard {heard:.2f} s"
    assert fppd.command("Stop Media", "B.wav", timeout=10) == "Stopped"
    time.sleep(0.8)
    rec = audio.record()
    time.sleep(1.5)
    heard = sounding_seconds(rec.stop())
    assert heard < 0.2, f"{heard:.2f} s still sounding after Stop Media for both files"


def test_stop_media_stops_a_file_playing_on_two_slots(fppd, audio):
    """One Stop Media silences a file that plays on two slots, and leaves
    another file on a third slot playing.

    Regression: cd4c95a7a6. The second play of the file was registered as
    "A.wav_", a name Stop Media doesn't know, and played on."""
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 30)
    fppd.start()
    for slot, name in ((1, "A.wav"), (2, "A.wav"), (3, "B.wav")):
        fppd.command("Play Media", name, "1", "0", str(slot), timeout=10)
    fppd.wait_for(lambda: playing(fppd, 1, 2, 3) == [1, 2, 3], timeout=10, what="three slots to play")
    assert fppd.command("Stop Media", "A.wav", timeout=10) == "Stopped"
    time.sleep(1)
    left = playing(fppd, 1, 2, 3)
    again = fppd.command("Stop Media", "A.wav", timeout=10)
    assert (left, again) == ([3], "Media Not Running"), \
        f"after Stop Media slots {left} play, and a second one answers {again!r}"
    assert fppd.command("Stop Media", "B.wav", timeout=10) == "Stopped"
    time.sleep(0.8)
    rec = audio.record()
    time.sleep(1.5)
    heard = sounding_seconds(rec.stop())
    assert heard < 0.2, f"{heard:.2f} s still sounding after Stop Media for both files"


@pytest.mark.parametrize("first", ["B.wav", "A.wav"], ids=["after-another-file", "restarted"])
def test_stop_media_stops_a_file_restarted_on_its_slot(fppd, audio, first):
    """A.wav, started again on the slot it plays on, is stopped by Stop
    Media. after-another-file, where A.wav replaces B.wav, always was.

    Regression: cd4c95a7a6. The stopped first play was still registered when
    the second one started, so that one became "A.wav_"."""
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 60)
    fppd.start()
    results = []
    for _ in range(3):
        for name in (first, "A.wav"):
            fppd.command("Play Media", name, "1", "0", "2", timeout=10)
            fppd.wait_for(lambda: playing(fppd, 2), timeout=10, what=f"{name} to play")
            time.sleep(0.5)
        answer = fppd.command("Stop Media", "A.wav", timeout=10)
        time.sleep(1)
        results.append((answer, playing(fppd, 2)))
        fppd.command("Stop All Media", timeout=10)
        time.sleep(0.5)
    assert results == [("Stopped", [])] * 3, f"(Stop Media's answer, slots still playing) per round: {results}"


@pytest.mark.parametrize("second", ["B.wav", "A.wav"], ids=["two-files", "same-file"])
def test_media_stopped_preset_gets_the_file_name(fppd, audio, second):
    """The MEDIA_STOPPED preset gets the name of the file that ended, also
    for one started while the same file played on another slot.

    Regression: cd4c95a7a6. It got "A.wav_"; two-files was always right."""
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 2)
    fppd.write("config/commandPresets.json", {"commands": [
        preset("MEDIA_STOPPED", set_variable("Ended", "%MEDIA_NAME%"))]})
    fppd.start()
    fppd.command("Play Media", "A.wav", "4", "0", "1", timeout=10)
    fppd.command("Play Media", second, "1", "0", "2", timeout=10)
    ended = fppd.wait_for(lambda: variable(fppd, "Ended"), timeout=10, what="MEDIA_STOPPED")
    fppd.command("Stop All Media", timeout=10)
    assert ended == second, f"MEDIA_STOPPED got the name {ended!r} for {second}"
