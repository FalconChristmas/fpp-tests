"""The display between videos: a looping video doesn't drop to the console.

Each track's pipeline used to own its kmssink, so every track change let go
of the display: the video plane went dark and the console underneath showed
until the next track's first frame -- about a third of a second on a Pi 5,
at every pass of a looping video. The display now runs on a pipeline of its
own (VideoDisplay) that each track feeds through an appsink, and it stays up
between tracks with the last frame on screen.

Runs anywhere, Docker included: the display is the fake card of fakedrm.c
and the kmssink fakekms.c, which logs when it starts, shows a frame and
stops (test_video.kms_events()).
"""

import os
import re
import subprocess
import time
from datetime import datetime

import pytest

import fakedrm
import shims
from audio import write_tone_wav
from show import status
from test_video import (assert_model_follows, fake_kms_env, kms_events, make_colour_cycle, make_video,
                        overlay_consumer, setup)

CONNECTOR = fakedrm.CONNECTOR
CONNECTOR_ID = 35


def media_entry(name, video_out=CONNECTOR):
    return {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": name, "videoOut": video_out}


def video_playlist(name, video, repeat=1):
    return {"name": name, "repeat": repeat, "loopCount": 0, "leadIn": [], "leadOut": [],
            "mainPlaylist": [media_entry(video)]}


def display_events(fppd):
    return [e for e in kms_events(fppd) if e[2] == CONNECTOR_ID]


def starts(fppd):
    return fppd.log().count("GStreamer started playing: Loop.mkv")


def play_loop(fppd, passes, audio_track=True):
    """A 2 s video looping in a playlist, played until its pass `passes`
    has been on screen for a second."""
    make_video(os.path.join(fppd.media, "videos", "Loop.mkv"), seconds=2, audio=audio_track)
    fppd.write("playlists/Loop.json", video_playlist("Loop", "Loop.mkv"))
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Loop", "true", "false")
    fppd.wait_for(lambda: starts(fppd) >= passes, timeout=30, interval=0.2,
                  what=f"pass {passes} of the looping video")
    time.sleep(1)


def gaps(events):
    frames = [t for e, _, _, t in events if e == "frame"]
    return [b - a for a, b in zip(frames, frames[1:])]


def check_display_stays_up(fppd):
    events = display_events(fppd)
    kinds = [e for e, *_ in events]
    assert "frame" in kinds, f"no frame reached the display: {events[:5]!r}"
    longest = max(gaps(events) or [0])
    assert kinds.count("start") == 1 and "stop" not in kinds, (
        f"the display was let go between passes: {kinds.count('start')} starts, "
        f"{kinds.count('stop')} stops; longest gap between frames {longest:.3f} s")


def test_a_looping_video_keeps_the_display_between_passes(fppd, audio):
    """Three passes of a looping video with sound: one display, started once,
    never stopped between passes.

    Fixed by efd1202fd (VideoDisplay). Before it the kmssink stopped at
    the end of every pass and a new one started with the next.

    Under TSan, also eb8a63916: the appsink probe's one read of its FeedRef
    is FeedRefDisplay(), the name tsan.supp gives it. Before it the read
    was inline in OnFeedQuery() and reported here as a race."""
    play_loop(fppd, passes=3)
    check_display_stays_up(fppd)


def test_a_looping_video_with_no_sound_keeps_the_display(fppd, audio):
    """The same with a video that has no sound, where the display's feed is
    the pipeline's only sink and so also what its position comes from."""
    play_loop(fppd, passes=3, audio_track=False)
    check_display_stays_up(fppd)


def test_the_display_closes_as_soon_as_the_playlist_stops(fppd, audio):
    """Stop Now on a looping video closes the display at once, giving the
    screen back, rather than leaving the last frame up.

    Fixed by 74e172214. Before it the display lingered 5 s after the last
    video, on the last frame.

    Under TSan, also afd641e0a: fppd stops while the display is still
    closing on its worker, and before it the lease was closed under fppd's
    close-on-exec scan of its descriptors (a race report at teardown, here
    and in test_a_remote_starts_the_masters_next_video_prepared)."""
    play_loop(fppd, passes=1)

    def stops():
        return sum(1 for e, *_ in display_events(fppd) if e == "stop")

    before = stops()
    fppd.command("Stop Now")
    stopped = time.monotonic()
    fppd.wait_for(lambda: stops() > before, timeout=10, interval=0.1, what="the display to close")
    took = time.monotonic() - stopped
    assert took < 2, f"the display closed {took:.1f} s after the playlist stopped"


def test_each_pass_of_a_looping_video_starts_prepared(fppd, audio):
    """From the second pass on, each pass of a looping video plays the
    pipeline prepared in the last moments of the pass before it, rather than
    building one when the pass ends.

    Fixed by 74e172214 (Playlist::PrepareNextIfDue(),
    GStreamerOutput::Prepare())."""
    play_loop(fppd, passes=3)
    used = fppd.log().count("Using Loop.mkv prepared for slot 1")
    assert used >= 2, f"{used} of the passes after the first started from a prepared pipeline"


def test_a_prepare_overtaken_by_an_insert_leaves_the_playing_track_alone(fppd, audio):
    """A video prepared to play next is thrown away when an insert plays
    instead (as Remote Falcon's requests do), and while it waited it took
    nothing from the track playing: that track keeps its length in the
    status, the inserted song plays to its end through the output stream,
    and the playlist then goes on to the video, built afresh.

    Guards 74e172214: a prepared output that never played gives back no use
    of the output stream (closing the stream under the inserted song) and
    writes nothing to the slot's status."""
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=4)
    make_video(os.path.join(fppd.media, "videos", "Next.mkv"), seconds=2)
    write_tone_wav(os.path.join(fppd.media, "music", "Request.wav"), 8)
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [],
                                       "leadOut": [], "mainPlaylist": [media_entry("First.mkv"),
                                                                       media_entry("Next.mkv")]})
    fppd.write("playlists/Request.json", {"name": "Request", "repeat": 0, "loopCount": 0, "leadIn": [],
                                          "leadOut": [],
                                          "mainPlaylist": [media_entry("Request.wav", "--Disabled--")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: "Preparing Next.mkv for slot 1" in fppd.log(), timeout=20, interval=0.1,
                  what="the next video to be prepared")
    fppd.command("Insert Playlist After Current", "Request", "0", "0")

    lengths = set()
    while status(fppd).get("current_song") == "First.mkv":
        st = status(fppd)
        lengths.add(int(st.get("seconds_total", 0) or 0))
        time.sleep(0.1)
    assert 2 not in lengths, f"the playing 4 s video's length in the status went to {sorted(lengths)} s"

    fppd.wait_for(lambda: status(fppd).get("current_song") == "Request.wav", timeout=10,
                  what="the inserted song")
    started = time.monotonic()
    fppd.wait_for(lambda: status(fppd).get("current_song") != "Request.wav", timeout=20, interval=0.1,
                  what="the inserted song to end")
    played = time.monotonic() - started
    assert played >= 7, f"the 8 s inserted song stopped after {played:.1f} s"
    assert "Discarding Next.mkv prepared for slot 1" in fppd.log(), "the overtaken prepare was not discarded"
    fppd.wait_for(lambda: "GStreamer started playing: Next.mkv" in fppd.log(), timeout=10,
                  what="the playlist to go on to the next video")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=15, what="the playlist to end")
    # fakekms stamps its events on this container's monotonic clock.
    idle_at = time.monotonic()
    fppd.wait_for(lambda: any(e == "stop" and t >= idle_at - 1 for e, _, _, t in display_events(fppd)),
                  timeout=5, interval=0.2, what="the display to close once the playlist is over")


def test_a_prepare_that_expires_leaves_the_playing_video_playing(fppd, audio):
    """A MultiSync remote told to prepare a video the master then never
    plays throws the prepare away after a few seconds, and the video it is
    playing goes on as before: its position keeps moving and keeps following
    the master's.

    Fixed by ede7e8cce. Throwing the prepare away stopped its output, and the
    stop marked the slot's status idle -- the playing video's status -- so
    the remote stopped processing the video it was playing (its position
    froze, and the master's sync went unheeded) for the rest of it."""
    from multisync import PORT, sync_packet
    import socket
    make_video(os.path.join(fppd.media, "videos", "A.mkv"), seconds=16)
    make_video(os.path.join(fppd.media, "videos", "B.mkv"), seconds=3)
    fppd.settings(fppMode="remote", VideoOutput=CONNECTOR, DisableFakeNetworkBridges="1",
                  LogLevel_MediaOut="debug", LogLevel_Sync="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    try:
        time.sleep(2)
        send("open", "media", 0, 0.0, "A.mkv")
        send("start", "media", 0, 0.0, "A.mkv")
        fppd.wait_for(lambda: re.search(r"GStreamer started playing: \S*A\.mkv", fppd.log()), timeout=15,
                      what="the remote to play A.mkv")
        started = time.monotonic()
        played = []
        while time.monotonic() - started < 13:
            t = time.monotonic() - started
            send("sync", "media", 0, t, "A.mkv")
            if 1.0 <= t < 1.5:
                send("prepare", "media", 0, 0.0, "B.mkv")
            if "Discarding B.mkv prepared for slot 1" in fppd.log() or \
                    re.search(r"Discarding \S*B\.mkv prepared for slot 1", fppd.log()):
                played.append((t, float(status(fppd).get("seconds_played", 0) or 0)))
            time.sleep(0.5)
        assert played, "the remote never threw away the prepare it was not asked to play"
        assert len(played) >= 4, f"the prepare was thrown away too late to look at what followed: {played}"
        first, last = played[0], played[-1]
        moved = last[1] - first[1]
        assert moved >= (last[0] - first[0]) - 1.5, \
            f"the playing video's position stopped moving once the prepare was thrown away: {played}"
        send("stop", "media", 0, 13.0, "A.mkv")
    finally:
        sock.close()


def test_a_video_inserted_to_play_next_starts_prepared(fppd, audio):
    """Insert Playlist After Current with a video playlist -- Remote Falcon's
    requests -- inside the playing entry's last moments, after its own next
    entry was prepared: the inserted video is prepared in its place, and
    starts from that.

    Fixed by 2afa20796 (Playlist::PrepareInsertedPlaylist())."""
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=4)
    make_video(os.path.join(fppd.media, "videos", "Next.mkv"), seconds=2)
    make_video(os.path.join(fppd.media, "videos", "Requested.mkv"), seconds=2)
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [],
                                       "leadOut": [], "mainPlaylist": [media_entry("First.mkv"),
                                                                       media_entry("Next.mkv")]})
    fppd.write("playlists/Request.json", {"name": "Request", "repeat": 0, "loopCount": 0, "leadIn": [],
                                          "leadOut": [], "mainPlaylist": [media_entry("Requested.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: "Preparing Next.mkv for slot 1" in fppd.log(), timeout=20, interval=0.1,
                  what="the next video to be prepared")
    fppd.command("Insert Playlist After Current", "Request", "0", "0")
    fppd.wait_for(lambda: "GStreamer started playing: Requested.mkv" in fppd.log(), timeout=15,
                  what="the inserted video to play")
    assert "Using Requested.mkv prepared for slot 1" in fppd.log(), \
        "the inserted video was built when it started, not prepared"


def test_an_inserted_playlist_with_a_text_random_field_is_prepared(fppd, audio):
    """An inserted playlist whose file holds "random": "0" -- a string, which
    the playlist loader has always accepted -- is prepared and plays. Reading
    it with asInt() threw from Playlist::PrepareInsertedPlaylist(), nothing
    caught it, and fppd aborted the moment the playlist was inserted.

    Fixed by 1b7d8ffba (one reader for "random"; the prepare's reads can't
    throw out of it)."""
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=4)
    make_video(os.path.join(fppd.media, "videos", "Requested.mkv"), seconds=2)
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [],
                                       "leadOut": [], "mainPlaylist": [media_entry("First.mkv")]})
    fppd.write("playlists/Request.json", {"name": "Request", "repeat": 0, "loopCount": 0, "random": "0",
                                          "leadIn": [], "leadOut": [],
                                          "mainPlaylist": [media_entry("Requested.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: "GStreamer started playing: First.mkv" in fppd.log(), timeout=20, interval=0.1,
                  what="the first video to play")
    fppd.command("Insert Playlist After Current", "Request", "0", "0")
    fppd.wait_for(lambda: "GStreamer started playing: Requested.mkv" in fppd.log(), timeout=15,
                  what="the inserted video to play")
    assert "Using Requested.mkv prepared for slot 1" in fppd.log(), \
        "the inserted video was built when it started, not prepared"



def test_the_playlist_an_insert_returns_to_starts_its_next_video_prepared(fppd, audio):
    """When an inserted playlist (Insert Playlist After Current: Remote
    Falcon's requests) ends, the playlist it interrupted goes on with its
    next video, and that video was prepared in the last moments of the
    insert: it starts from the prepared pipeline, and the display stays up
    from the first video to the last.

    Fixed by 3cb433fbf (Playlist::PrepareParentsNext()): the insert's last entry
    saw only the end of its own playlist, prepared nothing, and the display
    closed and reopened before the next video."""
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=2)
    make_video(os.path.join(fppd.media, "videos", "Next.mkv"), seconds=2)
    make_video(os.path.join(fppd.media, "videos", "Requested.mkv"), seconds=3)
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [],
                                       "leadOut": [], "mainPlaylist": [media_entry("First.mkv"),
                                                                       media_entry("Next.mkv")]})
    fppd.write("playlists/Request.json", {"name": "Request", "repeat": 0, "loopCount": 0, "leadIn": [],
                                          "leadOut": [], "mainPlaylist": [media_entry("Requested.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: "GStreamer started playing: First.mkv" in fppd.log(), timeout=15,
                  what="the first video")
    fppd.command("Insert Playlist After Current", "Request", "0", "0")
    fppd.wait_for(lambda: "GStreamer started playing: Requested.mkv" in fppd.log(), timeout=15,
                  what="the inserted video")
    fppd.wait_for(lambda: "GStreamer started playing: Next.mkv" in fppd.log(), timeout=15,
                  what="the playlist to go on to its next video after the insert")
    time.sleep(0.5)
    assert "Using Next.mkv prepared for slot 1" in fppd.log(), \
        "the video after the insert was built when it started, not prepared"
    check_display_stays_up(fppd)


LOG_TIME = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) ")


def log_times(fppd, text):
    """When fppd logged each line containing `text`, in seconds."""
    times = []
    for line in fppd.log().splitlines():
        if text in line:
            m = LOG_TIME.match(line)
            if m:
                times.append(datetime.strptime(m[1], "%Y-%m-%d %H:%M:%S.%f").timestamp())
    return times


def test_a_virtual_matrix_on_the_port_shows_between_videos(fppd, audio):
    """A video, then a song (the lights on a Virtual Matrix on the same HDMI
    port), then a video: the matrix is back as the song starts, and keeps the
    screen until the second video starts -- not until the display had
    lingered, nor from the moment the second video was prepared.

    Fixed by 74e172214. Before it the display stayed up 5 s after the first
    video, so the song's first seconds showed that video's last frame, and
    preparing the second video brought the display up again 1.5 s early, with
    nothing on it."""
    w, h = 64, 32
    fppd.write("config/co-other.json", {"channelOutputs": [{
        "enabled": 1, "type": "VirtualMatrix", "description": "Matrix", "device": CONNECTOR,
        "width": w, "height": h, "layout": f"{w}x{h}", "scaling": "Hardware", "colorOrder": "RGB",
        "invert": 0, "xoff": 0, "yoff": 0, "startChannel": 1, "channelCount": w * h * 3}]})
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=3)
    make_video(os.path.join(fppd.media, "videos", "Second.mkv"), seconds=2)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 6)
    fppd.write("playlists/Show.json", {"name": "Show", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                       "mainPlaylist": [media_entry("First.mkv"),
                                                        media_entry("Song.wav", "--Disabled--"),
                                                        media_entry("Second.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_ChannelOut="info", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.wait_for(lambda: "KMSFrameBuffer: " + CONNECTOR + " mode" in fppd.log(), timeout=15,
                  what="the Virtual Matrix to light the port")
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: "GStreamer started playing: Second.mkv" in fppd.log(), timeout=30,
                  what="the second video")
    time.sleep(1)

    song = log_times(fppd, "GStreamer started playing: Song.wav")[0]
    second = log_times(fppd, "GStreamer started playing: Second.mkv")[0]
    back = [t for t in log_times(fppd, "media finished, showing output again") if t < second]
    aside = [t for t in log_times(fppd, "media is playing here, standing aside") if t > song]
    assert back, "the Virtual Matrix never came back after the first video"
    assert back[-1] - song < 1.0, \
        f"the Virtual Matrix came back {back[-1] - song:.1f} s into the song"
    assert aside and aside[0] > second - 0.5, \
        f"the Virtual Matrix stood aside {second - aside[0]:.1f} s before the second video started"


def test_a_remote_starts_the_masters_next_video_prepared(fppd, audio):
    """A MultiSync remote told by the master which video comes next
    (SYNC_PKT_PREPARE, sent as the master prepares it) has it ready: when the
    master moves on -- stop, open, start -- the remote starts the next video
    from the prepared pipeline, and its display stays up across the change.

    Fixed by 31dc99c09. Before it a remote opened each video cold
    when the master's open arrived, and its display closed in between."""
    from multisync import PORT, sync_packet
    import socket
    make_video(os.path.join(fppd.media, "videos", "A.mkv"), seconds=3)
    make_video(os.path.join(fppd.media, "videos", "B.mkv"), seconds=3)
    fppd.settings(fppMode="remote", VideoOutput=CONNECTOR, DisableFakeNetworkBridges="1",
                  LogLevel_MediaOut="debug", LogLevel_Sync="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    send = lambda *a: sock.sendto(sync_packet(*a), ("127.0.0.1", PORT))
    try:
        time.sleep(2)
        send("open", "media", 0, 0.0, "A.mkv")
        send("start", "media", 0, 0.0, "A.mkv")
        fppd.wait_for(lambda: re.search(r"GStreamer started playing: \S*A\.mkv", fppd.log()), timeout=15,
                      what="the remote to play A.mkv")
        for t in (0.5, 1.0, 1.5, 2.0, 2.5):
            send("sync", "media", 0, t, "A.mkv")
            if t == 1.5:
                send("prepare", "media", 0, 0.0, "B.mkv")
            time.sleep(0.5)
        fppd.wait_for(lambda: re.search(r"Preparing \S*B\.mkv for slot 1", fppd.log()), timeout=5,
                      what="the remote to prepare B.mkv")
        send("stop", "media", 0, 3.0, "A.mkv")
        send("open", "media", 0, 0.0, "B.mkv")
        send("start", "media", 0, 0.0, "B.mkv")
        fppd.wait_for(lambda: re.search(r"GStreamer started playing: \S*B\.mkv", fppd.log()), timeout=15,
                      what="the remote to play B.mkv")
        time.sleep(1)
        assert re.search(r"Using \S*B\.mkv prepared for slot 1", fppd.log()), \
            "the remote built B.mkv when the master's open came, not from what it prepared"
        kinds = [e for e, *_ in display_events(fppd)]
        assert kinds.count("start") == 1 and "stop" not in kinds, \
            f"the remote's display was let go between the videos: {kinds.count('start')} starts, {kinds.count('stop')} stops"
        send("stop", "media", 0, 1.0, "B.mkv")
    finally:
        sock.close()


def test_a_looping_video_with_surround_sound_keeps_the_display(fppd, audio):
    """A looping video whose sound has six channels: its passes can't be
    started from the prepared pipeline (the output stream carries two, and
    a Matroska file's count is only known as it decodes, after it was
    prepared), so each is built again as it starts -- and the display stays
    up across the rebuild.

    Fixed by 9adff5bff (the display is held across Start()'s rebuild). Before
    it the rebuild closed the prepared pipeline, its last user, and the
    display closed before the rebuild took it again: the console at every
    pass."""
    make_video(os.path.join(fppd.media, "videos", "Loop.mkv"), seconds=2, channels=6)
    fppd.write("playlists/Loop.json", video_playlist("Loop", "Loop.mkv"))
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Loop", "true", "false")
    fppd.wait_for(lambda: starts(fppd) >= 3, timeout=40, interval=0.2, what="pass 3 of the looping video")
    time.sleep(1)
    kinds = [e for e, *_ in display_events(fppd)]
    assert kinds.count("start") == 1 and "stop" not in kinds, \
        f"the display was let go between passes: {kinds.count('start')} starts, {kinds.count('stop')} stops"


def test_a_short_pause_between_videos_keeps_the_display(fppd, audio):
    """Two videos with a short pause entry between them: the second isn't
    prepared (the entry after the first is the pause), and starts as the
    pause ends -- and the display stays up through the pause.

    Fixed by f2879c540 (a display nothing uses stays up 400 ms). Before it
    the display closed the moment the first video let go of it, and the
    console showed until the second came up."""
    make_video(os.path.join(fppd.media, "videos", "First.mkv"), seconds=2)
    make_video(os.path.join(fppd.media, "videos", "Second.mkv"), seconds=2)
    fppd.write("playlists/Paused.json", {"name": "Paused", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                         "mainPlaylist": [media_entry("First.mkv"),
                                                          {"type": "pause", "enabled": 1, "playOnce": 0, "duration": 0.2},
                                                          media_entry("Second.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Paused", "false", "false")
    fppd.wait_for(lambda: "GStreamer started playing: Second.mkv" in fppd.log(), timeout=20,
                  what="the second video")
    time.sleep(1)
    kinds = [e for e, *_ in display_events(fppd)]
    assert kinds.count("start") == 1, \
        f"the display was let go during the pause: {kinds.count('start')} starts, {kinds.count('stop')} stops"



def test_fppd_stops_cleanly_with_the_next_video_prepared(fppd, audio):
    """fppd stopped (SIGTERM) while a looping video's next pass is prepared,
    holding the display: it exits 0, and under TSan with no race over the
    display's lease.

    Covers 145ea67e8 (not red-before: 8 runs on its parent under TSan all
    passed). Prepared outputs were deleted on threads of their own at
    shutdown, so a prepared video's display lease could be closed after
    VideoDisplay::ShutdownAll() had returned, under fppd's close-on-exec
    scan of its descriptors; here the prepare has finished building and
    its deletion wins that race."""
    make_video(os.path.join(fppd.media, "videos", "Loop.mkv"), seconds=4)
    fppd.write("playlists/Loop.json", video_playlist("Loop", "Loop.mkv"))
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Loop", "true", "false")
    fppd.wait_for(lambda: "GStreamer: prepared Loop.mkv" in fppd.log(), timeout=30, interval=0.1,
                  what="the next pass to be prepared")
    # The end-of-test checks stop fppd now, with the prepare holding the
    # display, and judge its exit and the sanitizer's report.


def unix_sockets(fppd):
    """The unix sockets fppd holds: GStreamer's GstPoll (every bus, and
    elements such as kmssink) is a socket pair of them."""
    pid = fppd.proc.pid
    with open(f"/proc/{pid}/net/unix") as f:
        unix = {l.split()[6] for l in f.readlines()[1:] if len(l.split()) > 6}
    held = set()
    for fd in os.listdir(f"/proc/{pid}/fd"):
        try:
            link = os.readlink(f"/proc/{pid}/fd/{fd}")
        except OSError:
            continue
        if link.startswith("socket:["):
            held.add(link[8:-1])
    return len(held & unix)


def test_a_display_closed_after_each_video_leaves_no_sockets_behind(fppd, audio):
    """A looping video started and stopped seven times, so a display is built
    and closed seven times: fppd holds no more unix sockets after the last
    than after the first.

    Regression: e40438771. VideoDisplay's bus sync handler dropped messages
    without unreffing them, and each message holds a ref on the element that
    posted it, so every closed display stayed alive -- pipeline, kmssink and
    bus, with the bus's socket pair (and a real kmssink's) open. Players
    looping videos with pauses between them ran out of descriptors after a
    few hundred, and kmssink's g_assert(check_fd) aborted fppd."""
    def stops():
        return sum(1 for e, *_ in display_events(fppd) if e == "stop")

    def one_display():
        before = stops()
        frames = sum(1 for e, *_ in display_events(fppd) if e == "frame")
        fppd.command("Start Playlist", "Loop", "true", "false")
        fppd.wait_for(lambda: sum(1 for e, *_ in display_events(fppd) if e == "frame") > frames + 5,
                      timeout=20, interval=0.1, what="the display to show the video")
        fppd.command("Stop Now")
        fppd.wait_for(lambda: stops() > before, timeout=10, interval=0.1, what="the display to close")
        time.sleep(0.5)

    make_video(os.path.join(fppd.media, "videos", "Loop.mkv"), seconds=2)
    fppd.write("playlists/Loop.json", video_playlist("Loop", "Loop.mkv"))
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    # The first display also starts what lives as long as fppd (the system
    # clock's poll, PipeWire's connection): count from after it.
    one_display()
    baseline = unix_sockets(fppd)
    for _ in range(6):
        one_display()
    grown = unix_sockets(fppd) - baseline
    starts_seen = sum(1 for e, *_ in display_events(fppd) if e == "start")
    assert starts_seen >= 7, f"only {starts_seen} displays were built, so this proves nothing"
    assert grown <= 2, f"fppd holds {grown} more unix sockets after six more displays than after the first"


def test_a_video_is_shown_when_the_lasting_display_cannot_open(fppd, audio):
    """The display that stays up between videos won't open (its kmssink
    refuses to start): the video is shown all the same, on a sink of its
    own, and the next entry plays after it."""
    make_video(os.path.join(fppd.media, "videos", "One.mkv"), seconds=3)
    make_video(os.path.join(fppd.media, "videos", "Two.mkv"), seconds=3)
    fppd.write("playlists/Two.json", {**video_playlist("Two", "One.mkv", repeat=0),
                                      "mainPlaylist": [media_entry("One.mkv"), media_entry("Two.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    env["FAKEKMS_REFUSE"] = "vdsink"
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Two", "false", "false")

    def passes():
        """Frames shown between each start of a sink and its stop."""
        out = []
        for e, *_ in display_events(fppd):
            if e == "start":
                out.append(0)
            elif e == "frame" and out:
                out[-1] += 1
        return out
    fppd.wait_for(lambda: status(fppd).get("current_song") == "Two.mkv", timeout=30, what="the second video")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=30, what="the playlist to end")
    assert any(e == "refusedstart" for e, *_ in display_events(fppd)), "precondition: the display was refused"
    assert len(passes()) == 2 and min(passes()) >= 15, f"frames shown of each 30-frame video: {passes()}"


def test_a_player_without_kmssink_says_so_and_goes_on(fppd, audio):
    """An install with no kmssink (gstreamer1.0-plugins-bad missing): a
    video for the HDMI output raises the banner that names the package,
    and the song after it in the playlist is heard."""
    from audio import RATE
    from test_audio_backends import tone_level
    make_video(os.path.join(fppd.media, "videos", "One.mkv"), seconds=3)
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 20, freq=1500)
    fppd.write("playlists/Two.json", {**video_playlist("Two", "One.mkv", repeat=0),
                                      "mainPlaylist": [media_entry("One.mkv"), media_entry("Song.wav", "")]})
    fppd.settings(DisableFakeNetworkBridges="1")
    preload, env = fakedrm.start_env(fppd)
    os.unlink(os.path.join(env["GST_PLUGIN_SYSTEM_PATH_1_0"], "libgstfakekms.so"))
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Two", "false", "false")
    fppd.wait_for(lambda: [w for w in status(fppd).get("warnings", []) if "install gstreamer1.0-plugins-bad" in w],
                  timeout=20, what="the banner that names the missing package")

    def heard():
        rec = audio.record()
        time.sleep(1)
        return tone_level(rec.stop()[-RATE // 2:], 1500) > 0.3
    fppd.wait_for(heard, timeout=30, what="the next song")


DISPLAYS = {"HDMI-A-1": 35, "HDMI-A-2": 45}


def group_member(connector):
    """A member of a two-display video group, as the Video Groups page's
    Apply writes it."""
    return {"groupId": 1, "groupName": "Two", "groupNodeName": "fpp_video_group_1_two", "type": "hdmi",
            "pipeWireNodeName": f"fpp_video_group_1_two_{connector}", "connector": connector,
            "cardPath": "/dev/dri/card0", "connectorId": DISPLAYS[connector],
            "width": 1920, "height": 1080, "scaling": "fit", "name": connector}


@pytest.mark.parametrize("when", ["mid_video", "at_the_start"])
@pytest.mark.parametrize("bad", DISPLAYS)
def test_one_of_two_displays_failing_leaves_the_other_its_picture(fppd, audio, bad, when):
    """A video on a group of two displays, one of which fails a second into
    it, or won't open at all: the other shows the whole video without a
    break, the banner names the one that failed, and the playlist ends when
    the video does.

    Regression ("at_the_start"): ef6a6d727. The display that wouldn't open failed the
    whole pipeline's start, so the other got no frame either and the playlist
    waited 15 s before it moved on. "mid_video" is coverage: no fix is behind it."""
    good = next(d for d in DISPLAYS if d != bad)
    sink = f"dkms_{DISPLAYS[bad]}"
    make_video(os.path.join(fppd.media, "videos", "Four.mkv"), seconds=4)
    fppd.write("playlists/Four.json", video_playlist("Four", "Four.mkv", repeat=0))
    fppd.write("config/pipewire-video-consumers.json", [group_member(d) for d in DISPLAYS])
    fppd.settings(DisableFakeNetworkBridges="1", PipeWireVideoSinkName="fpp_video_bus", VideoOutput="HDMI-A-1")
    preload, env = fakedrm.two_display_env(fppd)
    fault = {"FAKEKMS_REFUSE": sink} if when == "at_the_start" else {"FAKEKMS_FAIL_AFTER": 10, "FAKEKMS_FAIL_NAME": sink}
    env.update(fake_kms_env(fppd, FAKEKMS_SETPLANE=1, **fault))
    fppd.start(preload=preload, extra_env=env)

    def events(display):
        return [e for e in kms_events(fppd) if e[2] == DISPLAYS[display]]

    def banner():
        return [w for w in status(fppd).get("warnings", []) if w.startswith("Video output to ")]

    fppd.command("Start Playlist", "Four", "false", "false")
    fppd.wait_for(banner, timeout=15, what="the banner about the failed display (precondition: it fails)")
    assert [w.split(" failed")[0] for w in banner()] == [f"Video output to {bad}"], banner()
    started = time.monotonic()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=30, what="the playlist to end")
    took = time.monotonic() - started
    shown = [e for e in events(good) if e[0] == "frame"]
    assert len(shown) >= 38, f"{good} was shown {len(shown)} of the video's 40 frames (playlist over in {took:.1f} s)"
    assert max(gaps(events(good))) < 0.4, f"{good}'s picture stood still for {max(gaps(events(good))):.2f} s"
    before = 0 if when == "at_the_start" else 10
    assert len([e for e in events(bad) if e[0] == "frame"]) == before, \
        f"precondition: the bad display showed {before} frames"
    assert took < 6, f"the playlist ended {took:.1f} s after the display failed"
    if when == "at_the_start":
        assert f"{sink} did not start; removed its branch" in fppd.log(), "part of its branch was left in the pipeline"


@pytest.mark.parametrize("members", [["HDMI-A-1"], ["HDMI-A-1", "HDMI-A-2"]], ids=["one_display", "two_displays"])
def test_a_video_group_with_no_display_that_opens_still_plays_the_sound(fppd, audio, members):
    """A video with sound on a group of which no display will open: the
    sound plays, the banner names a display, and the playlist ends when the
    video does.

    Regression: ef6a6d727. A display that wouldn't open failed the whole pipeline's
    start, so there was no sound either and the playlist waited 15 s."""
    make_video(os.path.join(fppd.media, "videos", "Four.mkv"), seconds=4)
    fppd.write("playlists/Four.json", video_playlist("Four", "Four.mkv", repeat=0))
    fppd.write("config/pipewire-video-consumers.json", [group_member(d) for d in members])
    fppd.settings(DisableFakeNetworkBridges="1", PipeWireVideoSinkName="fpp_video_bus", VideoOutput="HDMI-A-1")
    preload, env = fakedrm.two_display_env(fppd)
    env.update(fake_kms_env(fppd, FAKEKMS_REFUSE=",".join(f"dkms_{DISPLAYS[d]}" for d in members)))
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Four", "false", "false")
    fppd.wait_for(lambda: any(e == "refusedstart" for e, *_ in kms_events(fppd)), what="the video to start")
    started = time.monotonic()
    time.sleep(1)
    rec = audio.record()
    time.sleep(1)
    heard = rec.stop()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=30, what="the playlist to end")
    took = time.monotonic() - started
    refused = [e[2] for e in kms_events(fppd) if e[0] == "refusedstart"]
    assert sorted(refused) == [DISPLAYS[d] for d in members], "precondition: every display was refused"
    assert max(abs(x) for x in heard) > 0.005, "the video's sound was not heard"
    assert 3 < took < 12, f"the playlist ended {took:.1f} s after the 4 s video started"
    assert [w for w in status(fppd).get("warnings", []) if w.startswith("Video output to HDMI-A-")]


def test_a_matrix_follows_the_video_when_the_display_beside_it_wont_open(fppd, audio):
    """A video group of a display that won't open and an overlay member: the
    model shows (nearly) every colour of the video in turn.

    Coverage: ef6a6d727, whose first version left the member's queue leaking frames, as it may
    only beside a display that holds the video to the clock (3163f2704)."""
    segments = 12
    make_colour_cycle(os.path.join(fppd.media, "videos", "Cycle.mkv"), segments=segments)
    setup(fppd, [group_member("HDMI-A-1"), overlay_consumer()])
    preload, env = fakedrm.two_display_env(fppd)
    env.update(fake_kms_env(fppd, FAKEKMS_REFUSE="dkms_35"))
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Play Media", "Cycle.mkv", "1", "0", "1", "HDMI-A-1")
    assert_model_follows(fppd, segments)
    assert any(e == "refusedstart" for e, *_ in kms_events(fppd)), "precondition: the display was refused"


def test_a_silent_video_with_no_display_that_opens_is_not_blamed_on_the_decoder(fppd, audio):
    """A video with no sound, decoded in hardware (fakehwdec.c), on a group
    whose one display won't open: with nothing to play to, fppd gives up on
    it after 15 s, and doesn't count that toward restarting itself for a
    stuck decoder (limit set to 1, so once would do it).

    Coverage: ef6a6d727, whose first version got such a pipeline as far as its decoder."""
    flags = subprocess.run(["pkg-config", "--cflags", "--libs", "gstreamer-1.0", "gstreamer-video-1.0",
                            "gstreamer-allocators-1.0"], capture_output=True, text=True)
    if flags.returncode:
        pytest.skip("GStreamer development files are not installed")
    make_video(os.path.join(fppd.media, "videos", "Four.mkv"), seconds=4, audio=False)
    fppd.write("playlists/Four.json", video_playlist("Four", "Four.mkv", repeat=0))
    fppd.write("config/pipewire-video-consumers.json", [group_member("HDMI-A-1")])
    fppd.settings(DisableFakeNetworkBridges="1", PipeWireVideoSinkName="fpp_video_bus", VideoOutput="HDMI-A-1",
                  GStreamerWedgeRestartLimit="1", GStreamerWedgeRebootLimit="0")
    preload, env = fakedrm.two_display_env(fppd)
    env.update(fake_kms_env(fppd, FAKEKMS_REFUSE="dkms_35"))
    so = shims.build("fakehwdec.c", libs=("-ldl", *flags.stdout.split()))
    os.symlink(so, os.path.join(env["GST_PLUGIN_SYSTEM_PATH_1_0"], "libgstfakehwdec.so"))
    frames = os.path.join(fppd.media, "tmp", "fakehwdec.log")
    env["FAKEHWDEC_LOG"] = frames
    env["FAKEHWDEC_HARDWARE"] = "1"
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Four", "false", "false")
    said = "no display or sound output could be opened for Four.mkv"
    fppd.wait_for(lambda: said in fppd.log() or "pipeline failed to preroll" in fppd.log(), timeout=30,
                  what="fppd to give up on it")
    assert os.path.exists(frames), "precondition: the hardware decoder was not used"
    assert said in fppd.log() and "pipeline failed to preroll" not in fppd.log()
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=10, what="the playlist to end")
    warnings = status(fppd).get("warnings", [])
    assert [w for w in warnings if w.startswith("Video output to HDMI-A-1")], warnings
    assert not [w for w in warnings if "audio backend" in w], f"blamed on the sound: {warnings}"
