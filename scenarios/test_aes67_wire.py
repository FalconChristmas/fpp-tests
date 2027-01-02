"""An AES67 sender's RTP stream, captured off the wire.

The `audio` fixture's private PipeWire stands in for the audio graph. On a
player an Audio Output Group feeds the sender's node; here the scenario links
the null sink's monitor into it once the node appears, so the sender runs on
the graph's clock with a continuous source, as it does on a player between
tracks. The stream goes to 127.0.0.1, where rtp_capture.py records each
packet with its kernel arrival time.

PTP is on with no ptp4l installed, so the media clock is CLOCK_REALTIME: the
same clock the capture timestamps arrivals with, which is what lets a test
measure the transmit lead (how far ahead of its own RTP time each packet
arrives) directly.
"""

import glob
import re
import statistics
import subprocess
import threading
import time

import pytest

from fppd import sanitizer
from rtp_capture import RtpCapture, discontinuities

# Under TSan these neither keep time nor say anything about races: the
# sender's state reaches its streaming threads, and is freed after them,
# through GStreamer's and PipeWire's own locks, which the suppressions make
# TSan ignore, so a live stream reports every probe-state hand-off; and the
# slowdown alone puts packets after their own time.
pytestmark = pytest.mark.skipif(sanitizer() == "tsan", reason="timing scenarios; see above")

CONFIG = "config/pipewire-aes67-instances.json"
NODE = "aes67_tx_send"
TARGET_LEAD_MS = 3


def ports(audio, node):
    out = subprocess.run(["pw-link", "-i"], env=audio.env, capture_output=True, text=True).stdout
    return [l.strip() for l in out.splitlines() if l.strip().startswith(node + ":")]


def link(audio, node, connect=True):
    """Link (or unlink) the null sink's monitor into the sender's first two
    inputs."""
    targets = ports(audio, node)
    for src, dst in zip(["fpp_test_sink:monitor_FL", "fpp_test_sink:monitor_FR"], targets):
        subprocess.run(["pw-link"] + ([] if connect else ["-d"]) + [src, dst],
                       env=audio.env, capture_output=True, text=True)
    return targets


def start_sender(fppd, audio, channels=2, link_delay=0, preload=None, env=None, **top):
    """Start fppd with one send instance and feed it once its node appears
    (link_delay seconds after). The sender's pipeline only reaches PLAYING
    once something feeds it."""
    # requireGroupSource off: no Audio Output Group feeds this sender (the
    # scenario links it by hand), and on a player the generated groups conf
    # would hold it idle.
    cfg = {"ptpEnabled": True, "ptpInterface": "lo", "ptpLockWaitMs": 0, "requireGroupSource": False,
           "instances": [{"id": 1, "name": "tx", "mode": "send", "enabled": True,
                          "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004,
                          "channels": channels}]}
    cfg.update(top)
    fppd.write(CONFIG, cfg)
    fppd.settings(MediaBackend="pipewire")
    linked = []

    def linker():
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            if ports(audio, NODE):
                time.sleep(link_delay)
                link(audio, NODE)
                linked.append(True)
                return
            time.sleep(0.02)
    t = threading.Thread(target=linker, daemon=True)
    t.start()
    fppd.start(preload=preload, extra_env=env)
    t.join(45)
    assert linked, "the sender's PipeWire node never appeared"
    fppd.wait_for(lambda: "AES67 send pipeline [1] tx started" in fppd.log(), timeout=40,
                  what="the send pipeline to start")


def apply_relinking(fppd, audio):
    """An "AES67 Apply" of the sender. The apply waits for the rebuilt
    sender to play, which takes a feed, so whatever sender node there is
    gets linked meanwhile; returns once the new pacing thread is up."""
    n = fppd.log().count("pacing thread raised to SCHED_FIFO 80")
    done = threading.Event()

    def keep_linking():
        while not done.is_set():
            link(audio, NODE)
            time.sleep(0.2)
    linker = threading.Thread(target=keep_linking, daemon=True)
    linker.start()
    try:
        fppd.command("AES67 Apply", timeout=60)
        fppd.wait_for(lambda: fppd.log().count("pacing thread raised to SCHED_FIFO 80") > n,
                      timeout=30, what="the rebuilt sender's pacing thread")
    finally:
        done.set()
        linker.join(5)


