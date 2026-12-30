"""Video input sources: the shape of the picture a source publishes, and
YouTube sources resolved through yt-dlp."""

import contextlib
import functools
import http.server
import os
import shutil
import signal
import subprocess
import threading
import time

import pytest

import shims
from test_command_socket import send
from test_video import (H, MODEL, SOURCE, W, free_udp_port, input_preview, input_warnings, make_video,
                        overlay_consumer, pixels, setup, sleepers, source, wait_for_bars, yt_dlp_calls,
                        ytdlp_stand_in)


def lit(px):
    return sum(px) > 150


def test_a_source_of_another_shape_is_letterboxed_not_squashed(fppd, audio):
    """A 4:3 video file on a source configured 16:9 (320x180): the source
    pads the picture with black bars at the sides instead of squeezing it,
    so the 4:3 model it feeds shows black columns at its left and right
    edges and the bars between them.

    Regression: c32712c71. The source's caps fixed only width and height,
    so videoscale met them by changing the pixel aspect ratio (320x180 at
    3/4): the frame still displayed 4:3, the outputs took it as such, and
    the model was filled edge to edge."""
    path = os.path.join(fppd.media, "videos", "Bars.mkv")
    make_video(path, seconds=30)
    setup(fppd, [overlay_consumer(SOURCE)],
          [source("urisrc", uri="file://" + path, width=320, height=180)])
    fppd.start()

    def shape():
        px = pixels(fppd)
        mid = px[H // 2]
        return (not lit(mid[1]) and not lit(mid[W - 2]) and lit(mid[W // 2])), [int(lit(p)) for p in mid]
    seen = []

    def boxed():
        try:
            ok, row = shape()
        except (KeyError, TypeError, IndexError):
            return False
        if row not in seen:
            seen.append(row)
        return ok
    try:
        fppd.wait_for(boxed, timeout=20, interval=0.2, what="the model to show the picture pillarboxed")
    except TimeoutError as e:
        raise AssertionError(f"{e}; the middle row (1 = lit) went {seen[-3:]}") from None


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve(directory):
    """An HTTP server for `directory` on a free local port: (server, port)."""
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0),
                                            functools.partial(_Quiet, directory=directory))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def test_a_youtube_source_plays_what_yt_dlp_resolves_it_to(fppd, audio):
    """A YouTube source whose yt-dlp warns on stderr before printing the
    stream URL and its frame rate: the source plays that URL (the model
    shows its bars), at the stream's 24 fps rather than the configured 30.

    Coverage of 8282b3456, which folds yt-dlp's stderr into what fppd reads:
    the warning has to be passed over to find the URL."""
    videos = os.path.join(fppd.media, "videos")
    make_video(os.path.join(videos, "Bars.mkv"), seconds=30)
    httpd, port = serve(videos)
    try:
        env = ytdlp_stand_in(fppd, "echo 'WARNING: [youtube] x: nsig extraction failed' >&2\n"
                                   f"echo http://127.0.0.1:{port}/Bars.mkv\necho 24.0")
        setup(fppd, [overlay_consumer(SOURCE)],
              [source("urisrc", uri="https://www.youtube.com/watch?v=x", framerate=30)])
        fppd.start(extra_env=env)
        wait_for_bars(fppd, timeout=25)
        assert "yt-dlp detected 24fps for 'Test', capped to configured 30fps -> using 24fps" in fppd.log()
    finally:
        httpd.shutdown()


def test_a_youtube_source_that_yt_dlp_refuses_logs_its_reason(fppd, audio):
    """A YouTube source whose yt-dlp fails with its own error message: the
    source doesn't start, and fppd's log carries yt-dlp's reason.

    Regression: 8282b3456. yt-dlp's stderr went to /dev/null, so every
    failure was logged as the same "returned no valid URL", and the
    reason -- a stale yt-dlp, a bot check -- was lost."""
    reason = "ERROR: [youtube] x: Sign in to confirm you are not a bot"
    env = ytdlp_stand_in(fppd, f"echo '{reason}' >&2\nexit 1")
    setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri="https://www.youtube.com/watch?v=x")])
    fppd.start(extra_env=env)
    fppd.wait_for(lambda: "yt-dlp could not resolve the URL for 'Test'" in fppd.log(), timeout=20,
                  what="the failed resolution to be logged")
    line = [l for l in fppd.log().splitlines() if "yt-dlp could not resolve the URL for 'Test'" in l][0]
    assert "Sign in to confirm you are not a bot" in line, line


