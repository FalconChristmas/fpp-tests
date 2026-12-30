"""Playlist logging at debug level: every entry describes itself in the log as
it starts and ends, which happens only at that level -- the one a user turns
on when a show misbehaves."""

import os

import pytest

from fseq import solid_frames
from show import CHANNELS, install
from test_playlist_entries import branch, dynamic, http_server, playlist, run, step


def entry(kind, **kw):
    return {"type": kind, "enabled": 1, "playOnce": 0, **kw}


def test_every_entry_type_plays_with_debug_logging(fppd):
    """A playlist of branch, sequence, script, remap and dynamic entries runs
    as written with playlist logging at debug, and each entry's settings are
    in the log.

    Coverage, not a red check: no fix is behind it."""
    install(fppd, solid_frames(10, CHANNELS, 50))
    os.chmod(fppd.write("scripts/noop.sh", "#!/bin/sh\n"), 0o755)
    dyn = fppd.write("tmp/dyn.json", {"mainPlaylist": [step(5)]})
    fppd.write("playlists/P.json", playlist("P", main=[
        step(1),
        # neither side taken moves anywhere but to the next entry
        branch("Loop", true_type="Playlist", false_type="Offset", loopTest="iteration",
               iterationStart=50, iterationCount=1, trueBranchPlaylist="Other", falseNextItem=1),
        step(2),
        branch("Time", true_type="Offset", false_type="Offset", startTime="18:01:02", endTime="19:03:04",
               trueNextItem=1, falseNextItem=1),
        step(3),
        branch("MQTT", true_type="Index", false_type="None", mqttTopic="other/door", mqttMessage="open",
               trueNextSection="leadOut", trueNextItem=7),
        entry("sequence", sequenceName="Show.fseq"),
        entry("script", scriptName="noop.sh", scriptArgs="", blocking=True),
        entry("remap", action="add", source=11, destination=101, count=6, loops=1, reverse=0),
        dynamic("file", dataFile=dyn),
        step(4)]))
    fppd.settings(LogLevel_Playlist="debug")
    fppd.start()
    assert run(fppd, "P") == "12354"
    lines = [" ".join(l.split()) for l in fppd.log().splitlines()]
    for want in ("Branch Test : Loop", "Iteration Start : 50", "True Branch PList : Other", "False Item Offset : 1",
                 "Branch Test : Time", "Start Time : 18:01:02", "Start Hour : 18", "End Second : 4",
                 "Branch Test : MQTT", "MQTT Topic : other/door", "MQTT Message : open",
                 "True Next Section : leadOut", "Sequence Filename: Show.fseq", "Script Filename: noop.sh",
                 "Destination Channel:", "SubType : file"):
        assert any(want in l for l in lines), f"{want!r} is not in the log"


@pytest.mark.xfail(strict=True, raises=AssertionError, reason="PlaylistEntryURL::Dump() logs the method as the URL and the URL as the method")
def test_a_url_entrys_debug_log_names_its_url_and_method(fppd):
    """At debug level a URL entry logs its URL as the URL, its method as the
    method."""
    with http_server({"/hook": "ok"}) as (port, _):
        url = f"http://127.0.0.1:{port}/hook"
        fppd.write("playlists/P.json", playlist("P", main=[step(1), entry("url", method="GET", url=url), step(2)]))
        fppd.settings(LogLevel_Playlist="debug")
        fppd.start()
        ran = run(fppd, "P")
    lines = [" ".join(l.split()) for l in fppd.log().splitlines()]
    if ran != "12" or not any("Method : " in l for l in lines):
        return  # a strict xfail that passes fails: this never got as far as the bug
    assert any(l.endswith(f"URL : {url}") for l in lines)
    assert any(l.endswith("Method : GET") for l in lines)