def window(cap, seconds):
    """The packets that arrive over the next `seconds`."""
    t = time.time_ns()
    time.sleep(seconds)
    return [p for p in cap.since(t) if p.arrival_ns < t + int(seconds * 1e9)]


def leads(packets):
    return sorted(p.lead_ms() for p in packets)


def pct(sorted_values, q):
    return sorted_values[min(len(sorted_values) - 1, int(q * len(sorted_values)))]


@pytest.mark.parametrize("channels", [2, 8])
def test_stream_is_one_packet_per_ms_ahead_of_its_time(fppd, audio, channels):
    """Steady state: one L24 packet per millisecond (payload channels x 3 x
    48 bytes), sequence numbers and timestamps advancing by exactly 1 and 48,
    and each packet arriving before its own RTP time, by about the 3 ms the
    lead servo holds.

    Regressions: 53a4d7480 (above stereo not one packet went out),
    36d36f165 (timestamp steps wobbled by a sample around 48),
    cc1c90988 (paced packets left about 23.7 ms after their playout time),
    51f8b2046 / cdb9515d4 (the lead is measured and held, not set open-loop).
    Also d21c0c708: the default lead is 3 ms (with 20 ms the median is 20).
    51f8b2046's latency-derived shift is not seen here: the servo corrects
    any fixed shift, so leaving it out changes nothing on the wire.
    Feature: 312d823c6 (1 ms by default); 7cd75d11f (the GStreamer AES67 sender)."""
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, channels=channels)
        time.sleep(3)  # the servo steps the lead in on the first packets
        pk = window(cap, 8)
    assert len(pk) > 7000, f"{len(pk)} packets in 8 s"
    sizes = {p.payload_len for p in pk}
    assert sizes == {channels * 3 * 48}, sizes
    assert {p.pt for p in pk} == {96}
    gaps = discontinuities(pk, 48)
    assert not gaps, f"seq/timestamp breaks (index, dseq, dts): {gaps[:10]}"
    span = (pk[-1].arrival_ns - pk[0].arrival_ns) / 1e9
    rate = (len(pk) - 1) / span
    assert 980 < rate < 1020, f"{rate:.1f} packets/s"
    lead = leads(pk)
    median = statistics.median(lead)
    assert abs(median - TARGET_LEAD_MS) < 1.5, f"median lead {median:.2f} ms"
    assert pct(lead, 0.05) > 0, f"5% of packets arrived after their own time (p5 {pct(lead, 0.05):.2f} ms)"


def test_a_source_linked_late_still_paces_ahead_of_its_time(fppd, audio):
    """The sender's node is fed a second after its pipeline is built (a group
    that links late; on a Pi the graph alone takes ~100 ms): its packets still
    arrive about 3 ms ahead of their own RTP time, paced one per ms.

    Regression: 0e60966c4. The RTP timeline was anchored when the pipeline was
    built, so every timestamp was early by however long the first audio took
    to arrive. The lead servo answered by moving transmission earlier until
    each buffer was past its render time on arrival: udpsink then sent them as
    they came, a quantum at a time, while the servo -- projecting the send
    time rather than seeing it -- logged +3 ms. On the wire the lead stayed
    at minus the link delay (-910 ms here) for as long as the stream ran."""
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, link_delay=1.0)
        time.sleep(3)
        pk = window(cap, 8)
    assert len(pk) > 7000, f"{len(pk)} packets in 8 s"
    assert not discontinuities(pk, 48), discontinuities(pk, 48)[:10]
    lead = leads(pk)
    median = statistics.median(lead)
    assert abs(median - TARGET_LEAD_MS) < 1.5 and pct(lead, 0.05) > 0, \
        f"median lead {median:.2f} ms, p5 {pct(lead, 0.05):.2f} ms, max {lead[-1]:.2f} ms\n" + \
        "\n".join(l for l in fppd.log().splitlines() if "servo" in l or "anchored" in l)