def test_a_youtube_source_with_audio_asks_for_the_better_audio_first(fppd, audio):
    """A YouTube source with audio on: the yt-dlp call that resolves its
    audio asks for HLS audio 234 (high quality) before 233, and DASH AAC
    140 (128k) before 139 (HE-AAC 48k), and the source plays what that
    resolves to.

    Regression: 3b455f2a8. The order was 233/234/139/140, so yt-dlp picked
    the low-quality stream whenever both were offered."""
    videos = os.path.join(fppd.media, "videos")
    make_video(os.path.join(videos, "Bars.mkv"), seconds=30)
    httpd, port = serve(videos)
    try:
        env = ytdlp_stand_in(fppd, f"echo http://127.0.0.1:{port}/Bars.mkv\necho 10.0")
        setup(fppd, [overlay_consumer(SOURCE)],
              [source("urisrc", uri="https://www.youtube.com/watch?v=x", audioEnabled=True)])
        fppd.start(extra_env=env)
        wait_for_bars(fppd, timeout=25)
    finally:
        httpd.shutdown()
    formats = [c[c.index("-f") + 1] for c in yt_dlp_calls(fppd) if "-f" in c]
    audio_formats = [f for f in formats if "bestaudio" in f]
    assert audio_formats, f"no yt-dlp call asked for audio: {formats}"
    assert all(f.startswith("234/233/140/139/") for f in audio_formats), audio_formats


YOUTUBE = "https://www.youtube.com/watch?v=x"


@contextlib.contextmanager
def served_bars(fppd, seconds=30):
    """A video of the bars on a local HTTP server: its URL."""
    videos = os.path.join(fppd.media, "videos")
    make_video(os.path.join(videos, "Bars.mkv"), seconds=seconds)
    httpd, port = serve(videos)
    try:
        yield f"http://127.0.0.1:{port}/Bars.mkv"
    finally:
        httpd.shutdown()


def test_a_youtube_lookup_that_hangs_is_given_up_and_tried_again(fppd, audio):
    """yt-dlp never answers the first time (a stalled network): after its 45 s
    (vid_ytdlplate.c brings them forward) fppd kills it, what it started
    included, says so, and tries again; the next lookup's stream is shown."""
    count = os.path.join(fppd.media, "tmp", "yt-dlp.count")
    late = os.path.join(fppd.media, "tmp", "late")
    with served_bars(fppd) as url:
        env = ytdlp_stand_in(fppd, f'echo x >> "{count}"\n'
                                   f'if [ "$(wc -l < "{count}")" -le 1 ]; then sleep 100; fi\n'
                                   f'echo "{url}"\necho 10')
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE)])
        fppd.start(preload=[shims.build("vid_ytdlplate.c")], extra_env={**env, "YTDLPLATE": late})
        try:
            fppd.wait_for(sleepers, timeout=10, what="the lookup to hang")
            open(late, "w").close()
            fppd.wait_for(lambda: input_warnings(fppd), timeout=10, what="the input's warning")
            assert not sleepers(), "the hung yt-dlp's child was left running"
            assert "for 'Test': yt-dlp did not answer within 45s" in fppd.log()
            wait_for_bars(fppd, timeout=20)
        finally:
            for pid in sleepers():
                os.kill(pid, signal.SIGKILL)


def test_a_youtube_input_starts_once_yt_dlp_is_installed(fppd, audio):
    """A YouTube input on a player without yt-dlp: a warning names the input
    and the log says yt-dlp could not be run; once it is installed the
    input starts by itself."""
    if shutil.which("yt-dlp"):
        pytest.skip("yt-dlp is installed here")
    with served_bars(fppd) as url:
        env = ytdlp_stand_in(fppd, f'echo "{url}"\necho 10')
        there = os.path.join(fppd.media, "tmp", "bin", "yt-dlp")
        os.rename(there, there + ".not-yet")
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE)])
        fppd.start(extra_env=env)
        fppd.wait_for(lambda: any("'Test': yt-dlp could not resolve" in w for w in input_warnings(fppd)),
                      timeout=15, what="the input's warning")
        assert "for 'Test': could not run yt-dlp" in fppd.log()
        os.rename(there + ".not-yet", there)
        wait_for_bars(fppd, timeout=20)


