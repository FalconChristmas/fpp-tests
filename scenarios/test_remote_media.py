"""A MultiSync remote playing its own copy of the show's media keeps it with
the master.

This script is the master: open, start, then a media sync every half second
(as GStreamerOut sends them) with positions on the monotonic clock. The
remote's sound is timed burst by burst off its card's sink (bursts.py)
against when the master's timeline puts each burst.

Only meaningful against a real card -- the remote steers its sound onto the
master's clock, and against a null sink that runs on a VM timer there is
nothing steady to steer to -- so these run with run-local.sh --host-audio
(FPP_TESTS_HOST_AUDIO); FPP_TESTS_REMOTE_SECONDS sets the length (default
120). Bursts are judged from 20 s in: a remote starting after the master
first seeks to it, then slews the rest.
"""

import json
import os
import re
import shutil
import socket
import statistics
import subprocess
import time

import pytest

from bursts import StreamRecorder, burst_tone, card_ppm, card_status, offsets_against
from multisync import PORT, sync_packet

# The remote's resync seek (GStreamerOut::AdjustFeedSpeed, LogInfo): each one
# is an audible dropout.
RESYNC_SEEK = re.compile(r"GStreamer feed sync: [+-]?\d+ ms from the master .*seeking to")


def _remote_follows(fppd, audio, master_name, settle_s=20, delay=None, seen=None):
    """Play as the master for the remote set up in fppd; the remote's sound
    against the master's timeline, ms, per burst from settle_s on.

    delay(k) -> seconds to hold back the k-th media sync (1-based): it goes
    out that late still carrying the position it was due with, as a packet
    the network held does. seen, a dict, gets seeks_before_late: the resync
    seeks fppd had logged when the first held-back packet went out."""
    secs = int(os.environ.get("FPP_TESTS_REMOTE_SECONDS", "120"))
    rec = StreamRecorder(audio.card_sink)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    statuses = []
    try:
        fppd.start()
        time.sleep(2)
        send("open", "media", 0, 0.0, master_name)
        time.sleep(1)
        send("start", "media", 0, 0.0, master_name)
        t0 = time.monotonic()
        nxt = t0 + 0.5
        k = 0
        held = None  # (send at, position it was due with)
        while time.monotonic() < t0 + secs:
            now = time.monotonic()
            if held and now >= held[0]:
                send("sync", "media", 0, held[1], master_name)
                held = None
            if now >= nxt:
                k += 1
                hold = delay(k) if delay else 0.0
                if hold > 0:
                    if seen is not None and "seeks_before_late" not in seen:
                        seen["seeks_before_late"] = len(RESYNC_SEEK.findall(fppd.log()))
                    held = (nxt + hold, nxt - t0)
                else:
                    send("sync", "media", 0, now - t0, master_name)
                nxt += 0.5
                st = card_status()
                if st:
                    statuses.append(st)
                fppd.check_alive()
            time.sleep(0.01)
        send("stop", "media", 0, 0.0, master_name)
        time.sleep(2)
    finally:
        rec.stop()
        sock.close()
    offs = offsets_against(rec.burst_times(card_ppm(statuses)), t0, int((secs - 1) // 2))
    print(f"\nremote sound minus master, ms, every 5th burst: {[round(o) for _, o in offs[::5]]}")
    late = [o for k, o in offs if 1 + 2 * k >= settle_s]
    assert len(late) >= (secs - settle_s) // 2 - 2, f"only {len(late)} bursts heard after {settle_s} s"
    print(f"from {settle_s} s: median {statistics.median(late):+.1f}, min {min(late):+.1f}, max {max(late):+.1f} ms")
    return late


def test_remote_audio_follows_the_master(fppd, audio):
    """A remote's own copy of the show audio plays within 50 ms of the
    master's timeline, and holds there.

    Regression: 71fd2d8a4. AdjustSpeed() corrected with GStreamer rate
    changes, which the persistent output stream can't play: it runs at the
    card's rate, so a sped-up feed only queued audio where nothing saw it.
    The remote settled 0.4-0.6 s behind the master (and mp3/FLAC refuse an
    instant rate change outright, so every correction was a flushing seek).
    Now the feed's speed is steered and resampled to the card's rate.

    Verified with run-local.sh --host-audio on a Pi 5 I2S HAT: +114 ms
    median (+111..+127) on 73f7fd82d, -1.4 ms (-3..+1) on 71fd2d8a4; an mp3
    on the parent settled +0.4-0.6 s behind. (A wav: an mp3 from GStreamer's
    lamemp3enc has no LAME header and plays 25 ms late by itself.)"""
    if not os.environ.get("FPP_TESTS_HOST_AUDIO"):
        pytest.skip("needs a real sound card: run-local.sh --host-audio")
    burst_tone(os.path.join(fppd.media, "music", "Song.wav"),
               int(os.environ.get("FPP_TESTS_REMOTE_SECONDS", "120")) + 5)
    fppd.settings(fppMode="remote")
    late = _remote_follows(fppd, audio, "Song.wav")
    assert max(abs(o) for o in late) <= 50, f"the remote's sound strayed {max(abs(o) for o in late):.0f} ms from the master"
    assert max(late) - min(late) <= 30, f"the remote's sound wandered {max(late) - min(late):.0f} ms"


def test_remote_audio_rides_out_late_packets(fppd, audio):
    """Sync packets that arrive late don't make a remote's audio seek: with
    one media sync in twenty (every 10 s, from 30 s) held back 100 ms -- what
    a 2.4 GHz Wi-Fi link does to some of them -- the remote makes no resync
    seek after the first late packet, and its sound stays within 50 ms of the
    master's.

    Regression: 7f573e2d3. AdjustFeedSpeed() steered by every packet as it
    arrived. A late one carries a position the master has moved past, so it
    read as the remote ~100 ms ahead, past the 50 ms seek threshold: the
    seek pulled the sound back by the delay, the landing taught the next
    seek to aim that much further ahead, and each late packet cost two or
    three audible seeks (22 in one five-minute song on a Pi 5 remote on
    2.4 GHz Wi-Fi). Now it decides on the lowest reading of the last two
    seconds, the rule MasterFrame0() steers a remote's lights by
    (d9b8f5d3b).

    Needs a real card: run-local.sh --host-audio, on each side of the fix
    (verify-fix.sh builds in Docker, which has none). Verified with
    run-local.sh --host-audio on a Pi 5 with an I2S DAC, optimized builds:
    on the parent, 04ee4931e, 27 resync seeks after the late packets began,
    three per late packet, and the sound settled ~100 ms ahead of the
    master; on 7f573e2d3, no seek, -3..+8 ms (2 of 2). (Also on a Pi 5
    with a USB card against 10.3: 27 seeks without the fix, a pass with
    it.)"""
    if not os.environ.get("FPP_TESTS_HOST_AUDIO"):
        pytest.skip("needs a real sound card: run-local.sh --host-audio")
    secs = int(os.environ.get("FPP_TESTS_REMOTE_SECONDS", "120"))
    assert secs >= 60, "FPP_TESTS_REMOTE_SECONDS must leave room for late packets after 30 s"
    burst_tone(os.path.join(fppd.media, "music", "Song.wav"), secs + 5)
    # The seeks are counted from their LogInfo line: below info, none would be.
    fppd.settings(fppMode="remote", LogLevel_MediaOut="info")
    seen = {}
    late = _remote_follows(fppd, audio, "Song.wav", seen=seen,
                           delay=lambda k: 0.1 if k >= 50 and k % 20 == 0 else 0.0)
    assert "seeks_before_late" in seen, "no late packet was sent"
    seeks = len(RESYNC_SEEK.findall(fppd.log())) - seen["seeks_before_late"]
    assert seeks == 0, f"{seeks} resync seeks after the late packets began (each an audible dropout)"
    assert max(abs(o) for o in late) <= 50, f"the remote's sound strayed {max(abs(o) for o in late):.0f} ms from the master"
    assert max(late) - min(late) <= 30, f"the remote's sound wandered {max(late) - min(late):.0f} ms"


def test_remote_video_sound_follows_the_master(fppd, audio):
    """A remote showing a video for the master's audio file (the projector
    setup: master plays Song.mp3, remote has videos/Song.mp4) plays the
    video's sound within 50 ms of the master.

    Regression: 35d0909f9. The video's sound went to a pipewiresink of its
    own on the system clock; each rate change the remote made queued sound
    there, and it ended up ~180 ms behind the master and drifting. Now it
    feeds the slot's output stream and is steered with the picture.

    Needs a connected display: FPP_TESTS_VIDEO_OUT names the connector
    (e.g. HDMI-A-2), and ffmpeg to make the video. Verified with run-local.sh
    --host-audio on a Pi 5 I2S HAT with HDMI: +183 ms median (+181..+196)
    on 71fd2d8a4, -6 ms (-8..-3) on 35d0909f9."""
    connector = os.environ.get("FPP_TESTS_VIDEO_OUT")
    if not os.environ.get("FPP_TESTS_HOST_AUDIO") or not connector:
        pytest.skip("needs a real sound card and a display: run-local.sh --host-audio, FPP_TESTS_VIDEO_OUT")
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg to make the video")
    secs = int(os.environ.get("FPP_TESTS_REMOTE_SECONDS", "120")) + 5
    wav = os.path.join(fppd.media, "tmp", "burst.wav")
    burst_tone(wav, secs)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
                    "-i", wav, "-t", str(secs), "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                    "-g", "30", "-c:a", "aac", "-shortest", os.path.join(fppd.media, "videos", "Song.mp4")],
                   check=True)
    fppd.settings(fppMode="remote", VideoOutput=connector)
    late = _remote_follows(fppd, audio, "Song.mp3")
    assert max(abs(o) for o in late) <= 50, f"the video's sound strayed {max(abs(o) for o in late):.0f} ms from the master"
    assert max(late) - min(late) <= 30, f"the video's sound wandered {max(late) - min(late):.0f} ms"


FIRST_SYNC = re.compile(r"GStreamer started playing: \S*?(C\d)\.mp4|GStreamer feed sync: master .*\(this packet ([-+][\d.]+) ms\)")


def test_a_remote_learns_how_far_its_clips_start_off_the_master(fppd, audio):
    """A remote whose sound is heard later than its master's -- an output
    path 80 ms longer: the master's media syncs say it is 80 ms further on
    than the remote can be -- starts the clips of a video playlist that much
    further in once it has seen it: from the seventh clip on, each starts
    within 30 ms of the master, rather than 80 ms and more behind at every
    clip.

    Fixed by 7e4f920b4. Before it every clip started on a fresh stream at
    the master's start packet, the same distance behind; the remote's speed
    servo took most of a clip to close it, and the next clip opened the gap
    again: on a camera, a remote's picture a frame or two behind the
    master's at each change of video, closing over ten seconds.

    Needs a real card and a display (Docker's null sink under ASan starts
    each clip anywhere from 90 to 230 ms late, so there is no steady
    difference to learn): run-local.sh --host-audio, FPP_TESTS_VIDEO_OUT
    naming the connector, and ffmpeg. Verified with run-local.sh
    --host-audio on a Pi 5 with a sound card and HDMI: every clip 118-148
    ms behind on the parent, 0bc731f4f; on the fix, within 25 ms from the
    sixth clip on (3 of 3)."""
    connector = os.environ.get("FPP_TESTS_VIDEO_OUT")
    if not os.environ.get("FPP_TESTS_HOST_AUDIO") or not connector:
        pytest.skip("needs a real sound card and a display: run-local.sh --host-audio, FPP_TESTS_VIDEO_OUT")
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg to make the videos")
    lead = 0.080
    clip_s = 4.0
    names = [f"C{i}" for i in range(10)]
    for n in names:
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
                        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", str(clip_s + 0.5),
                        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "30",
                        "-c:a", "aac", "-shortest", os.path.join(fppd.media, "videos", f"{n}.mp4")],
                       check=True)
    fppd.settings(fppMode="remote", VideoOutput=connector, LogLevel_MediaOut="debug")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    try:
        fppd.start()
        time.sleep(2)
        for i, n in enumerate(names):
            send("open", "media", 0, 0.0, f"{n}.mp4")
            send("start", "media", 0, 0.0, f"{n}.mp4")
            t0 = time.monotonic()
            prepared = i + 1 >= len(names)
            nxt = 0.5
            while (t := time.monotonic() - t0) < clip_s:
                if t >= nxt:
                    send("sync", "media", 0, t + lead, f"{n}.mp4")
                    nxt += 0.5
                    if t >= 2.0 and not prepared:
                        send("prepare", "media", 0, 0.0, f"{names[i + 1]}.mp4")
                        prepared = True
                time.sleep(0.005)
            fppd.check_alive()
            send("stop", "media", 0, clip_s + lead, f"{n}.mp4")
    finally:
        sock.close()
    firsts, clip = {}, None
    for m in FIRST_SYNC.finditer(fppd.log()):
        if m.group(1):
            clip = m.group(1)
        elif clip and clip not in firsts:
            firsts[clip] = float(m.group(2))
    print(f"\neach clip's first error against the master, ms: {firsts}")
    used = len(re.findall(r"Using \S*C\d\.mp4 prepared for slot 1", fppd.log()))
    assert used >= len(names) - 2, f"only {used} clips started from their prepared pipeline"
    late = [firsts.get(n) for n in names[6:]]
    assert None not in late, f"a clip was never synced: {firsts}"
    assert max(abs(e) for e in late) <= 30, \
        f"the remote still started clips {max(abs(e) for e in late):.0f} ms from the master after five to learn from: {firsts}"