def test_source_gaps_are_filled_and_the_lead_held(fppd, audio):
    """The source stops for ~300 ms, three times (its link removed and put
    back, as a group's feed does at a track change): the gap is filled with
    silence, so the RTP timeline never breaks, and the lead returns to the
    servo's target after each.

    Regressions: 31e497515 (a gap was absorbed by re-anchoring, stepping the
    timestamps; now it is filled), 5b6f5880d and cdb9515d4 (the lead ratcheted
    4-7 ms one way per restart and never came back)."""
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio)
        time.sleep(3)
        t0 = time.time_ns()
        for _ in range(3):
            link(audio, NODE, connect=False)
            time.sleep(0.3)
            link(audio, NODE)
            time.sleep(3)
        after = window(cap, 4)
        pk = cap.since(t0)
    gaps = discontinuities(pk, 48)
    assert not gaps, f"seq/timestamp breaks across the gaps (index, dseq, dts): {gaps[:10]}"
    log = fppd.log()
    assert len(re.findall(r"AES67 drift \[1\]: filled [0-9.]+ ms of source gap with silence", log)) >= 3, \
        "\n".join(l for l in log.splitlines() if "AES67" in l)[-3000:]
    median = statistics.median(leads(after))
    assert abs(median - TARGET_LEAD_MS) < 1.5, f"median lead {median:.2f} ms after the gaps"


def scheduling(stat):
    """(name, policy, rt priority) from the text of a /proc/.../stat."""
    name = stat[stat.index("(") + 1:stat.rindex(")")]
    fields = stat[stat.rindex(")") + 2:].split()
    return name, int(fields[38]), int(fields[37])


def thread_scheduling(pid):
    """[(thread name, policy, rt priority)] of every thread of a process."""
    out = []
    for path in glob.glob(f"/proc/{pid}/task/*/stat"):
        try:
            with open(path) as f:
                stat = f.read()
        except OSError:
            continue
        out.append(scheduling(stat))
    return out


def test_pacing_thread_runs_realtime(fppd, audio):
    """The thread that paces packets onto the wire runs SCHED_FIFO at 80:
    above ordinary threads, below PipeWire's own 88, so it can never delay
    the graph that feeds it.

    Regression: 33b1e502a. The pacing thread ran with no priority, and the
    jitter tail was other threads getting the CPU first."""
    with RtpCapture(5004):
        start_sender(fppd, audio)
        time.sleep(1)
        threads = thread_scheduling(fppd.proc.pid)
    rt = [t for t in threads if t[1] != 0]
    assert any(t[1] == 1 and t[2] == 80 for t in rt), f"no SCHED_FIFO 80 thread: {rt}"
    assert all(t[2] < 88 for t in rt), f"a thread at or above PipeWire's priority: {rt}"
    assert "pacing thread raised to SCHED_FIFO 80" in fppd.log()


def test_a_source_that_keeps_gapping_does_not_flood_the_log(fppd, audio):
    """The source stops 30 times: the first 20 of each per-gap line (the
    source probe's gap, the drift loop's gap, the silence filled) are logged
    in full, and the rest are summarised, not logged one by one.

    Regression: 16f3bf132. A PocketBeagle 2 starved of CPU gapped on nearly
    every buffer, ~85 lines a second: a 260 MB fppd.log in a day, written by
    the box that was short of CPU to begin with."""
    start_sender(fppd, audio)
    time.sleep(2)
    mark = len(fppd.log())
    for _ in range(30):
        link(audio, NODE, connect=False)
        time.sleep(0.15)
        link(audio, NODE)
        time.sleep(0.25)
    summaries = (r"AES67 source \[1\]: \d+ more gaps",
                 r"AES67 drift \[1\]: \d+ more source gaps",
                 r"AES67 drift \[1\]: filled \d+ more source gaps")

    def counts():
        log = fppd.log()[mark:]
        return {"source gap": len(re.findall(r"AES67 source \[1\]: gap [+-]", log)),
                "drift gap": len(re.findall(r"AES67 drift \[1\]: source gap [+-]", log)),
                "fill": len(re.findall(r"AES67 drift \[1\]: filled [0-9.]+ ms of source gap", log)),
                "summaries": [s for s in summaries if re.search(s, log)]}
    try:
        fppd.wait_for(lambda: len(counts()["summaries"]) == len(summaries), timeout=20,
                      what="the held-back gaps to be summarised")
    finally:
        print(counts())
    full = counts()
    assert all(full[k] <= 20 for k in ("source gap", "drift gap", "fill")), full