def test_a_youtube_stream_without_a_known_rate_runs_at_the_configured_one(fppd, audio):
    """yt-dlp prints two warnings, a blank line, the stream's URL with
    trailing blanks and "NA" for its frame rate (what it says when it
    doesn't know): the input shows the stream at the configured 10 fps."""
    with served_bars(fppd) as url:
        env = ytdlp_stand_in(fppd, "echo 'WARNING: one' >&2\necho 'WARNING: two' >&2\n"
                                   f"echo\nsleep 1.5\nprintf '{url} \\r\\n'\necho NA")
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE)])
        fppd.start(extra_env=env)
        wait_for_bars(fppd, timeout=25)
    log = fppd.log()
    assert "yt-dlp fps not available for 'Test', using config 10fps" in log
    built = [line for line in log.splitlines() if "Starting source 'Test'" in line]
    assert built and all("framerate=10/1" in line for line in built), built


@pytest.mark.parametrize("why", ["no-sound-stream", "no-pipeline"])
def test_a_youtube_input_whose_sound_fails_shows_its_picture(fppd, audio, why):
    """A YouTube input with sound on, whose sound yt-dlp can't find, or for
    which the pipeline with sound can't be built (a shim): it shows the
    picture without."""
    with served_bars(fppd) as url:
        refuse = 'case "$*" in *bestaudio*) echo "ERROR: no sound here" >&2; exit 1;; esac\n'
        env = ytdlp_stand_in(fppd, (refuse if why == "no-sound-stream" else "") + f'echo "{url}"\necho 10')
        preload = []
        if why == "no-pipeline":
            preload.append(shims.build("failparse.c"))
            env.update(FAILPARSE_MATCH="pipewiresink name=apwsink", FAILPARSE_COUNT="99")
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE, audioEnabled=True)])
        fppd.start(preload=preload, extra_env=env)
        wait_for_bars(fppd, timeout=25)
    log = fppd.log()
    assert "'Test' failed to start with audio, retrying as video-only" in log
    if why == "no-sound-stream":
        assert "ERROR: no sound here" in log


def test_a_youtube_input_with_sound_comes_back_after_an_error_and_its_end(fppd, audio):
    """A YouTube input with sound whose server refuses the stream at first,
    and whose stream then ends after 3 s (a live one cut off): it is looked
    up and started again each time, and shows the picture."""
    with served_bars(fppd, seconds=3) as url:
        path = os.path.join(fppd.media, "videos", "Bars.mkv")
        os.rename(path, path + ".not-yet")
        env = ytdlp_stand_in(fppd, f'echo "{url}"\necho 10')
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE, audioEnabled=True)])
        fppd.start(extra_env=env)
        fppd.wait_for(lambda: "Restarting source 1" in fppd.log(), timeout=20, what="the stream to be refused")
        os.rename(path + ".not-yet", path)
        wait_for_bars(fppd, timeout=20)
        restarts = fppd.log().count("Restarting source 'Test'")
        fppd.wait_for(lambda: "Source 'Test' received EOS" in fppd.log(), timeout=15, what="the stream to end")
        # Not at the EOS: the ended pipeline is stopped just after it is
        # logged, and its last frame can still come after the clear.
        fppd.wait_for(lambda: fppd.log().count("Restarting source 'Test'") > restarts, timeout=20,
                      what="the ended stream to be started again")
        fppd.command("Overlay Model Clear", MODEL)
        wait_for_bars(fppd, timeout=20)
    asked = [c[c.index("-f") + 1] for c in yt_dlp_calls(fppd)]
    assert sum("bestaudio" in f for f in asked) >= 3 and sum("bestvideo" in f for f in asked) >= 3, asked


