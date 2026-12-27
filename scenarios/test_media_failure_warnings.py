"""The banner a media file that won't play raises, and what a playlist does
next: a file cut off, damaged, unreadable or not media at all, and a sound
output that stops taking a song. (That last needs a song with a
pipewiresink of its own: with the PipeWire daemon stopped, fppd's own
output stream keeps the position moving, so its stall watchdog never fires.
A video output that fails is in test_video_display.)

Feature: a67eb306b. Before it a damaged file stopped with only a log
line."""

import os
import subprocess

import pytest



def warnings(fppd):
    return fppd.get("/fppd/status").get("warnings", [])


def banner(fppd, text):
    return next((w for w in warnings(fppd) if text in w), None)


def write_mp4(path, seconds):
    """`seconds` of a tone as MP3 in an ordinary (not fragmented) MP4, the
    moov after the samples, as mp4mux writes it by default."""
    r = subprocess.run(["gst-launch-1.0", "-q", "audiotestsrc", f"num-buffers={seconds * 48000 // 1024}",
                        "samplesperbuffer=1024", "!", "audio/x-raw,rate=48000,channels=1", "!",
                        "audioconvert", "!", "lamemp3enc", "!", "mpegaudioparse", "!",
                        "mp4mux", "!", "filesink", f"location={path}"],
                       capture_output=True, text=True, timeout=120)
    if r.returncode:
        pytest.skip(f"cannot make an MP4 (lamemp3enc, mp4mux): {r.stderr.strip()[-300:]}")


def test_a_cut_off_mp4_says_the_file_is_damaged(fppd, audio):
    """Play Media of an MP4 cut off before its index (a half-finished
    upload) raises "Can't play Cut.mp4: the file looks damaged ...", and
    not the banner for a file that has no audio at all."""
    path = os.path.join(fppd.media, "music", "Cut.mp4")
    write_mp4(path, 4)
    with open(path, "r+b") as f:
        f.truncate(os.path.getsize(path) * 6 // 10)
    fppd.start()
    try:
        fppd.command("Play Media", "Cut.mp4", "1", "0", "1")
    except Exception:
        pass  # refusing it is fine; the banner is what is under test
    w = fppd.wait_for(lambda: banner(fppd, "Can't play Cut.mp4"), timeout=15, interval=0.5,
                      what="the damaged-file banner")
    assert "looks damaged or is not a media file" in w, w
    assert not banner(fppd, "No playable audio"), warnings(fppd)


def test_a_file_that_is_not_media_says_so(fppd, audio):
    """Play Media of a .mp3 that is random bytes raises the damaged-file
    banner naming it."""
    with open(os.path.join(fppd.media, "music", "Noise.mp3"), "wb") as f:
        f.write(os.urandom(64 * 1024))
    fppd.start()
    try:
        fppd.command("Play Media", "Noise.mp3", "1", "0", "1")
    except Exception:
        pass
    w = fppd.wait_for(lambda: banner(fppd, "Can't play Noise.mp3"), timeout=15, interval=0.5,
                      what="the damaged-file banner")
    assert "looks damaged or is not a media file" in w, w


def write_old_codec_wav(path, seconds=8):
    """A WAV said to be DSP Group TrueSpeech, which GStreamer knows but has
    no decoder for here."""
    import random
    import struct
    fmt = struct.pack("<HHIIHH", 0x22, 1, 8000, 1067, 32, 1) + b"\0\0"
    data = random.Random(1).randbytes(1067 * seconds)
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 20 + len(fmt) + len(data)) + b"WAVEfmt " + struct.pack("<I", len(fmt)) +
                fmt + b"data" + struct.pack("<I", len(data)) + data)


