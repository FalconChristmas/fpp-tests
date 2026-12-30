"""fppd has as many files and sockets open as it may."""

import os
import resource
import time

from ddp import DdpReceiver
from fseq import solid_frames
from show import CHANNELS, ddp_output, install, status


def test_a_show_goes_on_with_no_descriptors_left(fppd):
    """For four seconds in the middle of a sequence fppd can't open another
    file or socket, while a browser goes on asking for its status. The
    sequence keeps going out on time; afterwards the web API answers and
    another playlist starts.

    Coverage, not a red check: no fix is behind it."""
    install(fppd, solid_frames(600, CHANNELS, 55))
    install(fppd, solid_frames(200, CHANNELS, 77), seq="Next.fseq", playlist_name="Next")
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        fppd.wait_for(lambda: rx.last() is not None and rx.last()[0] == 55, timeout=15, what="the sequence")
        pid = fppd.proc.pid
        soft, hard = resource.prlimit(pid, resource.RLIMIT_NOFILE)
        # those open throughout a second, not a connection about to close
        used = set(range(4096))
        for _ in range(20):
            used &= {int(n) for n in os.listdir(f"/proc/{pid}/fd")}
            time.sleep(0.05)
        free = next(n for n in range(4096) if n not in used)
        resource.prlimit(pid, resource.RLIMIT_NOFILE, (free, hard))
        began = time.monotonic()
        answered = 0
        try:
            while time.monotonic() - began < 4:
                try:
                    fppd.request("GET", "/fppd/status", timeout=0.5)
                    answered += 1
                except Exception:  # refused, reset or timed out: what is expected
                    time.sleep(0.05)
        finally:
            ended = time.monotonic()
            resource.prlimit(pid, resource.RLIMIT_NOFILE, (soft, hard))
        assert not answered, "fppd still had descriptors to answer with; this proves nothing"
        times = [t for t, f in rx.snapshot() if began <= t <= ended]
        gaps = [b - a for a, b in zip(times, times[1:])]
        assert len(times) >= 4 * 20 * 0.8 and max(gaps) < 0.5, (len(times), max(gaps, default=None))
        fppd.wait_for(lambda: status(fppd)["status_name"] == "playing", timeout=15, what="the web API to answer")
        fppd.command("Stop Now")
        fppd.command("Start Playlist", "Next", "false", "false")
        fppd.wait_for(lambda: rx.last()[0] == 77, timeout=15, what="the next playlist")