LOG_TIME = re.compile(r"^\S+ (\d+):(\d+):([\d.]+) ", re.M)
HELD_BACK = re.compile(r"GStreamer: picture held back ([\d.]+) ms to meet the sound")
PLAYING_AGAIN = re.compile(r"GStreamer sync state: PAUSED -> PLAYING")


def _log_seconds(line):
    m = LOG_TIME.match(line)
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3)) if m else None


def test_a_resync_seek_doesnt_hold_a_remotes_picture_back(fppd, audio):
    """A remote's resync seek on a video with sound, slow to preroll
    (keyframes 10 s apart, so the accurate seek decodes seconds of 1080p),
    doesn't hold the picture back by however long that takes: the hold
    stays under 300 ms (the sound's path, ~60 ms) through the seek.

    Fixed by fpp 6140d9129. The seek flushed the video's sound from the
    output stream; while the pipeline prerolled again, the position loop
    measured the sound's latency against the feed's last sample, still
    where the flush left it, so it grew with the wall clock -- 50 ms per
    50 ms report -- and the picture was held back by it all (to 1.85 s on a
    Pi 4 remote). The seek's first frame waited that long.

    Needs a real card and a display: run-local.sh --host-audio,
    FPP_TESTS_VIDEO_OUT naming the connector, and ffmpeg. Verified with
    run-local.sh --host-audio on a Pi 5 with a sound card and HDMI (a 0.85
    s seek): held back 676-722 ms on the parent, 933f24b6a (3 of 3); under
    60 ms on the fix (3 of 3)."""
    connector = os.environ.get("FPP_TESTS_VIDEO_OUT")
    if not os.environ.get("FPP_TESTS_HOST_AUDIO") or not connector:
        pytest.skip("needs a real sound card and a display: run-local.sh --host-audio, FPP_TESTS_VIDEO_OUT")
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg to make the video")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "40",
                    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "300",
                    "-c:a", "aac", "-shortest", os.path.join(fppd.media, "videos", "Seek.mp4")],
                   check=True)
    fppd.settings(fppMode="remote", VideoOutput=connector, LogLevel_MediaOut="debug")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    try:
        fppd.start()
        time.sleep(2)
        send("open", "media", 0, 0.0, "Seek.mp4")
        send("start", "media", 0, 0.0, "Seek.mp4")
        t0 = time.monotonic()
        nxt = 0.5
        while (t := time.monotonic() - t0) < 24:
            if t >= nxt:
                # 12 s in, the master is 5 s further on: the remote seeks to
                # ~17.5 s, decoding from the keyframe at 10 s.
                send("sync", "media", 0, t + (5.0 if t >= 12 else 0.0), "Seek.mp4")
                nxt += 0.5
                fppd.check_alive()
            time.sleep(0.005)
        send("stop", "media", 0, 0.0, "Seek.mp4")
        time.sleep(2)
    finally:
        sock.close()
    lines = fppd.log().splitlines()
    seek = next((i for i, l in enumerate(lines) if RESYNC_SEEK.search(l)), None)
    assert seek is not None, "the remote never seeked to the master's jump: the test, not fppd, needs a look"
    resumed = next((i for i in range(seek, len(lines)) if PLAYING_AGAIN.search(lines[i])), None)
    assert resumed is not None, "the remote never played again after its seek"
    preroll = _log_seconds(lines[resumed]) - _log_seconds(lines[seek])
    held = [float(m.group(1)) for l in lines[seek:resumed + 1] if (m := HELD_BACK.search(l))]
    after = [float(m.group(1)) for l in lines[resumed + 1:] if (m := HELD_BACK.search(l))]
    print(f"\nseek prerolled in {preroll:.2f} s; held back during it {held}, after {after[:5]}")
    assert preroll >= 0.5, f"the seek prerolled in {preroll:.2f} s, too quick to show the fault: the test needs a slower seek"
    assert max(held + after, default=0) <= 300, \
        f"the picture was held back {max(held + after):.0f} ms through a {preroll:.2f} s seek"