@pytest.mark.parametrize("fault", ["damaged", "unreadable", "no-decoder"])
def test_a_playlist_goes_on_past_media_that_fails(fppd, audio, fault):
    """A playlist's first song breaks: its data turns to rubbish half way
    through, the drive stops reading it half way through (med_readerror.c),
    or it is in a format nothing here decodes. The banner says which, and
    the next song is heard."""
    import random
    import shims
    from audio import write_tone_wav
    from show import playlist, status
    from test_audio_backends import tone_level
    name = {"damaged": "Bad.m4a", "unreadable": "Bad.wav", "no-decoder": "Bad.avi"}[fault]
    bad = os.path.join(fppd.media, "videos" if fault == "no-decoder" else "music", name)
    start, entry = {}, {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": name}
    if fault == "damaged":
        r = subprocess.run(["gst-launch-1.0", "-q", "audiotestsrc", "num-buffers=400", "freq=500", "!",
                            "audio/x-raw,rate=48000,channels=1", "!", "voaacenc", "!", "mp4mux", "!",
                            "filesink", f"location={bad}"], capture_output=True, text=True, timeout=60)
        if r.returncode:
            pytest.skip(f"cannot make an M4A (voaacenc, mp4mux): {r.stderr.strip()[-300:]}")
        with open(bad, "r+b") as f:
            size = os.path.getsize(bad)
            f.seek(size // 2)
            f.write(random.Random(1).randbytes(size * 4 // 10))
        why = "looks damaged or is not a media file"
    elif fault == "unreadable":
        write_tone_wav(bad, 8, freq=500)
        start = {"preload": [shims.build("med_readerror.c")],
                 "extra_env": {"READERROR_NAME": name, "READERROR_AT": str(os.path.getsize(bad) // 2)}}
        why = "the file could not be read"
    else:
        from test_video import MODEL, setup
        write_old_codec_wav(bad)
        setup(fppd, [])
        entry["videoOut"] = MODEL
        why = "it uses a format this device can't decode"
    write_tone_wav(os.path.join(fppd.media, "music", "Good.wav"), 20, freq=1500)
    fppd.write("playlists/Two.json", playlist("Two", [
        entry, {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Good.wav"}]))
    fppd.start(**start)
    rec = audio.record()
    fppd.command("Start Playlist", "Two", "false", "false")
    w = fppd.wait_for(lambda: banner(fppd, f"Can't play {name}"), timeout=30, interval=0.2, what="the banner")
    fppd.wait_for(lambda: status(fppd).get("current_song") == "Good.wav" and
                  int(status(fppd).get("seconds_played", 0)) >= 2, timeout=30, what="the next song to play")
    samples = rec.stop()
    assert why in w, w
    assert tone_level(samples[-24000:], 1500) > 0.3, "the next song isn't heard"
    if fault == "unreadable":
        assert max(tone_level(samples[i:i + 4800], 500) for i in range(0, len(samples) - 4800, 4800)) > 0.3, \
            "the good half of the first song wasn't heard"


@pytest.mark.parametrize("when", ["mid-song", "last-second"])
def test_a_playlist_goes_on_past_a_song_whose_sound_output_stops(fppd, audio, when):
    """The sound output stops taking a song (PipeWire is frozen; the song has
    six channels, so it has a pipewiresink of its own). Mid-song: within
    seconds fppd gives it up, a banner says it stalled, and the playlist
    goes on. In its last second: it is counted as played, with no banner,
    and the playlist goes on just the same. With the output back the next
    song is heard."""
    import signal
    import time
    from audio import write_tone_wav
    from show import playlist, status
    from test_audio_backends import tone_level
    from test_media_commands import slot_status
    from test_remote_media import write_six_channel_wav
    length = 30 if when == "mid-song" else 6
    write_six_channel_wav(os.path.join(fppd.media, "music", "Six.wav"), length, length)
    write_tone_wav(os.path.join(fppd.media, "music", "Next.wav"), 60, freq=1500)
    fppd.write("playlists/Two.json", playlist("Two", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": n} for n in ("Six.wav", "Next.wav")]))
    fppd.start()
    fppd.command("Start Playlist", "Two", "false", "false")

    def elapsed():
        s = slot_status(fppd, 1) or {}
        return s.get("status") == "playing" and s["secondsElapsed"] + s["subSecondsElapsed"] / 100
    fppd.wait_for(lambda: elapsed() > (2 if when == "mid-song" else length - 0.8), timeout=30, interval=0.03,
                  what="the song to get there")
    pipewire = audio.procs[0]
    os.kill(pipewire.pid, signal.SIGSTOP)
    try:
        t = time.monotonic()
        fppd.wait_for(lambda: status(fppd).get("current_song") != "Six.wav", timeout=45, what="the song to be given up")
        took = time.monotonic() - t
    finally:
        os.kill(pipewire.pid, signal.SIGCONT)
    assert took > 3, f"precondition: the frozen output held the song (it went on after {took:.1f} s)"
    stalled = banner(fppd, "Playback of Six.wav stalled and was stopped")
    assert bool(stalled) == (when == "mid-song"), warnings(fppd)

    def heard():
        rec = audio.record()
        time.sleep(1.5)
        return tone_level(rec.stop(), 1500) > 0.3
    fppd.wait_for(heard, timeout=60, what="the next song from the output that is back")
    assert status(fppd).get("current_song") == "Next.wav"


def two_songs(fppd, first, *between):
    """Playlist Two: the entry `first`, then `between`, then Good.wav (a
    1500 Hz tone)."""
    from audio import write_tone_wav
    from show import playlist
    write_tone_wav(os.path.join(fppd.media, "music", "Good.wav"), 20, freq=1500)
    fppd.write("playlists/Two.json", playlist("Two", [
        first, *between, {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Good.wav"}]))


def next_song_is_heard(fppd, audio, timeout=30):
    import time
    from show import status
    from test_audio_backends import tone_level

    def heard():
        rec = audio.record()
        time.sleep(1.2)
        return tone_level(rec.stop()[-24000:], 1500) > 0.3
    fppd.wait_for(heard, timeout=timeout, interval=0.1, what="the next song to be heard")
    assert status(fppd).get("current_song") == "Good.wav", status(fppd)


@pytest.mark.parametrize("fault", ["song-no-pipeline", "overlay-element-missing", "display-element-missing",
                                   "display-no-sound-sink"])
def test_a_playlist_goes_on_past_media_whose_pipeline_cannot_be_built(fppd, audio, fault):
    """A playlist's first item is media GStreamer cannot build a pipeline
    for: a song it makes nothing of at all (failparse.c), a video for an
    overlay model or for the display that needs an element which is not
    installed (parseerr.c), and a video for the display with four channels
    of sound where pipewiresink is not installed (nofactory.c). A banner
    names the file, and the next song is heard.

    Coverage, not a red check: no fix is behind it."""
    import fakedrm
    import shims
    from audio import write_tone_wav
    from test_video import MODEL, make_video, setup
    name = "Bad.wav" if fault == "song-no-pipeline" else "Bad.mkv"
    entry = {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": name}
    preload, env, between = [], {}, []
    flag = os.path.join(fppd.media, "tmp", "parseerr")
    if fault == "song-no-pipeline":
        write_tone_wav(os.path.join(fppd.media, "music", name), 8, freq=500)
        preload, env = [shims.build("failparse.c")], {"FAILPARSE_MATCH": "filesrc name=fsrc"}
        logged = "Failed to create GStreamer pipeline"
    else:
        make_video(os.path.join(fppd.media, "videos", name), seconds=8,
                   channels=4 if fault == "display-no-sound-sink" else 2)
        if fault == "overlay-element-missing":
            setup(fppd, [])
            entry["videoOut"] = MODEL
            logged = 'GStreamer pipeline error: no element "fake"'
        else:
            fppd.settings(DisableFakeNetworkBridges="1")
            entry["videoOut"] = fakedrm.CONNECTOR
            preload, env = fakedrm.start_env(fppd)
            logged = ('GStreamer HDMI pipeline error: no element "fake"' if fault == "display-element-missing"
                      else "could not create the audio chain (a GStreamer plugin is missing)")
        if fault == "display-no-sound-sink":
            preload.append(shims.build("nofactory.c"))
        else:
            # Every media pipeline fails while the flag is there: the pause
            # is for taking it away before the next song is made ready.
            preload.append(shims.build("parseerr.c"))
            env["PARSEERR_FLAG"] = flag
            open(flag, "w").close()
            between = [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 4}]
    two_songs(fppd, entry, *between)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Two", "false", "false")
    fppd.wait_for(lambda: banner(fppd, f"Could not start media {name}"), timeout=20, interval=0.1,
                  what="the banner that names the file")
    if between:
        os.unlink(flag)
    next_song_is_heard(fppd, audio)
    assert logged in fppd.log()
    assert bool(banner(fppd, "Failed to create GStreamer media pipeline")) == (fault == "song-no-pipeline"), \
        warnings(fppd)
    assert not banner(fppd, "Could not start media Good.wav"), warnings(fppd)


def test_a_playlist_goes_on_past_a_song_that_is_refused_its_start(fppd, audio):
    """The first song's pipeline is built but refuses to go to PLAYING
    (gst_refuse.c). A banner says playback could not start, fppd gives the
    song up, and the next one is heard.

    Coverage, not a red check: no fix is behind it."""
    import shims
    from audio import write_tone_wav
    write_tone_wav(os.path.join(fppd.media, "music", "Bad.wav"), 40, freq=500)
    two_songs(fppd, {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Bad.wav"})
    log = os.path.join(fppd.media, "tmp", "refused")
    fppd.start(preload=[shims.build("gst_refuse.c")], extra_env={"GST_REFUSE": "playing", "GST_REFUSE_LOG": log})
    fppd.command("Start Playlist", "Two", "false", "false")
    fppd.wait_for(lambda: banner(fppd, "Could not start media playback (pipeline failed to start)"), timeout=15,
                  interval=0.2, what="the banner")
    # Nothing tells the playlist: it waits for the watchdog, about 15 s.
    next_song_is_heard(fppd, audio, timeout=35)
    with open(log) as f:
        assert f.read() == "playing\n", "precondition: one song was refused its start"


@pytest.mark.parametrize("seek", ["works", "refused"])
def test_a_song_that_cannot_resume_where_it_was_plays_from_the_start(fppd, audio, seek):
    """A song (500 Hz for 4 s, then 1500 Hz) is interrupted in its second
    part by Insert Playlist Immediate. It resumes there; when GStreamer
    refuses the seek (gst_refuse.c) it plays from its start instead, and to
    its end, with a line in the log and no banner.

    Coverage, not a red check: no fix is behind it."""
    import array
    import math
    import time
    import wave
    import shims
    from audio import RATE
    from show import playlist, status
    from test_audio_backends import tone_level
    pcm = array.array("h", (int(16000 * math.sin(2 * math.pi * (500 if i < 4 * RATE else 1500) * i / RATE))
                            for i in range(12 * RATE)))
    with wave.open(os.path.join(fppd.media, "music", "Song.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())
    fppd.write("playlists/P.json", playlist("P", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}]))
    fppd.write("playlists/Q.json", playlist("Q", [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 2}]))
    log = os.path.join(fppd.media, "tmp", "refused")
    fppd.start(preload=[shims.build("gst_refuse.c")],
               extra_env={"GST_REFUSE": "seek" if seek == "refused" else "", "GST_REFUSE_LOG": log})

    def in_playlist(name):
        return status(fppd).get("current_playlist", {}).get("playlist") == name
    fppd.command("Start Playlist", "P", "false", "false")
    fppd.wait_for(lambda: int(status(fppd).get("seconds_played", 0)) >= 6, timeout=20, interval=0.1,
                  what="the song's second part")
    fppd.command("Insert Playlist Immediate", "Q", "0", "0", "false")
    fppd.wait_for(lambda: in_playlist("Q"), timeout=5, interval=0.05, what="the inserted playlist")
    rec = audio.record()
    fppd.wait_for(lambda: in_playlist("P"), timeout=10, interval=0.05, what="the song to resume")
    resumed = time.monotonic()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=25, interval=0.1, what="the song to end")
    took = time.monotonic() - resumed
    samples = rec.stop()

    def seconds_of(freq):
        return sum(tone_level(samples[i:i + RATE // 10], freq) > 0.3 for i in range(0, len(samples), RATE // 10)) / 10
    low, high = seconds_of(500), seconds_of(1500)
    said = f"{low} s of the first part and {high} s of the second, over in {took:.1f} s"
    if seek == "works":
        assert low < 0.3 and 4.5 < high < 7, said
    else:
        with open(log) as f:
            assert f.read(), "precondition: a seek was refused"
        assert 3.5 < low < 4.5 and 7.5 < high < 8.5, said
        assert "media will play from the start" in fppd.log()
    assert not warnings(fppd), warnings(fppd)
