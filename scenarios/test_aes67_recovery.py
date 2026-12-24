"""An AES67 stream that fails while running is brought back by the
watchdog: its pipeline posts a GStreamer ERROR, and fppd rebuilds it.

The `audio` fixture's private PipeWire is the graph. A receive instance's
pipeline ends in a PipeWire source node (aes67_<name>_recv); the scenario sends it
L24 RTP from 127.0.0.1 and listens to that node with pw-record. Destroying
the node from outside, as a PipeWire restart or a session manager would,
makes pipewiresink post an ERROR and stop.
"""

import json
import math
import socket
import struct
import subprocess
import threading
import time

import pytest

from fppd import sanitizer

CONFIG = "config/pipewire-aes67-instances.json"
NODE = "aes67_rx_recv"
PORT = 5004

pytestmark = pytest.mark.skipif(sanitizer() == "tsan", reason="a live stream under TSan can't keep time")


class RtpTone:
    """A stereo L24 48 kHz RTP stream of a 1 kHz tone to 127.0.0.1:PORT, a
    packet every millisecond, until stop()."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.done = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        seq, ts = 0, 0
        frames = []
        for i in range(48):
            v = int(0.5 * 8388607 * math.sin(2 * math.pi * 1000 * i / 48000)) & 0xFFFFFF
            frames.append(v.to_bytes(3, "big") * 2)
        payload = b"".join(frames)
        nxt = time.monotonic()
        while not self.done.is_set():
            hdr = struct.pack("!BBHII", 0x80, 96, seq & 0xFFFF, ts & 0xFFFFFFFF, 0x12345678)
            self.sock.sendto(hdr + payload, ("127.0.0.1", PORT))
            seq += 1
            ts += 48
            nxt += 0.001
            d = nxt - time.monotonic()
            if d > 0:
                time.sleep(d)

    def stop(self):
        self.done.set()
        self.thread.join(5)
        self.sock.close()


def node_ids(audio, name):
    dump = json.loads(subprocess.run(["pw-dump"], env=audio.env, capture_output=True, text=True).stdout)
    return [o["id"] for o in dump if o.get("type") == "PipeWire:Interface:Node"
            and o["info"]["props"].get("node.name") == name]


def loudness(audio, node, seconds=1.5):
    """Peak level heard from `node` over `seconds` (pw-record of it)."""
    import tempfile
    import wave
    path = tempfile.mktemp(suffix=".wav")
    p = subprocess.Popen(["pw-record", "--target", node, "--rate", "48000", "--channels", "1",
                          "--format", "s16", path], env=audio.env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(seconds)
    p.terminate()
    p.wait(5)
    try:
        with wave.open(path) as w:
            data = w.readframes(w.getnframes())
    except (FileNotFoundError, EOFError, wave.Error):
        return 0.0
    samples = struct.unpack(f"<{len(data) // 2}h", data)
    return max((abs(s) for s in samples), default=0) / 32768


def test_a_receiver_whose_pipeline_errors_is_rebuilt(fppd, audio):
    """A receive stream playing a tone, whose PipeWire node is destroyed
    from outside: its pipeline posts an ERROR and stops. The watchdog
    rebuilds it (the first error at once, on its next pass), and the tone
    is heard from the new node within a minute.

    Regression: d5e71160c. The watchdog only logged a pipeline's ERROR and
    noted it; a receiver has no stall check, so it stayed silent -- while
    the status still called it running -- until the config was applied by
    hand. Not covered: the backoff for an error that keeps coming back."""
    fppd.settings(MediaBackend="pipewire")
    fppd.write(CONFIG, {"ptpEnabled": False, "ptpInterface": "lo", "requireGroupSource": False,
                        "instances": [{"id": 1, "name": "rx", "mode": "receive", "enabled": True,
                                       "sapEnabled": False, "multicastIP": "127.0.0.1", "port": PORT,
                                       "channels": 2}]})
    tone = RtpTone()
    try:
        fppd.start()
        fppd.wait_for(lambda: node_ids(audio, NODE), timeout=30, what="the receiver's node")
        assert loudness(audio, NODE) > 0.2, "precondition: the tone wasn't heard from the receiver"
        first = node_ids(audio, NODE)
        subprocess.run(["pw-cli", "destroy", str(first[0])], env=audio.env, capture_output=True, timeout=10)
        fppd.wait_for(lambda: "AES67 recv pipeline error [1]" in fppd.log() or "bus error" in fppd.log(),
                      timeout=40, what="the receiver's pipeline to post an error (precondition)")
        fppd.wait_for(lambda: [i for i in node_ids(audio, NODE) if i not in first], timeout=70, interval=1,
                      what="a rebuilt receiver")
        fppd.wait_for(lambda: loudness(audio, NODE) > 0.2, timeout=20, interval=0.5,
                      what="the tone from the rebuilt receiver")
    finally:
        tone.stop()


def test_cleanup_cancels_a_pending_rebuild(fppd, audio):
    """A SAP-announcing sender whose every RTP send fails (rtpdrop.c), so the
    watchdog finds it stalled and schedules a rebuild. "AES67 Cleanup" sent
    the moment the rebuild is scheduled stops everything, and it stays
    stopped: the rebuild doesn't run.

    Regression: 01247b497. Cleanup() never cancelled a pending rebuild, and
    the rebuild thread, past its half-second wait, ran ApplyConfig() and
    started the pipelines Cleanup had just stopped. Not covered: the races
    with Shutdown(), and Opus RTP's half of the commit.

    Also b2969924a (the pipeline watchdog): the sender's stall is found by
    the watchdog's byte-count check (udpsink's bytes-served unchanged over
    two passes) and scheduled for a rebuild; with that check off the
    scenario waits out its 120 s for "rebuild needed". Not covered: the
    watchdog's set-to-PLAYING recovery of a pipeline that left that state."""
    import shims
    from test_aes67_wire import start_sender
    start_sender(fppd, audio, preload=[shims.build("rtpdrop.c")], env={"RTPDROP_EVERY": "1"},
                 instances=[{"id": 1, "name": "tx", "mode": "send", "enabled": True, "sapEnabled": True,
                             "multicastIP": "127.0.0.1", "port": PORT, "channels": 2}])
    fppd.wait_for(lambda: "AES67 watchdog: rebuild needed" in fppd.log(), timeout=120, interval=0.01,
                  what="the watchdog to schedule a rebuild of the stalled sender")
    fppd.command("AES67 Cleanup", timeout=60)
    time.sleep(8)
    log = fppd.log()
    after = log[log.rindex("AES67Manager: Cleanup"):]
    # Any ApplyConfig() after the Cleanup loads the config again (with no
    # feed, the sender it builds then fails to start).
    assert "Loaded config" not in after, "the rebuild ran after Cleanup:\n" + "\n".join(
        l for l in after.splitlines() if "AES67" in l and "bus warning" not in l)


