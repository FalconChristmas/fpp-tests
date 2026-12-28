"""Where media is in time: a song's time remaining, media that follows the
show on another slot, and the offset between sound and lights across a
pause. Heard on a PipeWire null sink."""

import array
import math
import os
import statistics
import time
import wave

import pytest

import shims
from audio import write_tone_wav
from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, playlist, status
from test_media_commands import slot_status

RATE = 48000


@pytest.mark.parametrize("mode", ["named", "random"])
def test_time_remaining_is_the_playing_songs(fppd, audio, mode):
    """In a repeating playlist over a 14 s and a 5 s song, the short song's
    elapsed and remaining time add up to about 5 s when it follows the long
    one: with an entry for each song (named), and with one random entry.

    Regression: c6dbb6af99. The random entry kept the longest length it had
    seen, and showed the short song with 13 s to go."""
    write_tone_wav(os.path.join(fppd.media, "music", "Long.wav"), 14)
    write_tone_wav(os.path.join(fppd.media, "music", "Short.wav"), 5)
    entry = {"type": "media", "enabled": 1, "playOnce": 0}
    main = [dict(entry, fileMode="randomAudio")] if mode == "random" else \
        [dict(entry, mediaName="Long.wav"), dict(entry, mediaName="Short.wav")]
    fppd.write("playlists/Loop.json", playlist("Loop", main))
    fppd.start()
    fppd.command("Start Playlist", "Loop", "true", "false")

    def on(song):
        return lambda: status(fppd).get("current_song") == song
    fppd.wait_for(on("Long.wav"), timeout=60, what="the long song")
    fppd.wait_for(on("Short.wav"), timeout=60, interval=0.1, what="the short song after it")
    time.sleep(1)
    got = []
    for _ in range(5):
        st = status(fppd)
        if st.get("current_song") == "Short.wav":
            got.append((int(st["seconds_played"]), int(st["seconds_remaining"])))
        time.sleep(0.5)
    fppd.command("Stop Now")
    assert got, "Short.wav was not sampled"
    assert all(3 <= p + r <= 6 for p, r in got), f"(played, remaining) of the 5 s song: {got}"


def seeks(fppd):
    return [l for l in fppd.log().splitlines() if "drifted" in l]


@pytest.mark.parametrize("sync", ["false", "true"])
@pytest.mark.parametrize("case", ["looped", "started-late"])
def test_media_shorter_than_the_song_plays_to_its_end(fppd, audio, case, sync):
    """A 5 s file plays all its passes beside a 45 s song, with Sync To Show
    and without: looped, 4 passes from the song's start; and started-late,
    one pass that starts 12 s into the song.

    Regression: c3eb18465c. A synced slot was sought to the song's own
    position, past the file's end: 4 passes were over after 6 s, and the
    late one after 3 s."""
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 45)
    write_tone_wav(os.path.join(fppd.media, "music", "Jingle.wav"), 5, freq=600)
    fppd.write("playlists/Song.json", playlist("Song", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}]))
    fppd.start()
    fppd.command("Start Playlist", "Song", "false", "false")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the song")
    loops = 4
    if case == "started-late":
        loops = 1
        fppd.wait_for(lambda: int(status(fppd).get("seconds_played") or 0) >= 12, timeout=20, what="12 s into the song")

    def playing():
        return (slot_status(fppd, 2) or {}).get("status") == "playing"
    fppd.command("Play Media", "Jingle.wav", str(loops), "0", "2", "", sync, timeout=10)
    fppd.wait_for(playing, timeout=5, interval=0.05, what="slot 2 to play")
    began = last = time.monotonic()
    while time.monotonic() - last < 1.5 and time.monotonic() - began < 30:
        if playing():
            last = time.monotonic()
        time.sleep(0.1)
    played = last - began
    fppd.command("Stop Now")
    fppd.command("Stop All Media")
    assert played >= 5 * loops - 1, \
        f"{loops} pass(es) of a 5 s file played {played:.1f} s of {5 * loops} s; seeks: {seeks(fppd)[:3]}"


@pytest.mark.parametrize("offset", [0, 1000])
def test_media_as_long_as_the_song_joins_it(fppd, audio, offset):
    """Sync To Show puts a file as long as the song, started 5 s into it, at
    the song's position at once, also with a globalMediaOffset.

    Regression: c3eb18465c. The seek went to the reported position, which
    has the offset taken off, so with an offset of 1000 the slot was still
    1 s behind and was sought again every half second."""
    for name, freq in (("Song.wav", 1000), ("Other.wav", 600)):
        write_tone_wav(os.path.join(fppd.media, "music", name), 40, freq=freq)
    fppd.write("playlists/Song.json", playlist("Song", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}]))
    fppd.settings(globalMediaOffset=str(offset))
    fppd.start()
    fppd.command("Start Playlist", "Song", "false", "false")
    fppd.wait_for(lambda: int(status(fppd).get("seconds_played") or 0) >= 5, timeout=20, what="5 s into the song")
    fppd.command("Play Media", "Other.wav", "1", "0", "2", "", "true", timeout=10)
    fppd.wait_for(lambda: seeks(fppd), timeout=10, what="the slot to be sought to the song")
    time.sleep(4)

    def position(slot):
        st = slot_status(fppd, slot)
        return st["secondsElapsed"] + st["subSecondsElapsed"] / 100
    gap = position(1) - position(2)
    fppd.command("Stop Now")
    fppd.command("Stop All Media")
    # Two, in case the first one took longer than the time to the next check.
    assert abs(gap) < 0.5 and len(seeks(fppd)) <= 2, \
        f"slot 2 is {gap:.2f} s behind the song after {len(seeks(fppd))} seeks: {seeks(fppd)[:3]}"