def test_a_remote_moves_to_the_masters_next_file_on_a_sync_packet(fppd, audio):
    """A remote playing A.wav that gets a media sync for B.wav -- the
    master has moved on and the open packet was lost -- opens B.wav and
    plays it, with no "Error starting media" warning.

    Regression: 84f4ee28b (OpenMediaOutput). With media already open,
    OpenMediaOutput() unlocked mediaOutputLock to close it and then
    unlocked it again; the second unlock threw std::system_error, which
    was caught and reported as "Error starting media B.wav: Operation not
    permitted": that sync was lost, and B.wav opened only on the next one,
    with an error on the banner. Runs in Docker against the null sink (the
    audio fixture)."""
    from audio import write_tone_wav
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 30)
    fppd.settings(fppMode="remote", LogLevel_MediaOut="debug")  # "started playing" is a debug line
    fppd.start()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))

    def started(name):
        return re.search(r"GStreamer started playing: \S*/music/" + re.escape(name) + "$",
                         fppd.log(), re.M)
    try:
        time.sleep(2)
        send("open", "media", 0, 0.0, "A.wav")
        send("start", "media", 0, 0.0, "A.wav")
        fppd.wait_for(lambda: started("A.wav"), timeout=15, interval=0.25, what="A.wav to play")
        for t in (1.0, 1.5, 2.0, 2.5):
            send("sync", "media", 0, t, "B.wav")
            time.sleep(0.5)
        fppd.wait_for(lambda: started("B.wav"), timeout=15, interval=0.25,
                      what="B.wav to replace A.wav")
        errors = [w for w in fppd.get("/fppd/status").get("warnings", []) if "starting media" in w]
        assert not errors, errors
        assert "System exception starting media" not in fppd.log()
        send("stop", "media", 0, 0.0, "B.wav")
    finally:
        sock.close()


