"""How much audio fppd's network streams keep queued at their PipeWire end.

A pipewiresink and a pipewiresrc each hold a small pool of buffers between
GStreamer and the graph, and the graph moves one quantum per cycle through
it. Too little queued on the receive side and the node underruns every
cycle; too few buffers on the send side and a source running behind the
graph drops cycles. Both are runs of silence in otherwise good audio, so
the receive scenario listens for them in what the stream played.
"""

import math
import os
import struct
import subprocess
import time
import wave

from audio import RATE

AES67_CONFIG = "config/pipewire-aes67-instances.json"
OPUS_CONFIG = "config/pipewire-opus-rtp-instances.json"


def advanced_backend(fppd):
    """MediaBackend "pipewire" in place of the audio fixture's simple one:
    AES67 and Opus RTP run only there."""
    path = os.path.join(fppd.media, "settings")
    with open(path) as f:
        lines = [l for l in f if not l.startswith("MediaBackend ")]
    lines.append('MediaBackend = "pipewire"\n')
    with open(path, "w") as f:
        f.writelines(lines)


def record_node(env, node, seconds):
    """seconds of what the Audio/Source node plays, as mono floats at RATE.
    Capturing it is also what makes the graph pull from it."""
    path = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"rec-{os.getpid()}-{node}.wav")
    proc = subprocess.Popen(["pw-record", "--target", node, "--rate", str(RATE),
                             "--channels", "1", "--format", "s16", path],
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(seconds)
    proc.terminate()
    proc.wait(5)
    with wave.open(path) as w:
        data = w.readframes(w.getnframes())
    os.unlink(path)
    n = len(data) // 2
    return [x / 32768 for x in struct.unpack(f"<{n}h", data)]


def silent_windows(samples, window_s=0.005, floor=0.05):
    """Start times (s) of the windows whose RMS is below floor."""
    n = int(RATE * window_s)
    out = []
    for i in range(0, len(samples) - n + 1, n):
        if math.sqrt(sum(x * x for x in samples[i:i + n]) / n) < floor:
            out.append(i / RATE)
    return out


def test_aes67_receive_at_1ms_packets_plays_without_dropouts(fppd, audio):
    """An AES67 receive instance fed a steady 1 kHz tone in 1 ms packets
    (AES67's default packet time, and the only one Dante transmits) plays
    it without a single gap once the stream is running.

    Regression: 46cc83f5b. The receive pipeline handed pipewiresink one RTP
    packet per buffer, and pipewiresink keeps only 8 of them queued for the
    graph, which takes a whole quantum (21 ms here) each cycle: 8 ms queued
    at most, so the node underran nearly every cycle and the audio chopped
    in and out dozens of times a second. 4 ms packets got by at this
    quantum, which is why it looked like a packet-time setting."""
    advanced_backend(fppd)
    fppd.write(AES67_CONFIG, {
        "ptpEnabled": False, "ptpInterface": "lo", "ptpLockWaitMs": 0,
        "instances": [{"id": 1, "name": "rx", "mode": "receive", "enabled": True,
                       "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004,
                       "channels": 2}]})
    fppd.start()
    fppd.wait_for(lambda: "AES67 recv pipeline [1] rx started" in fppd.log(), timeout=60,
                  what="the AES67 receive pipeline")
    sender = subprocess.Popen(
        ["gst-launch-1.0", "-q",
         "audiotestsrc", "is-live=true", "wave=sine", "freq=1000", "volume=0.5", "samplesperbuffer=48",
         "!", "audio/x-raw,rate=48000,channels=2", "!", "audioconvert",
         "!", "audio/x-raw,format=S24BE,rate=48000,channels=2",
         "!", "rtpL24pay", "pt=96", "min-ptime=1000000", "max-ptime=1000000",
         "!", "udpsink", "host=127.0.0.1", "port=5004", "sync=true"],
        env=audio.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        samples = record_node(audio.env, "aes67_rx_recv", 7)
    finally:
        sender.terminate()
        sender.wait(5)
    # The first 2 s are the capture linking and the jitter buffer filling.
    settled = samples[2 * RATE:]
    assert len(settled) > 3 * RATE, f"only {len(samples) / RATE:.1f} s recorded"
    gaps = silent_windows(settled)
    assert not gaps, (f"{len(gaps)} silent 5 ms windows in {len(settled) / RATE:.1f} s of a "
                      f"steady tone, first at {[round(2 + t, 3) for t in gaps[:8]]} s")


def test_opus_sender_keeps_a_deep_source_pool(fppd, audio):
    """The Opus RTP send pipeline asks pipewiresrc for 16 buffers.

    Regression: 8fba3675b. It asked for 2. A live pipewiresrc holds each
    buffer until its graph time plus an offset taken once from the age of
    the first buffer, so a start more than about one cycle late left the
    sender behind the graph for good, dropping every cycle that arrived
    while both buffers were taken: dropouts only a restart cleared. With
    the first dequeue held back 80 ms, 2 buffers lost 6.8 s of 15 and 16
    lost nothing. That start-up delay can't be produced on demand here, so
    this checks the pool the pipeline is built with, and that a pipeline
    built with it starts.

    The node is linked as it appears, as an audio group targeting it does:
    a pipewiresrc nothing links waits 30 s to start and then fails, holding
    fppd's startup that long (and, under TSan, as long again to take the
    failed pipeline down)."""
    from test_rtsp_outputs import link_as_it_appears
    advanced_backend(fppd)
    fppd.write(OPUS_CONFIG, {"requireGroupSource": False, "instances": [
        {"id": 1, "name": "tx", "mode": "send", "enabled": True, "destIP": "127.0.0.1",
         "port": 15004, "channels": 2}]})
    link_as_it_appears("opusrtp_tx_send")
    fppd.start(timeout=90)
    fppd.wait_for(lambda: "Opus RTP send pipeline [1] tx started" in fppd.log()
                  or "Opus RTP send pipeline [1] failed" in fppd.log(),
                  timeout=60, what="the Opus RTP send pipeline to start")
    lines = [l for l in fppd.log().splitlines() if "Opus RTP send pipeline [1]" in l]
    assert "pipewiresrc name=pwsrc min-buffers=16 " in lines[0], lines[0]
    assert any("tx started" in l for l in lines), "\n".join(lines)
