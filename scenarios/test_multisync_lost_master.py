"""A remote whose network lets it down: the master goes quiet, the kernel
won't join the multicast group, or something else floods the MultiSync port."""

import os
import re
import time

import shims
from audio import write_tone_wav
from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from multisync import control_packet, sync_packet
from show import CHANNELS, ddp_output, status
from test_media import sounding
from test_multisync_packets import Sender
from test_multisync_systems import interface

STEP_MS = 50


def test_a_remotes_song_plays_out_when_the_master_goes_quiet(fppd, audio):
    """A remote starts a 9 s song with its master and then hears nothing
    more: the song plays to its end, well past the time after which a remote
    gives its master up (2 s here), and only then is it closed. The master's
    next song plays.

    Coverage, not a red check: no fix is behind it."""
    write_tone_wav(os.path.join(fppd.media, "music", "Long.wav"), 9, amplitude=0.5)
    write_tone_wav(os.path.join(fppd.media, "music", "Next.wav"), 3, amplitude=0.5)
    fppd.settings(fppMode="remote", RemoteSyncedMediaIdleTimeout="2")
    fppd.start()
    gone = "Long.wav' finished and no sync packet received in 2 seconds"
    send = Sender()
    rec = audio.record()
    send(sync_packet("open", "media", 0, 0, "Long.wav"))
    send(sync_packet("start", "media", 0, 0, "Long.wav"))
    time.sleep(6)
    assert gone not in fppd.log(), "the song was given up while it was playing"
    fppd.wait_for(lambda: gone in fppd.log(), timeout=10, what="the finished song to be closed")
    first, last = sounding(rec.stop())
    assert first is not None, "the remote played nothing"
    assert 8.5 <= last - first <= 9.5, f"heard {last - first:.2f} s of a 9 s song"
    rec = audio.record()
    send(sync_packet("open", "media", 0, 0, "Next.wav"))
    send(sync_packet("start", "media", 0, 0, "Next.wav"))
    time.sleep(5)
    first, last = sounding(rec.stop())
    send.close()
    assert first is not None and 2.5 <= last - first <= 3.5, f"the next song was heard from {first} to {last}"


def follow(fppd, send, seconds, between=lambda: None):
    """Drive the remote through Show.fseq for `seconds`, as a master does:
    open, start, then a sync packet every half second. `between` runs before
    each sync packet. Returns when the start packet went out."""
    send(sync_packet("open", "fseq", 0, 0, "Show.fseq"))
    send(sync_packet("start", "fseq", 0, 0, "Show.fseq"))
    began = time.monotonic()
    while time.monotonic() < began + seconds:
        between()
        frame = int((time.monotonic() - began) * 1000 / STEP_MS)
        send(sync_packet("sync", "fseq", frame, frame * STEP_MS / 1000, "Show.fseq"))
        time.sleep(0.5)
    return began


def remote(fppd):
    """Show.fseq on a remote with a DDP output; returns {frame: its number}."""
    frames = unique_frames(600, CHANNELS)
    write_fseq(f"{fppd.media}/sequences/Show.fseq", frames, step_ms=STEP_MS)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1", fppMode="remote")
    return {f: i for i, f in enumerate(frames)}


def assert_followed(rx, lookup, began, seconds):
    """The lights kept to the master's place, with no pause, from 1 s in."""
    shown = [(t, lookup.get(d[:CHANNELS])) for t, d in rx.snapshot(since=began + 1) if t < began + seconds]
    assert len(shown) >= (seconds - 1) * 1000 / STEP_MS * 0.8, f"{len(shown)} frames in {seconds - 1} s"
    off = [(i, round((t - began) * 1000 / STEP_MS)) for t, i in shown]
    late = [x for x in off if x[0] is None or abs(x[0] - x[1]) > 8]
    assert not late, f"(frame shown, the master's): {late[:5]}"
    longest = max(b - a for (a, _), (b, _) in zip(shown, shown[1:]))
    assert longest < 0.3, f"the lights stood still for {longest:.2f} s"


def test_a_remote_that_cannot_join_the_multicast_group_follows_by_unicast(fppd):
    """The kernel refuses to join MultiSync's multicast group as the remote
    starts (nomulticast.so): the log says for which interface, and the
    remote still follows a master that sends to it directly.

    Coverage, not a red check: no fix is behind it."""
    lookup = remote(fppd)
    with interface("10.77.0.1"), DdpReceiver(CHANNELS) as rx:
        fppd.start(preload=[shims.build("nomulticast.c")])
        send = Sender()
        began = follow(fppd, send, 5)
        assert status(fppd)["status_name"] == "playing"
        send.close()
    assert re.search(r"Could not setup Multicast Group for interface fpptest0", fppd.log()), fppd.tail()
    assert_followed(rx, lookup, began, 5)


def test_a_flood_of_bad_packets_does_not_disturb_a_remote_or_fill_its_log(fppd):
    """Something else on the network sends thousands of malformed packets to
    the MultiSync port while a remote plays: it keeps its master's place, and
    the log gets the first five of them, not every one.

    Coverage, not a red check: no fix is behind it."""
    # A sync packet too short, a ping too short, a command cut off, and one
    # that claims more arguments than it has.
    bad = [control_packet(0x01, b"x"), control_packet(0x04, b"\x03"), control_packet(0x06, b""),
           control_packet(0x06, b"\x09\0Set Variable\0a\0")]
    lookup = remote(fppd)
    sent = 0

    def flood():
        nonlocal sent
        for _ in range(100):
            for p in bad:
                send(p)
                sent += 1
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        send = Sender()
        began = follow(fppd, send, 6, between=flood)
        assert status(fppd)["status_name"] == "playing"
        send.close()
    assert sent >= 4000, sent
    assert_followed(rx, lookup, began, 6)
    logged = re.findall(r"Invalid length of received|truncated FPP Command|claims \d+ arguments", fppd.log())
    assert 1 <= len(logged) <= 5, f"{len(logged)} of {sent} bad packets were logged"