class KeepLinked:
    """Feeds a sender's node from the test sink each time it appears, as an
    Audio Output Group does, through any rebuild of the sender."""

    def __init__(self, audio, node):
        from test_aes67_wire import link

        self.done = threading.Event()

        def spin():
            while not self.done.is_set():
                link(audio, node)
                self.done.wait(0.1)
        self.thread = threading.Thread(target=spin, daemon=True)
        self.thread.start()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.done.set()
        self.thread.join(10)


def sending(cap, but=(), rate=900):
    """The SSRC of the stream arriving now, `rate` packets or more of it in
    the last second, or None; not one of `but`. A sender that is rebuilt has
    a new one."""
    now = time.time_ns()
    recent = [p.ssrc for p in cap.since(now - 1_000_000_000) if p.ssrc not in but]
    return recent[-1] if len(recent) >= rate else None


@pytest.mark.parametrize("step", ["37", "-3600"], ids=["ahead", "back"])
def test_a_step_of_the_ptp_clock_re_times_the_stream(fppd, audio, step):
    """The PTP hardware clock a sender is timed from steps while it runs (a
    new grandmaster on another time base): 37 s ahead, or an hour back. The
    watchdog builds the sender again on the new time: its packets carry the
    stepped clock's time, a few ms ahead of it as before, and are whole.
    (fakephc.c is the clock; aud_fastwatch.c brings the 30 s pass to 3 s.)

    Left alone the RTP time stays on the old clock, and every receiver
    drops the stream as far too early or late, silently."""
    import os
    import shims
    from ptp_standin import ptp_standins
    from rtp_capture import RtpCapture, discontinuities
    from test_aes67_wire import start_sender, window

    ctl = os.path.join(fppd.media, "tmp", "phc")
    ptp = ptp_standins(fppd)
    try:
        ptp.keep_name()
        ptp.answer(port_state="LISTENING", gm_present="false")
        with RtpCapture(PORT) as cap:
            start_sender(fppd, audio, preload=[shims.build("fakephc.c"), shims.build("aud_fastwatch.c")],
                         env={"FAKEPHC_OFFSET_S": "0", "FAKEPHC_CTL": ctl, **ptp.env()})

            def lead():
                """The median lead over the last second, ms (packets by the
                system clock, which the PHC read as at first)."""
                pk = sorted(p.lead_ms() for p in cap.since(time.time_ns() - 1_000_000_000))
                return pk[len(pk) // 2] if len(pk) > 900 else None
            fppd.wait_for(lambda: (ms := lead()) is not None and 0 < ms < 50, timeout=30,
                          what="packets ahead of their time (precondition)")
            assert "using PHC /dev/ptp0" in fppd.log(), "precondition: the PHC is the media clock"
            with KeepLinked(audio, "aes67_tx_send"):
                with open(ctl, "w") as f:
                    f.write(step)
                want = int(step) * 1000
                fppd.wait_for(lambda: (ms := lead()) is not None and want < ms < want + 50, timeout=60,
                              what=f"packets ahead of the stepped clock by a few ms (from {want} ms)")
            pk = window(cap, 2)
    finally:
        ptp.cleanup()
    assert len({p.ssrc for p in pk}) == 1 and not discontinuities(pk, 48), "the stream is not whole after the step"


@pytest.mark.parametrize("how", ["unreadable", "noopen", "unplugged"])
def test_a_sender_whose_ptp_hardware_clock_fails_goes_on_by_the_system_clock(fppd, audio, how):
    """The PTP interface's hardware clock can't be read, can't be opened, or
    stops answering while the sender runs (a USB network adapter unplugged):
    the packets go on, whole, timed by the system clock."""
    import os
    import shims
    from ptp_standin import ptp_standins
    from rtp_capture import RtpCapture, discontinuities
    from test_aes67_wire import leads, start_sender, window

    ctl = os.path.join(fppd.media, "tmp", "phc")
    if how != "unplugged":
        with open(ctl, "w") as f:
            f.write("gone" if how == "unreadable" else "noopen")
    ptp = ptp_standins(fppd)
    try:
        ptp.keep_name()
        ptp.answer(port_state="LISTENING", gm_present="false")
        with RtpCapture(PORT) as cap:
            start_sender(fppd, audio, preload=[shims.build("fakephc.c")],
                         env={"FAKEPHC_OFFSET_S": "0", "FAKEPHC_CTL": ctl, **ptp.env()})
            fppd.wait_for(lambda: sending(cap), timeout=30, what="the stream")
            if how == "unplugged":
                assert "using PHC /dev/ptp0" in fppd.log(), "precondition: the PHC is the media clock"
                with open(ctl, "w") as f:
                    f.write("gone")
            pk = window(cap, 3)
    finally:
        ptp.cleanup()
    lead = leads(pk)
    assert len(pk) > 2500 and 0 < lead[len(lead) // 2] < 50, \
        f"{len(pk)} packets in 3 s, median lead {lead and lead[len(lead) // 2]} ms"
    assert not discontinuities(pk, 48)


def test_a_sender_that_stays_short_of_its_rate_is_rebuilt(fppd, audio):
    """A sender that keeps losing one packet in 16 on the way out
    (rtpdrop.c) is under the watchdog's 95% line at every pass: it is left
    alone for the first two, and on the third the status says why and it is
    built again: a new stream arrives. (aud_fastwatch.c: a pass every 6 s.)"""
    import shims
    from rtp_capture import RtpCapture
    from test_aes67_wire import start_sender

    with RtpCapture(PORT) as cap:
        start_sender(fppd, audio, preload=[shims.build("rtpdrop.c"), shims.build("aud_fastwatch.c")],
                     env={"FASTWATCH": "5"})
        first = fppd.wait_for(lambda: sending(cap, rate=800), timeout=30, what="the stream")
        with KeepLinked(audio, "aes67_tx_send"):
            error = fppd.wait_for(lambda: next((p["error"] for p in fppd.get("/aes67/status")["pipelines"]
                                                if p.get("error")), None), timeout=90, interval=0.05,
                                  what="the status to say the sender is short")
            assert "under-delivery" in error, error
            fppd.wait_for(lambda: sending(cap, but=(first,), rate=800), timeout=60, what="a new stream")
    assert fppd.log().count("under-delivering") >= 3


@pytest.mark.parametrize("kind", ["aes67", "opus"])
def test_a_stream_that_cannot_start_does_not_keep_interrupting_the_others(fppd, audio, kind):
    """A working sender beside a receiver whose port another program holds.
    Trying the receiver again means building every stream again, so after the
    first try the watchdog waits longer before the next: the sender is
    interrupted once, then runs on unbroken through many watchdog passes.
    With the port free the next try starts the receiver. (aud_fastwatch.c: a
    pass every 2 s, not 30; the wait before the second try is still 30 s.)"""
    import shims
    from test_audio_opus_rtp import CONFIG as OPUS, RtpListener, opus_instance

    blocker = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    blocker.bind(("0.0.0.0", 0))
    rx_port = blocker.getsockname()[1]
    rtp = RtpListener()
    fppd.settings(MediaBackend="pipewire")
    if kind == "opus":
        fppd.write(OPUS, {"requireGroupSource": False, "instances": [
            opus_instance(1, "tx", "send", rtp.port), opus_instance(2, "rx", "receive", rx_port)]})
    else:
        inst = {"enabled": True, "sapEnabled": False, "multicastIP": "127.0.0.1", "channels": 2}
        fppd.write(CONFIG, {"ptpEnabled": False, "ptpInterface": "lo", "requireGroupSource": False, "instances": [
            {"id": 1, "name": "tx", "mode": "send", "port": rtp.port, **inst},
            {"id": 2, "name": "rx", "mode": "receive", "port": rx_port, **inst}]})
    status = "/aes67/status" if kind == "aes67" else "/opusrtp/status"

    def running():
        return sorted(p["mode"] for p in fppd.get(status)["pipelines"] if p["running"])
    try:
        with KeepLinked(audio, "aes67_tx_send" if kind == "aes67" else "opusrtp_tx_send"):
            fppd.start(timeout=90, preload=[shims.build("aud_fastwatch.c")], extra_env={"FASTWATCH": "15"})
            first = fppd.wait_for(rtp.flowing, timeout=40, what="the sender's stream")
            second = fppd.wait_for(lambda: rtp.flowing(but=first), timeout=30, what="the first try's new stream")
            t = time.monotonic()
            time.sleep(15)  # seven passes, well inside the 30 s wait
            since = [(at, ssrc) for at, ssrc in list(rtp.packets) if at >= t]
            gap = max(b[0] - a[0] for a, b in zip(since, since[1:]))
            assert {s for _, s in since} == {second}, "the sender was built again within 15 s of the first try"
            assert gap < 2, f"the sender paused {gap:.1f} s"
            assert running() == ["send"]
            blocker.close()
            fppd.wait_for(lambda: running() == ["receive", "send"], timeout=90, interval=0.5,
                          what="the receiver to start with its port free")
            fppd.wait_for(lambda: rtp.flowing(but=second), timeout=20, what="the sender beside it")
    finally:
        blocker.close()
        rtp.close()