def test_track_changes_do_not_discard_audio(fppd, audio):
    """A playlist of three tones back to back, played into the graph that
    feeds the sender: the tones reach the stream, and no track change makes a
    gap in the sender's source or a break in its RTP timeline.

    Regression: 0a4266e90. Every track change flushed 50 ms of the sender's
    source "as stale", which was the start of the next track: a 150-230 ms
    hole at every transition."""
    from audio import write_tone_wav
    write_tone_wav(fppd.media + "/music/tone.wav", 2)
    fppd.write("playlists/tones.json", {"name": "tones", "repeat": 0, "loopCount": 0,
                                        "mainPlaylist": [{"type": "media", "enabled": 1,
                                                          "playOnce": 0, "mediaName": "tone.wav"}] * 3})
    fppd.settings(LogLevel_MediaOut="debug")  # "started playing" is a debug line
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio)
        time.sleep(2)
        t0 = time.time_ns()
        mark = len(fppd.log())
        fppd.command("Start Playlist", "tones", "false", "false")
        fppd.wait_for(lambda: fppd.log()[mark:].count("GStreamer started playing: tone.wav") >= 3,
                      timeout=30, what="the third track to start")
        time.sleep(3)
        pk = cap.since(t0)
    assert max(p.peak() for p in pk[::10]) > 0.2, "the tones never reached the stream"
    gaps = discontinuities(pk, 48)
    assert not gaps, f"seq/timestamp breaks (index, dseq, dts): {gaps[:10]}"
    log = fppd.log()[mark:]
    source_gaps = [l for l in log.splitlines() if "AES67 source [1]: gap" in l or "source gap" in l]
    assert not source_gaps, source_gaps


def test_the_pacing_threads_priority_goes_back_with_it(fppd, audio):
    """After three AES67 Applies (each a rebuild of the sender's pipeline)
    and then one that disables the sender, no thread of fppd is left at
    SCHED_FIFO 80: each pacing thread was dropped back to normal scheduling
    as its streaming task stopped.

    Regression: 46c0fd312. The streaming thread that carried the first
    buffer was raised to SCHED_FIFO 80 and never reset. It is GStreamer's,
    from a pool every pipeline shares, so each rebuild left another pool
    thread at FIFO 80 for media decode or video pipelines to land on, above
    the channel output thread (RT 10)."""
    with RtpCapture(5004):
        start_sender(fppd, audio)
        for _ in range(3):
            apply_relinking(fppd, audio)
        fppd.write(CONFIG, {"ptpEnabled": True, "ptpInterface": "lo", "ptpLockWaitMs": 0,
                            "requireGroupSource": False,
                            "instances": [{"id": 1, "name": "tx", "mode": "send", "enabled": False,
                                           "sapEnabled": False, "multicastIP": "127.0.0.1", "port": 5004}]})
        fppd.command("AES67 Apply", timeout=60)
        time.sleep(1)
        rt = [t for t in thread_scheduling(fppd.proc.pid) if t[1] == 1 and t[2] == 80]
    assert not rt, f"threads still at SCHED_FIFO 80 with no sender: {rt}"


def test_an_undisciplined_phc_is_not_the_media_clock(fppd, audio):
    """The PTP interface has a hardware clock (fakephc.c: one running 100 s
    ahead of the system clock, as a free-running crystal drifts off on its
    own) but ptp4l isn't running to discipline it -- here, it isn't
    installed. The sender stamps its RTP from CLOCK_REALTIME: every packet
    arrives a few ms ahead of its own RTP time, not 100 s.

    Regression: 802dc434c. The media clock was the NIC's PHC whenever the
    interface had one, so with ptp4l not running -- or on software
    timestamping, where it steers CLOCK_REALTIME and leaves the PHC alone
    -- every box stamped RTP from its own crystal, on no shared timeline.
    Not covered: the software-timestamping case itself (the ptp4l stand-in
    accepts hardware timestamping)."""
    import shims
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, preload=[shims.build("fakephc.c")])
        pk = window(cap, 2)
    assert pk, "no RTP arrived"
    med = statistics.median(leads(pk))
    assert abs(med) < 1000, f"median lead {med:.0f} ms: the RTP clock isn't the system clock"
    assert "has a PHC, but ptp4l is not running with hardware timestamping" in fppd.log()


