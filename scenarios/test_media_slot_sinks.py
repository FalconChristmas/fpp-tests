"""Stream slots with an audio output of their own (PipeWireSinkName_2 to _5,
which the audio pages write when a slot is given its own output group)."""

import math
import os
import subprocess
import time

from audio import RATE, SINK, Recording, write_tone_wav
from test_media_commands import slot_status

SECOND = "fpp_test_second"


def tone_level(samples, freq):
    """The amplitude of one frequency in the samples (Goertzel)."""
    w = 2 * math.pi * freq / RATE
    c = 2 * math.cos(w)
    a = b = 0.0
    for x in samples:
        a, b = x + c * a - b, a
    return 2 * math.sqrt(max(a * a + b * b - c * a * b, 0)) / len(samples)


def test_a_slot_plays_to_its_own_output(fppd, audio):
    """Slot 1 plays to the player's output, slot 2 to the one set for it, and
    slot 3, with none set, to the player's: all three at once, each heard
    where it belongs and nowhere else. Coverage, not a red check."""
    subprocess.run(["pactl", "load-module", "module-null-sink", f"sink_name={SECOND}",
                    f"rate={RATE}", "channels=2"], env=audio.env, check=True,
                   stdout=subprocess.DEVNULL, timeout=15)
    freqs = {1: 500, 2: 1000, 3: 2000}
    for slot, freq in freqs.items():
        write_tone_wav(os.path.join(fppd.media, "music", f"Slot{slot}.wav"), 12, freq=freq, amplitude=0.25)
    fppd.settings(PipeWireSinkName=SINK, PipeWireSinkName_2=SECOND)
    fppd.start()
    for slot in freqs:
        fppd.command("Play Media", f"Slot{slot}.wav", "1", "0", str(slot))
    for slot in freqs:
        fppd.wait_for(lambda: (slot_status(fppd, slot) or {}).get("status") == "playing", timeout=10,
                      what=f"slot {slot} to play")
    time.sleep(1)
    first, second = Recording(audio.env, SINK), Recording(audio.env, SECOND)
    time.sleep(3)
    heard = {}
    for name, rec in (("player", first), ("second", second)):
        samples = rec.stop()[RATE:2 * RATE]
        assert len(samples) == RATE, f"{len(samples)} samples from the {name} output"
        heard[name] = {slot: round(tone_level(samples, f), 4) for slot, f in freqs.items()}
    want = {"player": {1, 3}, "second": {2}}
    for name, levels in heard.items():
        got = {slot for slot, l in levels.items() if l > 0.02}
        assert got == want[name], f"slots heard at the {name} output: {heard}"
        assert all(l < 0.002 for slot, l in levels.items() if slot not in want[name]), heard