def test_a_remotes_first_media_tells_plugins_a_playlist_started(fppd, audio):
    """A remote has no playlists, but plugins that only get going when one
    starts need to work there too: on the first media it plays, a script
    plugin's playlist callback gets a "start" for a playlist called FPP
    Remote, and only on the first.

    Regression: f4c9e9729 ("Hopefully fix crash") moved this into the
    media-open path; the crash it was after is not reproduced here. Runs in
    Docker against the null sink (the audio fixture)."""
    from audio import write_tone_wav
    from test_plugin_scripts import events, plugin
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 30)
    d = plugin(fppd)
    fppd.settings(fppMode="remote")
    fppd.start()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))

    def calls():
        return [json.loads(line[len("playlist --data "):]) for line in events(d)
                if line.startswith("playlist --data ")]
    try:
        time.sleep(2)
        assert not calls(), "a playlist start before any media"
        send("open", "media", 0, 0.0, "A.wav")
        send("start", "media", 0, 0.0, "A.wav")
        try:
            fppd.wait_for(calls, timeout=15, interval=0.25, what="a playlist callback")
        except TimeoutError as e:
            raise AssertionError(f"{e}; the plugin got {events(d)}") from None
        first = calls()[0]
        assert first.get("Action") == "start" and first.get("name") == "FPP Remote", first
        send("stop", "media", 0, 0.0, "A.wav")
        time.sleep(1)
        send("open", "media", 0, 0.0, "B.wav")
        send("start", "media", 0, 0.0, "B.wav")
        time.sleep(3)
        assert len(calls()) == 1, calls()
        send("stop", "media", 0, 0.0, "B.wav")
    finally:
        sock.close()