@pytest.mark.parametrize("kind", ["plain", "with sound"])
def test_an_input_that_fails_after_it_has_run_warns_until_it_is_back(fppd, audio, kind):
    """An input whose stream ends, and whose server then refuses it: a warning
    names the input until it shows a picture again. The error used to go to
    the log only, so the UI said nothing of a dead camera.

    Regression: 0c264367a."""
    warning = "Video input 'Test' failed to start"
    with served_bars(fppd, seconds=3) as url:
        path = os.path.join(fppd.media, "videos", "Bars.mkv")
        if kind == "plain":
            env, src = None, source("urisrc", uri=url)
        else:
            env = ytdlp_stand_in(fppd, f'echo "{url}"\necho 10')
            src = source("urisrc", uri=YOUTUBE, audioEnabled=True)
        setup(fppd, [overlay_consumer(SOURCE)], [src])
        fppd.start(extra_env=env)
        wait_for_bars(fppd, timeout=20)
        assert warning not in input_warnings(fppd)
        os.rename(path, path + ".gone")
        fppd.wait_for(lambda: warning in input_warnings(fppd), timeout=20, what="the input's warning")
        os.rename(path + ".gone", path)
        fppd.wait_for(lambda: warning not in input_warnings(fppd), timeout=30, what="the warning to go")
        fppd.command("Overlay Model Clear", MODEL)
        wait_for_bars(fppd, timeout=20)


@pytest.mark.parametrize("when", ["starting", "retrying"])
def test_fppd_stops_at_once_during_a_lookup(fppd, audio, when):
    """fppd is stopped while a YouTube lookup hangs, with another input's
    lookup still to come, or while a failed input is looked up again: it
    exits promptly and starts no other lookup."""
    second = source("urisrc", uri=YOUTUBE + "2")
    second.update(id=2, name="Second", pipeWireNodeName="fpp_video_src_2_second")
    first = os.path.join(fppd.media, "tmp", "failed-once")
    if when == "starting":
        env = ytdlp_stand_in(fppd, "exec sleep 100")
        sources = [source("urisrc", uri=YOUTUBE), second]
    else:
        env = ytdlp_stand_in(fppd, f'if [ ! -e "{first}" ]; then touch "{first}"; exit 1; fi\nexec sleep 100')
        sources = [source("urisrc", uri=YOUTUBE)]
    setup(fppd, [overlay_consumer(SOURCE)], sources)
    fppd.start(extra_env=env)
    try:
        fppd.wait_for(sleepers, timeout=15, what="the lookup to hang")
        calls = len(yt_dlp_calls(fppd))
        asked = time.monotonic()
        rc = fppd.stop(timeout=20)
        took = time.monotonic() - asked
        fppd.exit_expected = True
        assert rc == 0, f"fppd exited {rc}\n{fppd.tail()}"
        assert took < 8, f"fppd took {took:.1f} s to stop"
        assert len(yt_dlp_calls(fppd)) == calls, "another lookup was started"
        assert not sleepers(), "the lookup outlived fppd"
    finally:
        for pid in sleepers():
            os.kill(pid, signal.SIGKILL)


@pytest.mark.parametrize("config,said", [
    ('[{"id": 1, "name": "Te', "JSON parse error"),
    ('{"id": 1}', "Config is not an array"),
    ('[{"id": 2, "name": "Nameless", "type": "videotestsrc"}, {"id": 3, "pipeWireNodeName": "x"}]',
     "Skipping source with missing type or node name"),
], ids=["cut-short", "not-a-list", "incomplete"])
def test_a_damaged_input_config_stops_only_the_inputs(fppd, audio, config, said):
    """The inputs are reloaded from a file that is cut short, isn't a list,
    or whose entries lack what an input needs: fppd says what is wrong and
    runs on, and the inputs are back once the file is good again."""
    good = [source("videotestsrc", pattern="smpte")]
    setup(fppd, [overlay_consumer(SOURCE)], good)
    fppd.start()
    wait_for_bars(fppd)
    path = os.path.join(fppd.media, "config", "pipewire-video-input-sources-gen.json")
    with open(path, "w") as f:
        f.write(config)
    send("reloadVideoInputs")
    fppd.wait_for(lambda: said in fppd.log(), what=f"the log to say: {said}")
    assert input_preview(fppd) is None
    fppd.command("Overlay Model Clear", MODEL)
    fppd.write("config/pipewire-video-input-sources-gen.json", good)
    send("reloadVideoInputs")
    wait_for_bars(fppd)


