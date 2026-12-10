"""WLED effects keep their state in segment data, drawn from one budget
(MAX_SEGMENT_DATA, 40 KB) that every WLED effect running in fppd shares, on
every overlay model. When it runs out, an effect's allocation fails and the
effect must fall back (most paint a static colour) and try again later,
not run on without its data."""

import time

from ddp import DdpReceiver
from test_overlays import effect, effect_done, matrix, setup, stop_effects, wait_output

# Candle Multi keeps 3 bytes for each pixel but the first, so on a 13640-pixel
# string it takes 40917 of the 40960 bytes, leaving too few for any Aurora
# (2 to 20 waves of a few dozen bytes each).
BIG = 13640
SMALL = 30


def test_aurora_waits_for_effect_data_instead_of_crashing(fppd):
    """Aurora started while another model's effect holds the whole data
    budget runs as a static colour, then animates once the budget frees.

    Regression: 876343ac9. mode_aurora allocated its waves only on its first
    call or an intensity change, and recorded the intensity before the
    allocation. When that allocation failed it returned the static effect,
    and the next frame, the call count no longer 0 and the intensity
    unchanged, updated its waves through the null SEGENV.data: fppd died on
    a PocketBeagle2 running Overlay Model Effect on many models at once.
    """
    channels = (BIG + SMALL) * 3
    setup(fppd, [matrix("Big", start=1, width=BIG, height=1),
                 matrix("Small", start=BIG * 3 + 1, width=SMALL, height=1)],
          channels=channels)
    small = slice(BIG * 3, channels)
    with DdpReceiver(channels) as rx:
        fppd.start()
        effect(fppd, "Big", "WLED - Candle Multi")
        wait_output(fppd, rx, lambda f: any(f[:BIG * 3]), "Candle Multi to draw")

        effect(fppd, "Small", "WLED - Aurora")
        # Many frames with the allocation failing: the old code died on the
        # second of them.
        since = time.monotonic()
        rx.wait_frames(40, timeout=10, since=since)
        fppd.check_alive()

        stop_effects(fppd, "Big")
        effect_done(fppd, "Big")
        since = time.monotonic()
        rx.wait_frames(60, timeout=10, since=since)
        frames = {bytes(f[small]) for _, f in rx.snapshot(since)}
        fppd.check_alive()
    assert len(frames) > 5, "Aurora never got its data once the budget was free"