# AdjustFeedSpeed()'s seek line parsed: error, local, master, target.
RESYNC_SEEK_AT = re.compile(r"GStreamer feed sync: ([+-]?\d+) ms from the master "
                            r"\(([\d.]+) vs ([\d.]+)\), seeking to ([\d.]+)")
# Its LogDebug once a seek has landed: what the next seek will aim ahead.
RESYNC_AIM = re.compile(r"GStreamer feed sync: resync landed [+-][\d.]+ ms from the master; "
                        r"seeks now aim (\d+) ms ahead")


def test_a_bad_seek_landing_doesnt_leave_a_remote_seeking(fppd, audio):
    """Seeks that landed late on one song don't leave a remote seeking every
    two seconds through the next: after A.wav has taught the remote to aim
    its seeks as far ahead as it will, B.wav, joined 3 s late, takes at most
    three resync seeks in 40 s.

    Issue #3156, fixed by fpp e88792667 (with 1e944a35a for video). On a video remote an accurate seek decodes from the
    previous keyframe, so with keyframes seconds apart it can take 1-3 s to
    resume; AdjustFeedSpeed() reads that as a landing behind and aims the
    next seek further ahead. The aim (s_feedResyncLeadS) is static, so it
    carries into every later song, and a landing a second or more off is
    never learnt from, so once the aim is ~1.5 s each seek lands ~1.5 s
    ahead and seeks again, every 2-2.5 s until fppd restarts (8,110 seeks
    in four nights in the reporter's diagnostic report, three quarters of
    them over a second ahead with the aim at 1.6-2.0 s).

    Here the slow seeks are stood in for on audio, so it runs in Docker
    against the null sink: while each of A.wav's seeks settles, this master
    jumps ahead by that seek's aim plus 0.6 s, so each lands ~0.6 s behind
    and the aim grows by ~0.5 s, until it is over 1.2 s or stops growing
    (a cap) at 0.9 s or more. B.wav then plays on a steady master, the
    remote starting 3 s behind it."""
    from audio import write_tone_wav
    for name in ("A.wav", "B.wav"):
        write_tone_wav(os.path.join(fppd.media, "music", name), 90)
    # The aim is only logged at debug.
    fppd.settings(fppMode="remote", LogLevel_MediaOut="debug")
    fppd.start()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))

    def play(name, secs, offset=0.0, on_tick=None):
        """Master `name` for `secs`, positions `offset` ahead of the clock
        plus whatever on_tick(now) returns (None ends it early)."""
        send("open", "media", 0, 0.0, name)
        send("start", "media", 0, 0.0, name)
        t0 = time.monotonic()
        nxt = t0 + 0.5
        while time.monotonic() < t0 + secs:
            now = time.monotonic()
            if now >= nxt:
                extra = on_tick(now) if on_tick else 0.0
                if extra is None:
                    break
                send("sync", "media", 0, now - t0 + offset + extra, name)
                nxt += 0.5
                fppd.check_alive()
            time.sleep(0.01)
        send("stop", "media", 0, 0.0, name)
        time.sleep(2)

    jump = {"shift": 0.0, "seen": 0, "at": None, "by": 0.0}

    def slow_seeks(now):
        log = fppd.log()
        aims = [int(a) for a in RESYNC_AIM.findall(log)]
        if aims and (aims[-1] >= 1200 or (len(aims) >= 2 and aims[-1] == aims[-2] >= 900)):
            return None  # taught as far as it goes (a capped aim stops growing): on to B.wav
        seeks = RESYNC_SEEK_AT.findall(log)
        if len(seeks) > jump["seen"]:
            jump["seen"] = len(seeks)
            _, _, master, target = seeks[-1]
            # Inside the seek's 2 s settle, so its landing reads behind.
            jump["at"], jump["by"] = now + 0.5, float(target) - float(master) + 0.6
        if jump["at"] and now >= jump["at"]:
            jump["shift"] += jump["by"]
            jump["at"] = None
        return jump["shift"]

    try:
        time.sleep(2)
        play("A.wav", 60, offset=1.0, on_tick=slow_seeks)  # a first seek to build on
        aims = [int(a) for a in RESYNC_AIM.findall(fppd.log())]
        print(f"\nA.wav: seeks aimed {aims} ms ahead")
        assert aims and aims[-1] >= 900, \
            f"A.wav never taught the remote an aim near a second ({aims}): the test, not fppd, needs a look"
        before = len(RESYNC_SEEK.findall(fppd.log()))
        play("B.wav", 40, offset=3.0)
        seeks = RESYNC_SEEK_AT.findall(fppd.log())[before:]
        print(f"B.wav: {len(seeks)} resync seeks, errors ms {[int(s[0]) for s in seeks]}")
        assert len(seeks) <= 3, \
            f"B.wav took {len(seeks)} resync seeks in 40 s (each a dropout): the aim A.wav left kept them landing off"
    finally:
        sock.close()



