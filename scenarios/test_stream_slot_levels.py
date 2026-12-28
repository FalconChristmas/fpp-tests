"""The level a file is heard at: its stream slot's volume and Play Media's
Volume Adjust, recorded on a PipeWire null sink."""

import os
import time

import pytest

from test_audio_backends import write_tones_wav
from test_media_commands import slot_status


def write_media(fppd, channels, amplitude):
    write_tones_wav(os.path.join(fppd.media, "music", "Tone.wav"), 20, [1000] + [0] * (channels - 1),
                    amplitude=amplitude)


def level(fppd, audio, adjust="0", slot_volume=None):
    """The peak of the file, played with Play Media on slot 1. A slot volume
    is set while the slot is idle, for this play only."""
    if slot_volume is not None:
        fppd.command("Set Slot Volume", "1", slot_volume, timeout=10)
    fppd.command("Play Media", "Tone.wav", "1", adjust, "1", timeout=10)

    def playing():
        return (slot_status(fppd, 1) or {}).get("status") == "playing"
    fppd.wait_for(playing, timeout=10, what="the file to play")
    time.sleep(1)
    rec = audio.record()
    time.sleep(1)
    samples = rec.stop()
    fppd.command("Stop All Media", timeout=10)
    fppd.wait_for(lambda: not playing(), timeout=10, what="the file to stop")
    time.sleep(0.5)
    return max((abs(x) for x in samples), default=0.0)


@pytest.mark.parametrize("channels", [2, 6])
def test_a_slots_volume_applies_to_every_file(fppd, audio, channels):
    """A slot set to 20 % while idle plays its next file at 20 % of its full
    level, stereo or 5.1.

    Regression: fd16d5f629. A file of more than two channels fades in, and
    the fade ended at full level whatever the slot was set to."""
    write_media(fppd, channels, 0.8)
    fppd.start()
    full = level(fppd, audio)
    assert full > 0.1, f"the file was not heard at full level: {full:.3f}"
    low = level(fppd, audio, slot_volume="20")
    assert 0.17 <= low / full <= 0.23, \
        f"{channels} channels at slot volume 20: {low / full:.2f} of the full level ({full:.3f} -> {low:.3f})"


@pytest.mark.parametrize("channels", [2, 6])
@pytest.mark.parametrize("slot_volume", [None, "50"])
def test_volume_adjust_works_on_a_slot_with_a_volume(fppd, audio, slot_volume, channels):
    """Volume Adjust -100 (1 dB down) changes the level as much on a slot
    with a volume of its own as on one without (None).

    Regression: 16de8bf2a4. Setting a slot's volume left the adjustment out,
    and a file started on such a slot was not adjusted at all."""
    write_media(fppd, channels, 0.4)
    fppd.start()
    peaks = [level(fppd, audio, adjust, slot_volume) for adjust in ("0", "-100")]
    assert peaks[0] > 0.05, f"the file was not heard: {peaks}"
    ratio = peaks[1] / peaks[0]
    assert 0.86 <= ratio <= 0.92, \
        f"with slot volume {slot_volume}, Volume Adjust -100 played at {ratio:.3f} of 0's level"


def test_a_huge_volume_adjust_on_a_silent_slot_costs_no_cpu(fppd, audio):
    """A 5.1 file with a Volume Adjust far out of range, on a slot at volume
    0, plays without keeping a thread of fppd busy.

    Regression: ac4197709d. Zero times an infinite gain is not a number,
    and the thread that starts the file set that level again and again until
    the file ended, as it never equals itself."""
    write_media(fppd, 6, 0.8)
    fppd.start()
    fppd.command("Set Slot Volume", "1", "0", timeout=10)
    fppd.command("Play Media", "Tone.wav", "1", "1000000", "1", timeout=10)
    fppd.wait_for(lambda: (slot_status(fppd, 1) or {}).get("secondsElapsed", 0) >= 1, timeout=15, what="the file to play")

    def cpu():
        """Seconds of CPU time by thread."""
        out = {}
        for tid in os.listdir(f"/proc/{fppd.proc.pid}/task"):
            try:
                with open(f"/proc/{fppd.proc.pid}/task/{tid}/stat") as f:
                    fields = f.read().rpartition(")")[2].split()
            except OSError:
                continue  # it has ended
            out[tid] = (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
        return out
    before = cpu()
    time.sleep(3)
    busy = {tid: t - before[tid] for tid, t in cpu().items() if tid in before}
    fppd.command("Stop All Media", timeout=10)
    print(f"CPU time in 3 s: {sorted(busy.values(), reverse=True)[:5]}")
    assert busy and max(busy.values()) < 1, f"a thread was busy for {max(busy.values()):.2f} s of 3 s"
