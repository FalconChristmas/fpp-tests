"""Every WLED effect on strips of awkward lengths, 60 strips at a time, and
the lengths and settings at which an effect takes fppd down. See
wledstrips.py. No fix is behind the sweep: it is coverage, not a red check."""

import http.client
import os
import platform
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

# (effect, settings): the lengths at which it crashes. test_an_effect_that_crashes has these.
CRASHES = {("WLED - Fire 2012", k): {2} for k in SETTINGS}
CRASHES["WLED - PS Hourglass", "minimum"] = {2, 3, 13}
CRASHES["WLED - PS 1D Balance", "minimum"] = {2, 3, 13}

# May be dark at the defaults, and why.
DARK = {"WLED - PS Sonic Boom": "draws on a loud beat only, and the made-up sound of a player without any is random",
        "WLED - Halloween Eyes": "after a first glimpse the eyes stay shut for up to 33 s"}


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
                    if n in CRASHES.get((name, settings), ()):
                        s.stop(fppd, i)
                        continue
                    s.run(fppd, i, name, sliders, checks, **black)
                    if n >= 13:
                        shown[i] = f"{name} on {n}"
            since = time.monotonic()
            time.sleep(1.2)
            deadline = since + (12 if settings == "defaults" else 0)
            while True:
                fppd.check_alive()
                got = [f for _, f in rx.snapshot(since)]
                dark = [w for i, w in shown.items() if not any(lit(s.of(f, i)) for f in got)]
                if time.monotonic() > deadline or not any(w.rsplit(" on ", 1)[0] not in DARK for w in dark):
                    break
                time.sleep(0.5)
            assert len(got) > 5, f"output stopped during {group}"
            assert not any(any(s.gaps(f)) for f in got), f"channels beside the strips lit during {group}"
            never += dark
    if settings == "defaults":
        assert not [w for w in never if w.rsplit(" on ", 1)[0] not in DARK], f"dark for 12 s: {never}"


crash = lambda why: pytest.mark.xfail(strict=True, raises=AssertionError, reason="FPP bug: " + why)  # noqa: E731


@pytest.mark.parametrize("name,length,options", [
    pytest.param("Fire 2012", 2, {}, id="Fire-2012-on-2-pixels", marks=(
        # one byte too far: only AddressSanitizer notices
        crash("Fire 2012 lights sparks in the first 3 pixels even of a strip of 2 (FX.cpp, mode_fire_2012())"),
        ) if os.environ.get("FPP_FLAVOR") == "asan" else ()),
    pytest.param("Fire 2012", 3, {}, id="Fire-2012-on-3-pixels"),
    pytest.param("PS Hourglass", 50, {"Intensity": "0"}, id="PS-Hourglass-at-0", marks=crash(
        "PS Hourglass with no particles in use loops to usedParticles - 1, 4 billion (FX.cpp)")),
    pytest.param("PS Hourglass", 50, {"Intensity": "10"}, id="PS-Hourglass-at-10"),
    pytest.param("PS 1D Balance", 30, {"Intensity": "0"}, id="PS-1D-Balance-at-0", marks=crash(
        "PS 1D Balance with no particles in use loops to usedParticles - 1, 4 billion (FX.cpp)")),
    pytest.param("PS 1D Balance", 30, {"Intensity": "20"}, id="PS-1D-Balance-at-20"),
    pytest.param("PS Pinball", 50, {"Intensity": "0", "Rolling": "1"}, id="PS-Pinball-rolling-at-0", marks=(
        # a division by zero is 0 on an ARM, and nothing happens
        crash("PS Pinball rolling with no particles in use divides by their number (FX.cpp)"),
        ) if platform.machine() == "x86_64" else ()),
    pytest.param("PS Pinball", 50, {"Intensity": "20", "Rolling": "1"}, id="PS-Pinball-rolling-at-20"),
])
def test_an_effect_that_crashes(fppd, name, length, options):
    """An effect whose slider is at 0, or on a very short strip, doesn't take
    fppd down. (Fire 2012's sparks are random: 20 strips for 4 s.)"""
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