def test_a_sender_short_of_its_rate_is_caught(fppd, audio):
    """A stereo sender at 1 ms ptime whose link fails one RTP send in 16
    (rtpdrop.c): it delivers 93.75% of its audio, under the send watchdog's
    95% line, and the watchdog says so -- at about 94% of nominal.

    Regression: 810691cbe. The expected rate was the audio payload alone,
    but bytes-served counts whole RTP packets, header included, so at 1 ms
    ptime every stream read 4% high: this one measured 97.5%, and a sender
    settling at the 89-94% the check exists for never tripped it."""
    import re
    import shims
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, preload=[shims.build("rtpdrop.c")])
        rate = len(window(cap, 5)) / 5
        # The receiving end: 15 packets in 16 of the 1000/s arrive.
        assert 900 <= rate <= 960, f"{rate:.0f} packets/s arrived"
        fppd.wait_for(lambda: "under-delivering" in fppd.log(), timeout=100, interval=1,
                      what="the send watchdog to flag the sender")
    pct = [int(p) for p in re.findall(r"under-delivering: \d+ of \d+ B/s \((\d+)%\)", fppd.log())]
    assert pct and all(90 <= p <= 95 for p in pct), f"measured {pct}%, want ~94%"


def test_a_sender_on_a_44k1_graph_sends_48k(fppd):
    """With the PipeWire graph at 44.1 kHz (an I2S cape or most USB cards)
    a stereo sender starts, and puts 48 kHz L24 on the wire: 48000 frames
    a second, RTP time stepping by each packet's frame count.

    Regression: 6fb644252. The pipeline pinned S24BE at 48000 right after a
    lone audioconvert, which pipewiresrc can't negotiate off a graph at
    another rate: set_state() blocked and failed, and the stream never
    started ("AES67: audio send stream failed to start")."""
    import shutil
    from audio import AudioServer
    if not shutil.which("pipewire") or not shutil.which("wireplumber"):
        pytest.skip("PipeWire and WirePlumber are not installed")
    graph = AudioServer(rate=44100)
    try:
        with RtpCapture(5004) as cap:
            start_sender(fppd, graph)
            pk = window(cap, 2)
    finally:
        graph.close()
    sizes = {p.payload_len for p in pk}
    assert len(sizes) == 1 and pk, f"payload sizes {sizes}"
    frames = sizes.pop() // 6
    rate = len(pk) * frames / 2
    assert 46000 <= rate <= 50000, f"{rate:.0f} samples/s on the wire ({len(pk)} packets of {frames} frames)"
    gaps = discontinuities(pk, frames)
    assert not gaps, f"seq/timestamp breaks (index, dseq, dts): {gaps[:10]}"


def test_rebuilds_free_the_media_clock(fppd, audio):
    """With the PTP interface's hardware clock as the media clock
    (fakephc.c; its /dev/ptp0 is a /dev/null descriptor) and ptp4l running
    on it, four AES67
    Applies each rebuild the sender, and fppd holds no more open
    /dev/ptp0 descriptors after them than before: each old clock is freed
    with its pipeline.

    Regression: a1ee52315. The lead servo's probe held a reference on the
    udpsink, and sat on the sink's own pad, which drops its probes only when
    the element is disposed: neither was ever freed, so every rebuild leaked
    the udpsink, the servo, and the clock with its /dev/ptp descriptor."""
    import os
    import shims
    from ptp_standin import ptp_standins

    def phc_fds():
        n = 0
        for fd in os.listdir(f"/proc/{fppd.proc.pid}/fd"):
            try:
                n += os.readlink(f"/proc/{fppd.proc.pid}/fd/{fd}") == "/dev/null"
            except OSError:
                pass
        return n
    # ptp4l (the stand-in, on hardware timestamping) running: since
    # 802dc434c the PHC is the media clock only while ptp4l disciplines it.
    ptp = ptp_standins(fppd)
    try:
        ptp.keep_name()
        ptp.answer(port_state="LISTENING", gm_present="false")
        with RtpCapture(5004):
            start_sender(fppd, audio, preload=[shims.build("fakephc.c")],
                         env={"FAKEPHC_OFFSET_S": "0", **ptp.env()})
            before = phc_fds()
            for _ in range(4):
                apply_relinking(fppd, audio)
            time.sleep(1)
            after = phc_fds()
    finally:
        ptp.cleanup()
    assert "media clock: using PHC /dev/ptp0" in fppd.log(), "precondition: the PHC wasn't the media clock"
    assert after <= before, f"open /dev/ptp0 (here /dev/null) descriptors: {before} before four rebuilds, {after} after"


