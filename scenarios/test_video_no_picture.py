"""A video entry whose file turns out to have no picture (sound only, in a
video container): the display it was given for it goes back, and the
playlist plays on through it."""

import os
import subprocess

import pytest

import fakedrm
from show import status
from test_video import make_video
from test_video_display import media_entry


def make_sound_only(path, seconds=3):
    r = subprocess.run(["gst-launch-1.0", "-q", "audiotestsrc", "volume=0.1", "samplesperbuffer=4410",
                        f"num-buffers={seconds * 10}", "!", "audio/x-raw,rate=44100,channels=2", "!",
                        "audioconvert", "!", "vorbisenc", "!", "matroskamux", "!", "filesink",
                        f"location={path}"], capture_output=True, text=True, timeout=60)
    if r.returncode:
        pytest.skip(f"cannot make a sound-only file: {r.stderr.strip()[-300:]}")


def test_a_prepared_video_with_no_picture_plays_and_gives_the_display_back(fppd, audio):
    """A playlist of a video and then a sound-only .mkv: the second is
    prepared (taking the display) while the first plays, finds it has no
    picture, and plays its sound when its turn comes; the playlist then
    ends. Under TSan, nothing races over the display it gave back.

    Covers d8a075098 (not red-before: it passes on the parent under TSan
    too). OnNoMorePads() let the display go on the streaming thread,
    resetting m_display while the main loop's claim of the prepared output
    read it; the race needs the claim while the prepare is still
    prerolling, which this file's quick preroll doesn't give."""
    make_video(os.path.join(fppd.media, "videos", "Pic.mkv"), seconds=3)
    make_sound_only(os.path.join(fppd.media, "videos", "NoPic.mkv"))
    fppd.write("playlists/P.json", {"name": "P", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                    "mainPlaylist": [media_entry("Pic.mkv"), media_entry("NoPic.mkv")]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "P", "false", "false")
    fppd.wait_for(lambda: "GStreamer started playing: NoPic.mkv" in fppd.log(), timeout=30, interval=0.2,
                  what="the sound-only file to play")
    assert "GStreamer: starting NoPic.mkv, prepared" in fppd.log(), \
        "the sound-only file wasn't started from its prepare, so this proves nothing"
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=20, interval=0.2,
                  what="the playlist to end")