@pytest.fixture
def multicast_route():
    """Somewhere for multicast to go: Docker's network has a default route,
    run-local.sh's loopback-only one none, where a dummy interface does."""
    def ip(*args):
        return subprocess.run(["ip", "-4", *args], capture_output=True, text=True)
    if ip("route", "get", "239.255.42.99").returncode == 0:
        yield
        return
    if ip("link", "add", "fppmc0", "type", "dummy").returncode:
        pytest.skip("no route for multicast, and no dummy interface to be had")
    try:
        ip("addr", "add", "198.51.100.9/24", "dev", "fppmc0")
        ip("link", "set", "fppmc0", "up", "multicast", "on")
        ip("route", "add", "224.0.0.0/4", "dev", "fppmc0")
        yield
    finally:
        ip("link", "del", "fppmc0")


def test_an_mpeg_ts_stream_over_multicast_reaches_an_overlay_model(fppd, audio, multicast_route):
    """An encoder sending H.264 in MPEG-TS over RTP to a multicast group, as
    HDMI-to-network ones do: the input joins the group and the model shows
    the picture."""
    if subprocess.run(["gst-inspect-1.0", "openh264enc"], capture_output=True).returncode:
        pytest.skip("no openh264enc to send with")
    group, port = "239.255.42.99", free_udp_port()
    setup(fppd, [overlay_consumer(SOURCE)],
          [source("rtpsrc", port=port, encoding="MP2T", multicastGroup=group)])
    fppd.start()
    sender = subprocess.Popen(
        ["gst-launch-1.0", "-q", "videotestsrc", "is-live=true", "pattern=smpte", "!",
         "video/x-raw,format=I420,width=320,height=240,framerate=10/1", "!", "openh264enc", "gop-size=5", "!",
         "h264parse", "config-interval=1", "!", "mpegtsmux", "alignment=7", "!", "rtpmp2tpay", "!",
         "udpsink", f"host={group}", f"port={port}",
         "auto-multicast=false"],  # or the sender joins the group for the input
        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    try:
        wait_for_bars(fppd, timeout=25)
    finally:
        sender.kill()
        sender.wait()


def test_a_file_input_with_sound_on_still_shows_its_picture(fppd, audio):
    """Sound switched on for a source that can't publish any (a file): the
    log says so and the picture is shown."""
    path = os.path.join(fppd.media, "videos", "Bars.mkv")
    make_video(path, seconds=30)
    setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri="file://" + path, audioEnabled=True)])
    fppd.start()
    wait_for_bars(fppd)
    assert "audioEnabled not supported for non-YouTube urisrc 'Test', ignoring audio" in fppd.log()


def test_a_preview_that_cannot_be_made_is_refused_and_the_next_one_works(fppd, audio):
    """GStreamer fails to build the preview's pipeline once (a shim): that
    request gets 503, the input runs on, and the next is a picture."""
    setup(fppd, [overlay_consumer(SOURCE)], [source("videotestsrc", pattern="smpte")])
    fppd.start(preload=[shims.build("failparse.c")], extra_env={"FAILPARSE_MATCH": "appsink name=snap"})
    wait_for_bars(fppd)
    assert input_preview(fppd) is None
    assert "snapshot pipeline failed for source 1" in fppd.log()
    assert (input_preview(fppd) or b"")[:2] == b"\xff\xd8"


def test_a_youtube_input_with_sound_waits_out_pipewire(fppd, audio):
    """PipeWire is down when a YouTube input with sound starts: a warning
    says the input failed to start, and once PipeWire is up the input is
    too, and the warning is gone."""
    from audio import AudioServer
    audio.close()
    with served_bars(fppd) as url:
        env = ytdlp_stand_in(fppd, f'echo "{url}"\necho 10')
        setup(fppd, [overlay_consumer(SOURCE)], [source("urisrc", uri=YOUTUBE, audioEnabled=True)])
        fppd.start(extra_env=env)
        failed = "Video input 'Test' failed to start"
        fppd.wait_for(lambda: failed in input_warnings(fppd), timeout=20, what="the input's warning")
        again = AudioServer()
        try:
            wait_for_bars(fppd, timeout=30)
            fppd.wait_for(lambda: not input_warnings(fppd), what="the warning to go")
        finally:
            again.close()