def test_a_card_far_off_the_media_clock_is_followed_not_clamped(fppd, audio):
    """The media clock (the NIC's PHC, disciplined by ptp4l) runs 1100 ppm
    fast against the sound card's clock, as a fixed-clock cape's card, which
    is +435 ppm off its nominal rate, does against PTP. The drift trim reaches
    the +1100 ppm it needs, the offset stays at the few ms the loop settles
    to, and the timeline is never re-anchored.

    Regression: 0c514ed07. The trim was clamped to +/-300 ppm, so it pinned,
    the offset grew 0.8 ms a second, and at 50 ms the loop absorbed it as a
    gap and re-anchored the RTP timeline: a glitch about every minute here
    (every four on the real card)."""
    import shims
    from ptp_standin import ptp_standins
    ptp = ptp_standins(fppd)
    try:
        ptp.keep_name()
        ptp.answer(port_state="LISTENING", gm_present="false")
        with RtpCapture(5004):
            start_sender(fppd, audio, preload=[shims.build("fakephc.c")],
                         env={"FAKEPHC_OFFSET_S": "0", "FAKEPHC_PPM": "1100", **ptp.env()})
            assert "media clock: using PHC /dev/ptp0" in fppd.log(), "precondition: the PHC wasn't the media clock"

            def summaries():
                return re.findall(r"AES67 drift \[1\]: trim ([+-][0-9.]+) ppm, .* offset ([+-][0-9.]+) ms", fppd.log())

            fppd.wait_for(lambda: "gap absorbed" in fppd.log() or len(summaries()) >= 3,
                          timeout=240, interval=2, what="three drift summaries, or an absorbed gap")
    finally:
        ptp.cleanup()
    log = fppd.log()
    assert "gap absorbed" not in log, "\n".join(l for l in log.splitlines() if "AES67 drift" in l)[-2500:]
    trim, offset = summaries()[-1]
    assert abs(float(offset)) < 10, f"offset {offset} ms, trim {trim} ppm"
    assert float(trim) > 600, f"trim {trim} ppm: never reached the 1100 ppm the clock needs"


def test_a_rate_converted_graph_reports_no_source_gaps_but_a_real_one_is(fppd):
    """A sender on an 88.2 kHz graph (a fixed-clock cape's, where PipeWire
    converts the stream to 48 kHz) has its audio and its buffer timestamps
    right, so its source reports no gaps -- and when the feed really is cut
    for 300 ms, it reports that one.

    Regression: 35f1ceea6. pipewiresrc stamps each
    buffer's duration from the graph's clock rate, not the stream's (6.3 ms
    for a 557-frame, 11.6 ms buffer), and the probe read the difference to the
    next buffer's timestamp as a 5.3 ms gap on every buffer: some 85 lines a
    second for as long as the sender ran. The control is the real gap: a probe
    that stopped looking would pass the first half."""
    import shutil
    from audio import AudioServer
    if not shutil.which("pipewire") or not shutil.which("wireplumber"):
        pytest.skip("PipeWire and WirePlumber are not installed")
    gap_line = r"AES67 source \[1\]: gap \+([0-9.]+) ms"
    graph = AudioServer(rate=88200)
    try:
        with RtpCapture(5004):
            start_sender(fppd, graph)
            time.sleep(8)
            spurious = re.findall(gap_line, fppd.log())
            assert not spurious, f"{len(spurious)} source gaps in 8 s with the feed untouched: {spurious[:5]}"
            link(graph, NODE, connect=False)
            time.sleep(0.3)
            link(graph, NODE)
            fppd.wait_for(lambda: len(re.findall(gap_line, fppd.log())) > len(spurious), timeout=10,
                          what="the source to report the 300 ms it was cut for")
    finally:
        graph.close()
    real = [float(g) for g in re.findall(gap_line, fppd.log())]
    assert any(100 <= g <= 600 for g in real), f"gaps reported: {real}"


