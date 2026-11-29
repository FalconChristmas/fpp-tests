"""How long a video with sound takes to stop: the synchronous teardown every
video takes, timed from fppd's own debug lines. The display is fakedrm's."""

import datetime
import os
import re
import time

import fakedrm
from test_video import make_video
from test_video_display import video_playlist

STAMP = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) .*(GStreamerOutput::Stop\(\)(?: - setting pipeline to NULL)?)$")


def stop_waits(log):
    """The ms from each Stop() to its "setting pipeline to NULL"."""
    started, waits = None, []
    for line in log.splitlines():
        m = STAMP.match(line.strip())
        if not m:
            continue
        t = datetime.datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S.%f")
        if m.group(2).endswith("NULL"):
            if started is not None:
                waits.append((t - started).total_seconds() * 1000)
                started = None
        else:
            started = t
    return waits


def test_a_video_that_fed_the_output_stream_stops_without_a_silence_flush(fppd, audio):
    """A video whose sound went through the slot's persistent output stream
    (here a looping video's second pass, which starts prepared, and so on
    the stream) is taken down without first playing 250 ms of silence
    through its own audio chain: that silence reaches nothing (the stream's
    feed is detached already), and on a display it is 250 ms of a frozen
    picture.

    Regression: 2b944792f. The synchronous teardown, which every video
    takes, slept the 250 ms whatever the track fed; the asynchronous one
    (sound only) already skipped it. Shown with that change undone by hand
    on master (251 ms); its parent predates prepared videos (74e172214), so
    no video fed the stream there."""
    make_video(os.path.join(fppd.media, "videos", "Loop.mkv"), seconds=3)
    fppd.write("playlists/Loop.json", video_playlist("Loop", "Loop.mkv"))
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_MediaOut="debug")
    preload, env = fakedrm.start_env(fppd)
    fppd.start(preload=preload, extra_env=env)
    fppd.command("Start Playlist", "Loop", "true", "false")
    fppd.wait_for(lambda: fppd.log().count("GStreamer started playing: Loop.mkv") >= 2, timeout=30,
                  interval=0.2, what="the second pass")
    time.sleep(1)
    second = fppd.log().rfind("GStreamer started playing: Loop.mkv")
    assert "GStreamer: starting Loop.mkv, prepared" in fppd.log(), "the second pass wasn't prepared"
    fppd.command("Stop Now", timeout=10)
    fppd.wait_for(lambda: stop_waits(fppd.log()[second:]), timeout=10, what="the teardown's debug lines")
    waits = stop_waits(fppd.log()[second:])
    assert max(waits) < 200, f"the second pass's Stop() took {max(waits):.0f} ms to reach the pipeline teardown"
