"""The playlist_details topic: what fppd publishes about the entry that is
playing, every MQTTFrequency seconds. Home automation shows and acts on it."""

import json
import os
import subprocess

import pytest

from audio import write_tone_wav
from fseq import solid_frames, write_fseq
from show import CHANNELS, playlist, status
from test_mqtt_control import HOST, PORT, broker

SECS = 12
ENTRIES = {
    "sequence": {"sequenceName": "Song.fseq"},
    "media": {"mediaName": "Song.wav"},
    "both": {"sequenceName": "Song.fseq", "mediaName": "Song.wav"},
    "script": {"scriptName": "wait.sh", "scriptArgs": "", "blocking": True},
}


def details():
    """The next playlist_details message, or None if none came."""
    out = subprocess.run(["mosquitto_sub", "-h", "127.0.0.1", "-p", PORT, "-C", "1", "-W", "5", "-R",
                          "-t", f"falcon/player/{HOST}/playlist_details"],
                         capture_output=True, text=True, timeout=15).stdout
    return json.loads(out) if out.strip() else None


def item():
    """The entry the next message says is playing, or None."""
    playing = (details() or {}).get("activePlaylists")
    return playing[0]["currentItems"][0] if playing else None


def install(fppd, kind):
    write_fseq(os.path.join(fppd.media, "sequences", "Song.fseq"), solid_frames(SECS * 20, CHANNELS, 50))
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), SECS)
    path = fppd.write("scripts/wait.sh", f"#!/bin/sh\nsleep {SECS}\n")
    os.chmod(path, 0o755)
    fppd.write("playlists/P.json", dict(
        playlist("P", [{"type": kind, "enabled": 1, "playOnce": 0, **ENTRIES[kind]}]), desc="A test show"))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST, MQTTFrequency="1",
                  DisableFakeNetworkBridges="1")


@pytest.mark.parametrize("kind", list(ENTRIES))
def test_playlist_details_describe_the_entry_playing(fppd, audio, kind):
    """playlist_details names the playlist, the type and files of the entry
    playing and its times, which move on; idle, it lists no playlist.

    Coverage, not a red check: no fix is behind it."""
    install(fppd, kind)
    with broker():
        fppd.start()
        idle = fppd.wait_for(details, timeout=30, what="a playlist_details message")
        assert idle == {"status": "idle", "activePlaylists": []}, idle

        fppd.command("Start Playlist", "P", "false", "false")
        first = fppd.wait_for(lambda: (i := item()) and i.get("secondsElapsed", 0) >= 1 and i,
                              timeout=20, what="the entry to be reported playing")
        whole = details()
        later = fppd.wait_for(lambda: (i := item()) and i["secondsElapsed"] >= first["secondsElapsed"] + 2 and i,
                              timeout=10, what="the elapsed time to move on")
        fppd.command("Stop Now")

    assert whole["status"] == "playing", whole
    assert whole["activePlaylists"][0]["name"] == "P", whole
    assert first["type"] == kind, first
    for key in ("sequenceName", "mediaName"):
        assert first.get(key) == ENTRIES[kind].get(key), first
    if kind == "script":
        assert first["scriptFilename"] == "wait.sh" and first["blocking"], first
        return
    for i in (first, later):
        assert abs(i["secondsTotal"] - SECS) <= 1, i
        assert abs(i["secondsElapsed"] + i["secondsRemaining"] - SECS) <= 1, i


def test_playlist_details_hold_still_while_a_sequence_is_paused(fppd):
    """A paused sequence keeps the time it was paused at.

    Coverage, not a red check: no fix is behind it."""
    install(fppd, "sequence")
    with broker():
        fppd.start()
        fppd.command("Start Playlist", "P", "false", "false")
        fppd.wait_for(lambda: (i := item()) and i["secondsElapsed"] >= 2, timeout=30, what="the sequence to play")
        fppd.command("Pause Playlist")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "paused", what="the pause")
        details()  # may have been on its way at the pause
        one, two, three = item(), item(), item()
        fppd.command("Stop Now")
    assert one["millisecondsElapsed"] >= 2000, one
    assert one == two == three
    assert abs(one["secondsElapsed"] + one["secondsRemaining"] - SECS) <= 1, one