def test_out_of_range_stream_settings_are_put_right(fppd, audio):
    """A packet time AES67 does not have (3 ms), and a PTP lock wait below zero,
    from a hand-edited config: the sender starts, with the packets of the
    default 1 ms."""
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, ptpLockWaitMs=-5, instances=[
            {"id": 1, "name": "tx", "mode": "send", "enabled": True, "sapEnabled": False,
             "multicastIP": "127.0.0.1", "port": 5004, "channels": 2, "ptime": 3}])
        pk = window(cap, 2)
    assert {len(p.payload) for p in pk} == {48 * 2 * 3} and len(pk) > 1800, \
        f"{len(pk)} packets of {sorted({len(p.payload) for p in pk})} bytes in 2 s"
    assert not discontinuities(pk, 48)


@pytest.mark.parametrize("tuning", [
    pytest.param({"splitClockDomains": False, "rateMatch": True}, id="one-clock"),
    pytest.param({"sourcePacing": True, "sourcePtpGroup": True, "sourceAsync": True}, id="source-pacing"),
])
def test_the_song_is_whole_on_the_wire_with_each_tuning(fppd, audio, tuning):
    """With the sender's timing settings turned from their defaults -- the
    whole pipeline on the PTP clock, evened out by rate matching; the sound
    taken on PTP's schedule -- a song playing is in its packets: the tone,
    at its level, at 48 kHz, in packets that follow on and are timed a
    little ahead of when they go. PipeWire is asked for PTP's schedule in
    pieces of one packet only when that is set."""
    import json
    import os
    import subprocess
    from audio import write_tone_wav
    from test_audio_backends import tone_level
    write_tone_wav(os.path.join(fppd.media, "music", "Tone.wav"), 60, freq=1000, amplitude=0.5)
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio, **tuning)
        fppd.command("Play Media", "Tone.wav", "1", "0", "1")

        def left():
            data = b"".join(p.payload for p in cap.since(time.time_ns() - 1_000_000_000))
            return [int.from_bytes(data[i:i + 3], "big", signed=True) / (1 << 23) for i in range(0, len(data) - 5, 6)]
        fppd.wait_for(lambda: tone_level(left(), 1000) > 0.3, timeout=20, interval=0.5, what="the tone in the packets")
        pk = window(cap, 3)
    dump = json.loads(subprocess.run(["pw-dump"], env=audio.env, capture_output=True, text=True, check=True).stdout)
    node = next(p for p in ((o.get("info") or {}).get("props") or {} for o in dump)
                if p.get("node.name") == NODE)
    asked = (node.get("node.latency"), node.get("node.group"), str(node.get("node.async", False)).lower())
    if tuning.get("sourcePtpGroup"):
        assert asked == ("48/48000", "pipewire.ptp0", "true"), asked
    else:
        assert asked[0] != "48/48000" and asked[1] != "pipewire.ptp0", asked
    samples = [int.from_bytes(p.payload[i:i + 3], "big", signed=True) / (1 << 23)
               for p in pk for i in range(0, len(p.payload), 6)]
    # 10 ms at a time: where a busy machine is late with a piece of the sound,
    # the sender fills in the 1.3 ms with silence, and the tone goes on out of
    # step with itself, which over a whole second cancels part of it.
    levels = [tone_level(samples[i:i + 480], 1000) for i in range(0, len(samples) - 479, 480)]
    off = [round(level, 2) for level in levels if not 0.45 < level < 0.55]
    assert levels and len(off) <= len(levels) * 0.02, \
        f"the tone is not at 0.5 in {len(off)} of {len(levels)} pieces of 10 ms: {off[:20]}"
    assert 2800 <= len(pk) <= 3200, f"{len(pk)} packets in 3 s"
    seqs = [(b.seq - a.seq) & 0xFFFF for a, b in zip(pk, pk[1:])]
    assert set(seqs) == {1}, "packets missing"
    lead = pct(leads(pk), 0.5)
    assert 0 < lead < 100, f"packets arrive {lead:.0f} ms ahead of their own time"


