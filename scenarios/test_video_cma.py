"""HDMI video consumers when the kernel's CMA pool reads low.

Runs anywhere, Docker included: the display is the stand-in kmssink of
fakekms.c (test_video.fake_kms_env()), and fakesys.c serves fppd a
/proc/meminfo whose CmaFree is what the scenario says.
"""

import os

import shims
from audio import write_tone_wav
from show import status
from test_video import (fake_kms_env, hdmi_consumer, kms_events, make_video, overlay_consumer,
                        play_to_end, setup, source)


def test_a_camera_starts_on_hdmi_though_cma_free_reads_low(fppd, audio):
    """A camera group on HDMI with /proc/meminfo saying CmaFree is 1024 kB,
    under the 20 MB kmssink wants: fppd warns and starts the camera anyway,
    and its frames reach the display.

    Regression: 72063740a (its CMA half). The consumer was skipped outright
    ("CMA memory too low ... Restart FPPD to recover CMA"), but CmaFree
    reads low whenever the kernel has lent CMA pages to ordinary movable
    allocations, which it migrates back on a real DMA allocation: cameras
    on a busy Pi stayed dark for nothing.
    """
    setup(fppd, [hdmi_consumer(1, connector_id=77, card="/dev/dri/card9", group=3)],
          [source("videotestsrc", pattern="smpte")])
    meminfo = fppd.write("tmp/meminfo", "MemTotal:        4045000 kB\nMemFree:         2000000 kB\n"
                         "CmaTotal:          262144 kB\nCmaFree:             1024 kB\n")
    env = fake_kms_env(fppd)
    env["FAKESYS"] = f"/proc/meminfo={meminfo}"
    fppd.settings(LogLevel_MediaOut="info")
    fppd.start(preload=[shims.build("fakesys.c")], extra_env=env)
    fppd.wait_for(lambda: [e for e in kms_events(fppd) if e[0] == "frame" and e[2] == 77],
                  timeout=20, what="the camera's frames on the display")
    # The control: fppd really read the faked pool as low.
    assert "CMA low (1024 kB)" in fppd.log(), fppd.tail()


def cma_lines(fppd):
    return [l for l in fppd.log().splitlines() if "post-close CmaFree" in l]


def lines_before(fppd, marker):
    """The CMA lines logged before the first line containing `marker`."""
    lines = fppd.log().splitlines()
    end = next(i for i, l in enumerate(lines) if marker in l)
    return [l for l in lines[:end] if "post-close CmaFree" in l]


def start_with_fake_cma(fppd, free_kb):
    meminfo = fppd.write("tmp/meminfo", "MemTotal:        4045000 kB\nMemFree:         2000000 kB\n"
                         f"CmaTotal:          262144 kB\nCmaFree:           {free_kb} kB\n")
    fppd.settings(LogLevel_MediaOut="debug")
    fppd.start(preload=[shims.build("fakesys.c")], extra_env={"FAKESYS": f"/proc/meminfo={meminfo}"})


def test_only_a_track_with_video_logs_free_cma_when_it_closes(fppd, audio):
    """A tone played to the end, then a video played to the end, with
    MediaOut logging at debug: nothing logs a free-CMA reading before the
    video's output is made, at any level, and the video's close does (the
    control: the line is still there for the leak it watches, which only a
    video output can have). The video reaches the overlay consumer through
    PipeWire video routing (setup()'s PipeWireVideoSinkName), with HDMI-A-1
    not connected in the container.

    Regression: 10417e7ce. Every media close logged CmaFree, the tone's
    too. Sound uses no CMA, and a Pi with RAM to spare lends its CMA pool to
    page cache, so on a show of mp3s CmaFree fell through the evening and
    wrote a run of "(lowest yet)" lines at info that read as a leak."""
    write_tone_wav(os.path.join(fppd.media, "music", "Tone.wav"), 1)
    make_video(os.path.join(fppd.media, "videos", "Bars.mkv"), seconds=2)
    setup(fppd, [overlay_consumer()])
    start_with_fake_cma(fppd, 150000)

    fppd.command("Play Media", "Tone.wav", "1", "0", "1")
    fppd.wait_for(lambda: "CTOR enter (Tone.wav" in fppd.log(), timeout=10, what="the tone's output")
    fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", timeout=15, interval=0.2,
                  what="the tone to end")
    play_to_end(fppd, "Bars.mkv")
    fppd.wait_for(lambda: cma_lines(fppd), timeout=10, what="the video's close to log free CMA")

    # Checked once the video has played: the tone's output was torn down
    # before the video's was made, so its lines (if any) are all logged by
    # now, ahead of the video's constructor.
    early = lines_before(fppd, "CTOR enter (Bars.mkv")
    assert not early, f"an audio track logged free CMA: {early[:3]}"
    assert "CmaFree=150000 kB" in cma_lines(fppd)[0], cma_lines(fppd)


def test_a_video_that_fails_to_start_still_logs_free_cma(fppd, audio):
    """A .mkv that is not a video, played to an overlay consumer: Start
    fails, and its Close still logs the free-CMA reading, as the comment
    in Close() promises ("including failed-Start cycles"). The reading is
    keyed on the output being a video output, not on how far the pipeline
    got, so a build-up that dies part-way is still counted.

    Pins 10417e7ce's choice of gate: on the output's video setting,
    which every video build-up has from its constructor, not on a step of
    Start() it may never reach. Passes before that commit too: there every
    close logged."""
    with open(os.path.join(fppd.media, "videos", "Broken.mkv"), "wb") as f:
        f.write(b"not a matroska file " * 512)
    setup(fppd, [overlay_consumer()])
    start_with_fake_cma(fppd, 120000)
    fppd.command("Play Media", "Broken.mkv", "1", "0", "1", "HDMI-A-1")
    fppd.wait_for(lambda: "CTOR enter (Broken.mkv" in fppd.log(), timeout=10, what="the video's output")
    fppd.wait_for(lambda: cma_lines(fppd), timeout=20, what="the failed video's close to log free CMA")
    assert "CmaFree=120000 kB" in cma_lines(fppd)[0], cma_lines(fppd)
