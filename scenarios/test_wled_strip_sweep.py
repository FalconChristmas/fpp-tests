"""Every WLED effect on strips of awkward lengths, 60 strips at a time, and
the lengths and settings at which an effect took fppd down. See
wledstrips.py. No fix is behind the sweep: it is coverage, not a red check."""

import http.client
import time
import urllib.error

import pytest

from ddp import DdpReceiver
from wledstrips import Strips, lit, wled_effects

LENGTHS = [1, 2, 3, 13, 300]
AT_ONCE = 12  # effects, each on a strip of every length

SETTINGS = {
    "defaults": (None, None),
    "minimum": (0, False),
    "middle-with-options": (0.5, True),
    "maximum-with-options": (1, True),
}

# May be dark at the defaults, and why.
DARK = {"WLED - PS Sonic Boom": "draws on a loud beat only, and the made-up sound of a player without any is random",
        "WLED - Halloween Eyes": "after a first glimpse the eyes stay shut for up to 33 s",
        "WLED - Sunrise": "an hour's sunrise by default, the first 14 s of it black"}


@pytest.mark.parametrize("settings", list(SETTINGS))
def test_every_effect_on_strips_of_every_length(fppd, settings):
    """Every WLED effect fppd offers, on a strip of each length: fppd lives
    (under a sanitizer, so nothing is read or written out of bounds), frames
    keep coming, and no channel next to a strip is touched. At its defaults,
    with a black background, an effect lights a 13- and a 300-pixel strip."""
    sliders, checks = SETTINGS[settings]
    s = Strips(LENGTHS * AT_ONCE)
    s.setup(fppd)
    never = []
    with DdpReceiver(s.channels) as rx:
        fppd.start()
        names = wled_effects(fppd)
        for at in range(0, len(names), AT_ONCE):
            group = names[at:at + AT_ONCE]
            shown = {}
            for g, name in enumerate(group):
                black = {"color2": "#000000"} if any(a["name"] == "color2" for a in s.desc(fppd, name)) else {}
                for k, n in enumerate(LENGTHS):
                    i = g * len(LENGTHS) + k
                    s.run(fppd, i, name, sliders, checks, **black)
                    if n >= 13:
                        shown[i] = f"{name} on {n}"
            since = time.monotonic()
            time.sleep(1.2)
            deadline = since + 12
            while True:
                fppd.check_alive()
                got = [f for _, f in rx.snapshot(since)]
                dark = [w for i, w in shown.items() if not any(lit(s.of(f, i)) for f in got)]
                waiting = settings == "defaults" and any(w.rsplit(" on ", 1)[0] not in DARK for w in dark)
                # Under TSan 60 strips can take over 1.2 s to send 6 frames.
                if time.monotonic() > deadline or (len(got) > 5 and not waiting):
                    break
                time.sleep(0.5)
            assert len(got) > 5, f"output stopped during {group}"
            assert not any(any(s.gaps(f)) for f in got), f"channels beside the strips lit during {group}"
            never += dark
    if settings == "defaults":
        assert not [w for w in never if w.rsplit(" on ", 1)[0] not in DARK], f"dark for 12 s: {never}"


@pytest.mark.parametrize("name,length,options", [
    ("Fire 2012", 2, {}),
    ("Fire 2012", 3, {}),
    ("PS Hourglass", 50, {"Intensity": "0"}),
    ("PS Hourglass", 50, {"Intensity": "10"}),
    ("PS 1D Balance", 30, {"Intensity": "0"}),
    ("PS 1D Balance", 30, {"Intensity": "20"}),
    ("PS Pinball", 50, {"Intensity": "0", "Rolling": "1"}),
    ("PS Pinball", 50, {"Intensity": "20", "Rolling": "1"}),
], ids=["Fire-2012-on-2-pixels", "Fire-2012-on-3-pixels", "PS-Hourglass-at-0", "PS-Hourglass-at-10",
        "PS-1D-Balance-at-0", "PS-1D-Balance-at-20", "PS-Pinball-rolling-at-0", "PS-Pinball-rolling-at-20"])
def test_an_effect_that_crashed(fppd, name, length, options):
    """An effect whose slider is at 0, or on a very short strip, doesn't take
    fppd down, nor does the same one step away. (Fire 2012's sparks are
    random: 20 strips for 4 s. On 2 pixels only ASan notices. PS Pinball's
    division by zero crashed on x86 only.)

    Regression: bd0430640 (the particle effects) and 9448aaa44 (Fire 2012)."""
    s = Strips([length] * 20)
    s.setup(fppd)
    fppd.start()
    try:
        for i in range(20):
            s.run(fppd, i, "WLED - " + name, **options)
    except (OSError, http.client.HTTPException, urllib.error.URLError) as e:
        time.sleep(1)  # the sanitizer writes its report before fppd is gone
        fppd.check_alive()
        raise AssertionError(f"fppd doesn't answer: {e!r}")
    until = time.monotonic() + 4
    while time.monotonic() < until:
        time.sleep(0.2)
        fppd.check_alive()


@pytest.mark.parametrize("length", [2550, 2564])
def test_fire_on_a_long_strip(fppd, length):
    """Fire 2012 on 2550 pixels, and on 2564, where a tenth of the length
    didn't fit in 8 bits and came to 0, which it divides by: x86 crashed.

    Regression: 9448aaa44."""
    s = Strips([length])
    s.setup(fppd)
    with DdpReceiver(s.channels) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - Fire 2012")
        time.sleep(4)
        fppd.check_alive()
        assert any(lit(s.of(f, 0)) for _, f in rx.snapshot()), "no fire"