def write_six_channel_wav(path, tone_s, seconds, rate=48000):
    """A 6-channel WAV, a 440 Hz tone on its front pair for the first
    tone_s seconds and silence after: more channels than the slot's
    persistent output stream carries, so it plays to a pipewiresink of
    its own."""
    import array
    import math
    import wave
    pcm = array.array("h", bytes(2 * 6 * int(seconds * rate)))
    tone = array.array("h", (int(3000 * math.sin(2 * math.pi * 440 * i / rate)) for i in range(int(tone_s * rate))))
    pcm[0:6 * len(tone):6] = tone
    pcm[1:6 * len(tone):6] = tone
    with wave.open(path, "wb") as w:
        w.setnchannels(6)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


def test_a_remote_with_its_own_sink_keeps_up_with_a_fast_master(fppd, audio):
    """A remote plays a 6-channel file -- a pipewiresink of its own, not the
    slot's persistent output stream -- for a master whose media syncs run 3%
    fast. It speeds up to follow: from 30 s to 40 s it stays within 250 ms
    of the master and loses no more ground (its offset at 40 s is within
    60 ms of its offset at 30 s), and the 41 s of tone at the head of the
    file is heard over no more than 40.4 s of the null sink (the master
    gets through it in 39.8 s; played at 1x it takes 41).

    Regression: 11de6c82c. AdjustSpeed() (7471f0a6c) changed only the
    pipeline's rate, which a pipewiresink drained by PipeWire at the
    graph's rate never plays: the media went on at 1x, 1.2 s behind at
    30 s and 1.5 s at 40 s, while the requested rate climbed past 1.2. Now
    the stream's adapter resamples at the rate, and the pipeline's clock
    runs at it so the sink keeps the stream fed. (A stereo or mono file
    plays through the persistent output stream, which AdjustFeedSpeed()
    steers instead -- see above. 3% is far beyond any card's drift, but the
    null sink's VM timer leaves nothing finer to measure in Docker; at 3%,
    AdjustSpeed()'s 2% rate steps settle 100-150 ms behind.)"""
    from audio import RATE
    from test_media_commands import slot_status
    write_six_channel_wav(os.path.join(fppd.media, "music", "Six.wav"), 41, 50)
    fppd.settings(fppMode="remote")
    fppd.start()
    rec = audio.record()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    fast = 1.03
    offsets = []
    rtts = []
    try:
        send("open", "media", 0, 0.0, "Six.wav")
        time.sleep(1)
        send("start", "media", 0, 0.0, "Six.wav")
        t0 = time.monotonic()
        nxt = t0 + 0.5
        while time.monotonic() < t0 + 44:
            now = time.monotonic()
            if now >= nxt:
                send("sync", "media", 0, (now - t0) * fast, "Six.wav")
                nxt += 0.5
                if 30 <= now - t0 <= 40:
                    asked = time.monotonic()
                    sl = slot_status(fppd, 1) or {}
                    got = time.monotonic()
                    if sl.get("status") == "playing":
                        local = sl["secondsElapsed"] + sl["subSecondsElapsed"] / 100
                        # Against the master's position halfway through the
                        # request, not after its reply: a reply the box was
                        # slow to send is not the remote falling behind.
                        offsets.append(round((local - ((asked + got) / 2 - t0) * fast) * 1000))
                        rtts.append(round((got - asked) * 1000))
            time.sleep(0.01)
        send("stop", "media", 0, 0.0, "Six.wav")
    finally:
        sock.close()
    samples = rec.stop()
    n = RATE // 100
    loud = [i for i in range(0, len(samples) - n + 1, n) if max(map(abs, samples[i:i + n])) > 0.02]
    heard_s = (loud[-1] - loud[0]) / RATE if loud else 0.0
    assert len(offsets) >= 15, f"the remote wasn't playing: {offsets}"
    # Unsteered, the remote loses 30 ms a second: 300 ms over these 10 s.
    # Steered, AdjustSpeed()'s 2% steps hunt 20-40 ms either side of where
    # they settle, so ground lost is judged on the first and last few
    # samples' medians: one sample a busy (coverage) box read late doesn't
    # count as the remote losing 90 ms in half a second and regaining it in
    # the next.
    drift = statistics.median(offsets[:5]) - statistics.median(offsets[-5:])
    assert max(abs(o) for o in offsets) <= 250 and abs(drift) <= 60, \
        f"remote minus master, ms, from 30 s: {offsets} (status round trips, ms: {rtts})"
    assert 38 <= heard_s <= 40.4, f"41 s of tone took {heard_s:.2f} s to play"