SECS = 24


def freq_of(k):
    return 400 + 100 * k


def write_numbered_bursts(path):
    """A burst of 0.2 s at every whole second k from 1, at freq_of(k)."""
    pcm = array.array("h", bytes(2 * SECS * RATE))
    for k in range(1, SECS):
        for i in range(RATE // 5):
            pcm[k * RATE + i] = int(16000 * math.sin(2 * math.pi * freq_of(k) * i / RATE))
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())


def heard_bursts(rec, samples):
    """[(k, the time burst k was heard to begin)], told apart by pitch."""
    out, quiet, i = [], RATE, 0
    while i < len(samples) - RATE // 10:
        if abs(samples[i]) <= 0.1:
            quiet += 1
            i += 1
            continue
        if quiet > RATE // 4:
            part = samples[i + 480:i + 480 + RATE // 10]
            ups = sum(1 for a, b in zip(part, part[1:]) if a < 0 <= b)
            k = round((ups / (len(part) / RATE) - 400) / 100)
            if 1 <= k < SECS:
                out.append((k, rec.time_of(i)))
        quiet = 0
        i += 1
    return out


@pytest.mark.parametrize("offset,entry,interrupt", [
    (0, "both", "pause"), (1000, "both", "pause"), (1000, "both", "insert"), (1000, "both", "pause-at-once"),
    (1000, "both", "pause-at-once-slow"), (1000, "media", "pause")])
def test_a_resumed_song_keeps_its_offset(fppd, audio, offset, entry, interrupt):
    """A song's lights are as far behind its sound right after a resume as
    they were before the pause: by globalMediaOffset. And the sound goes on
    where it stopped. With Pause and Resume Playlist, with Insert Playlist
    Immediate, for a media entry alone, and for a pause before the offset has
    passed and the lights have started (pause-at-once), where the song starts
    over. That too on a player where building a pipeline takes 0.5 s
    (pause-at-once-slow, slowparse.c).

    Regression: 773de327fe. The media went back by the offset at the resume
    and started together with the lights, which took 4 s to fall back.
    Offset 0 was always right.

    Regression: d57dca0fc4. The slow player's lights came 0.5 s early after the
    resume: the offset was counted from before the media's start."""
    preload = [shims.build("slowparse.c")] if interrupt == "pause-at-once-slow" else []
    interrupt = interrupt.removesuffix("-slow")
    frames = unique_frames(SECS * 20, CHANNELS)
    write_fseq(os.path.join(fppd.media, "sequences", "Song.fseq"), frames)
    write_numbered_bursts(os.path.join(fppd.media, "music", "Song.wav"))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": entry, "enabled": 1, "playOnce": 1, "sequenceName": "Song.fseq", "mediaName": "Song.wav"}]))
    fppd.write("playlists/Gap.json", playlist("Gap", [{
        "type": "pause", "enabled": 1, "playOnce": 0, "duration": 2}]))
    fppd.settings(DisableFakeNetworkBridges="1", globalMediaOffset=str(offset))
    marks = {f: i // 20 for i, f in enumerate(frames) if i % 20 == 0 and i}

    def elapsed():
        return (slot_status(fppd, 1) or {}).get("secondsElapsed", 0)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start(preload=preload, extra_env={"SLOWPARSE_MS": "500"})
        rec = audio.record()
        fppd.command("Start Playlist", "Song", "false", "false")
        if interrupt == "pause-at-once":
            fppd.wait_for(lambda: (slot_status(fppd, 1) or {}).get("status") == "playing", interval=0.02,
                          what="the song to start")
        else:
            fppd.wait_for(lambda: elapsed() >= 5, timeout=20, interval=0.02, what="5 s into the song")
        time.sleep(0.4)
        paused = time.monotonic()
        if interrupt == "insert":
            fppd.command("Insert Playlist Immediate", "Gap", "0", "0", "false")
            fppd.wait_for(lambda: status(fppd)["current_playlist"]["playlist"] == "Gap", timeout=5,
                          interval=0.05, what="the inserted playlist")
            fppd.wait_for(lambda: status(fppd)["current_playlist"]["playlist"] == "Song", timeout=10,
                          interval=0.05, what="the song to resume")
        else:
            fppd.command("Pause Playlist")
            time.sleep(2)
            fppd.command("Resume Playlist")
        time.sleep(7)
        samples = rec.stop()
        received = rx.snapshot()
    fppd.command("Stop Now")
    resumed = paused + 1
    sound = heard_bursts(rec, samples)
    before = [k for k, t in sound if t < resumed]
    after = [k for k, t in sound if t >= resumed]
    if entry == "both":
        check_lights(sound, received, marks, offset, resumed, interrupt)
    first = 1 if interrupt == "pause-at-once" else before[-1] + 1
    assert after[:4] == list(range(first, first + 4)), f"sound by song second: {before}, after the resume {after}"


def check_lights(sound, received, marks, offset, resumed, interrupt):
    """Every song second is shown offset ms after it is heard."""
    shown = {}
    for t, d in received:
        if d in marks:
            shown.setdefault((t >= resumed, marks[d]), t)
    lags = {(t >= resumed, k): round((shown[(t >= resumed, k)] - t) * 1000)
            for k, t in sound if (t >= resumed, k) in shown}
    print(f"offset {offset}: lights behind the sound (ms), by (after the resume, song second): {lags}")
    was = [v for (late, _), v in lags.items() if not late]
    now = [v for (late, _), v in lags.items() if late]
    if interrupt != "pause-at-once":
        assert len(was) >= 3 and abs(statistics.median(was) - offset) < 200, f"before the pause: {lags}"
    assert len(now) >= 3 and all(abs(v - offset) < 300 for v in now), f"after the resume: {lags}"