def test_a_sender_is_whole_again_after_pipewire_stalls(fppd, audio):
    """PipeWire stands still for 1.5 s under a running sender (a sound card
    that hangs). Soon after, the same stream -- not a rebuilt one -- is whole
    again, one packet a millisecond, each a little ahead of its own time:
    the gap is stepped over, not chased by playing fast or slow for
    minutes."""
    import os
    import signal
    with RtpCapture(5004) as cap:
        start_sender(fppd, audio)
        first = window(cap, 1)
        assert len(first) > 800, f"precondition: the stream runs ({len(first)} packets in 1 s)"
        time.sleep(7)  # the drift loop measures from 5 s in; only then is a gap a gap
        pipewire = audio.procs[0]
        os.kill(pipewire.pid, signal.SIGSTOP)
        try:
            held = window(cap, 1.5)
        finally:
            os.kill(pipewire.pid, signal.SIGCONT)
        assert len(held) < 1000, f"precondition: the sender ran dry ({len(held)} packets in 1.5 s)"

        def whole():
            # Not more than 2 s of them either: what the stall held up goes out
            # at once, as silence and with no break in the sequence, so a
            # window with that burst in it can look whole.
            pk = window(cap, 2)
            return (1900 < len(pk) < 2100 and not discontinuities(pk, 48) and 0 < pct(leads(pk), 0.5) < 50) and pk
        pk = fppd.wait_for(whole, timeout=40, interval=0, what="2 s of whole, timely packets")
    assert pk[-1].ssrc == first[0].ssrc, "the sender was built again"
    # 48000 samples a second by the receiver's clock.
    rate = (len(pk) - 1) * 48 / ((pk[-1].arrival_ns - pk[0].arrival_ns) / 1e9)
    assert abs(rate - 48000) < 480, f"{rate:.0f} samples a second"


@pytest.fixture
def card_conf():
    """The PipeWire conf FPP writes for a 44.1 kHz card, which fppd reads the
    graph's rate from. Only inside the test container, where there is none."""
    import os
    path = "/etc/pipewire/pipewire.conf.d/95-fpp-alsa-sink.conf"
    if not os.path.exists("/etc/fpp/container") or os.path.exists(path):
        pytest.skip("writes /etc/pipewire: only inside the test container")
    made = [d for d in ("/etc/pipewire", os.path.dirname(path)) if not os.path.isdir(d)]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("context.properties = {\n  default.clock.rate = 44100\n}\n")
    try:
        yield path
    finally:
        os.unlink(path)
        for d in reversed(made):
            os.rmdir(d)


@pytest.mark.parametrize("channels", [2, 4])
def test_a_44k1_card_still_sends_48k(fppd, card_conf, channels):
    """On a graph that runs at 44.1 kHz, as its card does, with the sender
    taking the sound at the graph's own rate (nativeSourceRate): what goes
    out is 48 kHz, 48 samples a millisecond, and a 1 kHz tone is still
    1 kHz in it."""
    import os
    import shutil
    from audio import AudioServer, write_tone_wav
    from test_audio_backends import tone_level
    if not shutil.which("pipewire") or not shutil.which("wireplumber"):
        pytest.skip("PipeWire and WirePlumber are not installed")
    write_tone_wav(os.path.join(fppd.media, "music", "Tone.wav"), 60, freq=1000, amplitude=0.5)
    audio = AudioServer(rate=44100)
    try:
        with RtpCapture(5004) as cap:
            fppd.settings(volume="100")
            start_sender(fppd, audio, channels=channels, nativeSourceRate=True)
            fppd.settings(PipeWireSinkName="fpp_test_sink")
            fppd.command("Play Media", "Tone.wav", "1", "0", "1")

            def left(pk):
                data = b"".join(p.payload for p in pk)
                return [int.from_bytes(data[i:i + 3], "big", signed=True) / (1 << 23)
                        for i in range(0, len(data) - 2, 3 * channels)]
            fppd.wait_for(lambda: tone_level(left(window(cap, 0.5)), 1000) > 0.3, timeout=30, interval=0,
                          what="a 1 kHz tone in the packets")
            pk = window(cap, 2)
    finally:
        audio.close()
    assert {len(p.payload) for p in pk} == {48 * 3 * channels} and 1900 <= len(pk) <= 2100, \
        f"{len(pk)} packets in 2 s of {sorted({len(p.payload) for p in pk})} bytes"