# How far the master's position moves away from the remote's, in seconds, and
# how long the remote has to be back with it.
MASTER_MOVES = {
    "far-ahead": (20, 10),  # past 10 s it jumps
    "far-back": (-12, 10),
    "ahead": (4, 40),  # less than that it plays faster or slower
    "back": (-3, 40),
}


@pytest.mark.parametrize("move", list(MASTER_MOVES))
def test_a_remote_finds_its_way_back_to_a_master_that_moved(fppd, audio, move):
    """A remote is playing along when its master's position moves: by 20 s
    on or 12 s back, and it goes straight there; by 4 s on or 3 s back, and
    it plays faster or slower until it is there. It is then within 300 ms of
    the master for 3 s together, and what is heard at the end is that part
    of the file. (Six channels: a pipewiresink of the file's own, which
    AdjustSpeed() steers.)"""
    from audio import RATE
    from test_audio_backends import chirp_time, write_chirp_wav
    from test_media_commands import slot_status
    by, within = MASTER_MOVES[move]
    before = 16 if by < -10 else 6
    write_chirp_wav(os.path.join(fppd.media, "music", "Rise.wav"), 90, 6, rate_hz_per_s=100.0)
    fppd.settings(fppMode="remote")
    fppd.start()
    rec = audio.record()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    offsets = []  # (since the move, remote minus master in s)
    try:
        send("open", "media", 0, 0.0, "Rise.wav")
        time.sleep(1)
        send("start", "media", 0, 0.0, "Rise.wav")
        t0 = time.monotonic()
        master = lambda now: now - t0 + (by if now - t0 >= before else 0)
        nxt = t0 + 0.5
        together = None  # since when it has been within 300 ms
        while True:
            now = time.monotonic()
            if now >= nxt:
                send("sync", "media", 0, master(now), "Rise.wav")
                nxt += 0.5
            asked = time.monotonic()
            sl = slot_status(fppd, 1) or {}
            got = time.monotonic()
            if now - t0 > before + 0.6 and sl.get("status") == "playing" and got - asked < 0.1:
                off = sl["secondsElapsed"] + sl["subSecondsElapsed"] / 100 - master((asked + got) / 2)
                offsets.append((round(now - t0 - before, 1), round(off, 2)))
                if abs(off) > 0.3:
                    together = None
                elif together is None:
                    together = now
            if together and now - together >= 3:
                break
            assert now - t0 < before + within + 3, \
                f"not back with the master within {within} s (s since, offset): {offsets[::8]}"
            time.sleep(0.05)
        end = master(time.monotonic())
        samples = rec.stop()
        send("stop", "media", 0, 0.0, "Rise.wav")
    finally:
        sock.close()
    at = chirp_time(samples, len(samples) - RATE // 5, rate_hz_per_s=100.0, window_s=0.1)
    assert at is not None and abs(at - end) < 1.2, f"heard {at} s into the file with the master at {end:.1f} s"
    if abs(by) < 10:
        # Played, not jumped: the first seconds after the move it is still on the way.
        assert any(abs(o) > abs(by) * 0.5 for t, o in offsets if t < 3), f"it jumped: {offsets[:20]}"


def test_a_remote_starts_its_songs_nearer_the_master_as_it_learns(fppd, audio):
    """A remote whose songs always start the same way off its master's: the
    master's syncs say it is 320 ms further back than its start packet did,
    most of which, but never all, this box's own late start makes up for.
    Songs start from their prepared pipelines, each moved by half of what
    the last was off, so later ones begin nearer the master: of ten songs
    the median first error of the last four is under 60% of the worst of
    the first two.

    Fixed by 7e4f920b4, for a video's clips: see
    test_a_remote_learns_how_far_its_clips_start_off_the_master, which needs
    a real card to hold them to 30 ms."""
    lead = -0.32
    song_s = 3.0
    names = [f"C{i}" for i in range(10)]
    for n in names:
        burst_tone(os.path.join(fppd.media, "music", f"{n}.wav"), int(song_s) + 2)
    fppd.settings(fppMode="remote", LogLevel_MediaOut="debug")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    try:
        fppd.start()
        for i, n in enumerate(names):
            send("open", "media", 0, 0.0, f"{n}.wav")
            send("start", "media", 0, 0.0, f"{n}.wav")
            t0 = time.monotonic()
            prepared = i + 1 >= len(names)
            nxt = 0.5
            while (t := time.monotonic() - t0) < song_s:
                if t >= nxt:
                    send("sync", "media", 0, t + lead, f"{n}.wav")
                    nxt += 0.25
                    if t >= 1.5 and not prepared:
                        send("prepare", "media", 0, 0.0, f"{names[i + 1]}.wav")
                        prepared = True
                time.sleep(0.005)
            fppd.check_alive()
            send("stop", "media", 0, song_s + lead, f"{n}.wav")
    finally:
        sock.close()
    first = {}
    song = None
    for m in re.finditer(r"started playing: \S*?(C\d)\.wav|feed sync: master .*\(this packet ([-+][\d.]+) ms\)", fppd.log()):
        if m.group(1):
            song = m.group(1)
        elif song:
            first.setdefault(song, float(m.group(2)))
    print(f"\neach song's first error against the master, ms: {first}")
    assert len(first) == len(names), f"a song was never synced: {first}"
    early = max(abs(first[n]) for n in names[:2])
    late = statistics.median(abs(first[n]) for n in names[-4:])
    assert late < 0.6 * early, f"from {early:.0f} ms off to {late:.0f}: {first}"
