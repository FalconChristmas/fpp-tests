"""Coverage, not a red check, but for the bugs marked xfail: WLED effects on
strips that go through stages (a rocket, its explosion,
the next rocket), and what a player's user does to a running effect: other
settings, another length, a second effect on top, stop and start again.

The effects are random. What is checked here holds whatever the dice say, or
is waited for with a generous limit. Every wait ends as soon as it can."""

import time

import pytest

from ddp import DdpReceiver
from test_overlays import matrix, setup
from wledstrips import Strips, frames, pixels

BLACK, WHITE, RED, GREEN, BLUE = "#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff"


def runs(flags):
    """What a list goes through: [0, 1, 1, 0] -> [0, 1, 0]"""
    out = []
    for f in flags:
        if not out or out[-1] != f:
            out.append(f)
    return out


def on(strip):
    """The positions of the lit pixels."""
    return [k for k, p in enumerate(strip) if any(p)]


def picture(got, most=60):
    return "\n".join("".join("." if not any(p) else "-+#"[max(p) // 86] for p in f)
                     for f in got[::max(1, len(got) // most)])


def watch(fppd, rx, s, i, until, what, seconds=45, since=0):
    """Every frame of strip i after `since`, once `until(frames)` holds."""
    deadline = time.monotonic() + seconds
    while True:
        time.sleep(0.25)
        fppd.check_alive()
        got = [pixels(s.of(f, i)) for _, f in rx.snapshot(since)]
        if got and until(got):
            return got
        assert time.monotonic() < deadline, f"{seconds} s without {what}:\n{picture(got)}"


def strips(fppd, s):
    s.setup(fppd)
    return DdpReceiver(s.channels)


def one_colour(fppd, s, i, colour):
    s.run(fppd, i, "WLED - Percent", color1=colour, color2=BLACK, brightness="255", **{"% of fill": "100"})


def test_pacman_eats_the_power_dot_and_hunts_the_ghosts_back(fppd):
    """PacMan runs to the power dot at the far end with the ghosts behind,
    eats it, and chases them, now blue, back to the start; there they turn on
    PacMan again and the dot is back."""
    s = Strips([40])
    with strips(fppd, s) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - PacMan", Speed="255", Dots="0",
              **{"# of PowerDots": "0", "# of Ghosts": "0"})

        def stage(f):
            """(ghosts afraid, PacMan's place) or None"""
            man = [k for k, (r, g, b) in enumerate(f) if r and r == g and not b]
            ghosts = [p for p in f if p[2] or (p[0] and not p[1])]
            if len(man) != 1 or not ghosts:
                return None
            # red and purple, or, afraid, blue and in the end blinking whitish
            angry = [r and not g for r, g, b in ghosts]
            assert all(angry) or not any(angry), f"some ghosts are afraid and some not: {ghosts}"
            return not angry[0], man[0]

        def stages(got):
            return [x for x in map(stage, got) if x]
        got = watch(fppd, rx, s, 0, lambda g: len(runs(a for a, _ in stages(g))) >= 5,
                    "PacMan going out and back twice")
    seen = stages(got)
    assert not seen[0][0], "the ghosts were afraid before PacMan ate anything"
    legs = []
    for afraid, at in seen:
        if not legs or legs[-1][0] != afraid:
            legs.append((afraid, []))
        legs[-1][1].append(at)
    for afraid, places in legs[:4]:
        assert places == sorted(places, reverse=afraid), f"PacMan went the wrong way (ghosts afraid: {afraid}): {places}"
        assert max(places) >= 35 and min(places) <= 12, f"PacMan didn't run the whole strip: {places}"
    # the power dot at the far end: there on the way out, eaten on the way back
    dots = [(stage(f)[0], f[39][0] > f[39][1] > 0 and not f[39][2]) for f in got if stage(f) and stage(f)[1] < 30]
    assert any(d for afraid, d in dots if not afraid), "no power dot at the end of the strip"
    assert not any(d for afraid, d in dots if afraid), "the power dot is still there after PacMan ate it"


def test_fireworks_1d_rises_bursts_and_starts_again(fppd):
    """Fireworks 1D: a white flare climbs from the start of the strip, bursts
    into coloured sparks around the place it reached, and the next follows."""
    s = Strips([100])
    with strips(fppd, s) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - Fireworks 1D", color2=BLACK, brightness="255", **{"Firing side": "0"})

        def coloured(f):
            return [k for k, p in enumerate(f) if max(p) > 60 and max(p) - min(p) > 60]
        got = watch(fppd, rx, s, 0, lambda g: len(runs(len(coloured(f)) > 5 for f in g)) >= 5, "two bursts")
    states = [len(coloured(f)) > 5 for f in got]
    first = states.index(True)
    heads = [max(on(f)) for f in got[:first] if on(f) and not coloured(f)]
    assert heads and heads[0] < 20, f"the first flare didn't start at the start of the strip: {heads}"
    top = max(heads)
    climb = [h for h in heads[:heads.index(top) + 1] if h < top * 0.9]  # it hangs a little at the top
    assert climb == sorted(climb) and top >= 20, f"the flare didn't climb: {heads}"
    burst = [k for f in got[first:first + 20] for k in coloured(f)]
    assert min(burst) < top < max(burst), f"the sparks ({min(burst)}-{max(burst)}) aren't around the flare's top, {top}"


def test_tetrix_stacks_up_clears_and_stacks_the_next_colour(fppd):
    """Tetrix: bricks pile up from the start of the strip until it is full,
    the pile fades, and a new one grows. With "One color" a pile has one
    colour and the next pile another."""
    s = Strips([30])
    with strips(fppd, s) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - Tetrix", Speed="255", Width="255", color2=BLACK, brightness="255",
              **{"One color": "1"})

        def full(f):
            return all(max(p) > 200 for p in f)
        got = watch(fppd, rx, s, 0, lambda g: len(runs(map(full, g))) >= 5, "two full strips")
    piles, pile, faded, was = [], set(), 0, False
    for f in got:
        if full(f):
            pile |= set(f)
        elif was:
            piles.append(pile)
            pile = set()
        if len(piles) == 1:
            faded = max(faded, sum(max(p) < 80 for p in f))
        was = full(f)
    assert all(len(p) == 1 for p in piles), f"a pile of one colour has several: {piles}"
    assert piles[0] != piles[1], f"the second pile has the first one's colour: {piles}"
    assert faded >= 15, "the full strip didn't fade"
    # bricks of 8: before the strip is full, a pile stands at 8, 16 and 24
    up_to = [f for f in got[:list(map(full, got)).index(True)]]
    heights = {len(on(f)) for f in up_to if on(f) and on(f) == list(range(len(on(f))))}
    assert heights <= {8, 16, 24}, f"a pile of 8-pixel bricks stood at {sorted(heights)}"


def test_rolling_balls_collide_only_when_told_to(fppd):
    """Rolling Balls: with Collide, two balls that meet push each other back
    in the middle of the strip. Without, a ball only ever turns at an end."""
    s = Strips([200] * 5)  # the last one without Collide
    with strips(fppd, s) as rx:
        fppd.start()
        for i in range(5):
            s.run(fppd, i, "WLED - Rolling Balls", Speed="255", Collide="0" if i == 4 else "1",
                  color1=RED, color2=GREEN, color3=BLUE, brightness="255", **{"# of balls": "16"})

        def turns(got):
            """Where each ball turned round away from the ends"""
            out = []
            for colour in ((255, 0, 0), (0, 255, 0)):
                path = [k for k, _ in runs((f.index(colour), 0) for f in got if colour in f)]
                out += [b for a, b, c in zip(path, path[1:], path[2:]) if (b - a) * (c - b) < 0 and 50 < b < 150]
            return out
        deadline = time.monotonic() + 45
        while True:
            time.sleep(0.5)
            snap = [f for _, f in rx.snapshot()]
            met = [turns([pixels(s.of(f, i)) for f in snap]) for i in range(5)]
            if sum(map(bool, met[:4])) >= 2:
                break
            assert time.monotonic() < deadline, f"45 s and no two balls pushed each other back: {met}"
        time.sleep(2)
        alone = [pixels(s.of(f, 4)) for _, f in rx.snapshot()]
    assert not turns(alone), "a ball turned in the middle of the strip without Collide"
    ends = [max(on(f)) for f in alone if on(f)], [min(on(f)) for f in alone if on(f)]
    assert max(ends[0]) > 150 and min(ends[1]) < 50, "the balls without Collide didn't roll"


def test_drip_bounces_when_it_lands(fppd):
    """Drip: a drop falls from the far end, faster and faster, hits the
    start, and bounces a little way up with the water it left still lit."""
    s = Strips([120])
    with strips(fppd, s) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - Drip", Gravity="255", color1=WHITE, color2=BLACK, brightness="255",
              **{"# of drips": "0"})

        def wet(f):
            return f[0][0] > 200
        got = watch(fppd, rx, s, 0, lambda g: len(runs(map(wet, g))) >= 5, "two drops landing")
    falling = [[k for k in on(f)[:-1] if f[k][0] > 100] for f in got]
    first = [min(f) for f in falling[:list(map(wet, got)).index(True)] if f and min(f) < 118]
    assert first and first == sorted(first, reverse=True), f"the drop didn't fall straight down: {first}"
    bounce = [max(k for k in on(f) if k < 118) for f in got if wet(f)]
    assert 3 <= max(bounce) < 40, f"the bounce went to {max(bounce)}, of a strip of 120"


def test_ps_fireworks_1d_explode(fppd):
    """PS Fireworks 1D at every setting of Color that is handled on its own:
    the rocket climbs, explodes to many sparks at once, and another is
    launched."""
    colours = ["0", "20", "27", "31"]
    s = Strips([80] * 8)
    with strips(fppd, s) as rx:
        fppd.start()
        for i in range(8):
            s.run(fppd, i, "WLED - PS Fireworks 1D", Gravity="255", Explosion="255", Color=colours[i % 4],
                  Blur="0", Colorful=str(i // 4), Smooth=str(i // 4), color2=BLACK, brightness="255",
                  **{"Firing side": "255" if i % 2 else "0"})
        for i in range(8):
            got = watch(fppd, rx, s, i, lambda g: runs(len(on(f)) > 20 for f in g).count(True) >= 2,
                        f"two explosions with Color at {colours[i % 4]}")
            first = [len(on(f)) > 20 for f in got].index(True)
            before = [on(f) for f in got[:first] if on(f)]
            assert before and min(map(len, before)) <= 8, f"nothing climbed before the explosion:\n{picture(got[:first + 5])}"


def test_ps_dripdrop_splashes(fppd):
    """PS DripDrop: a drop from the far end splashes to many at the start;
    with Splash at 0 it doesn't."""
    s = Strips([100] * 2)
    with strips(fppd, s) as rx:
        fppd.start()
        for i, splash in enumerate(["255", "0"]):
            s.run(fppd, i, "WLED - PS DripDrop", Speed="150", Splash=splash, Blur="0", Intensity="0",
                  color2=BLACK, brightness="255")

        def low(f):
            return sum(k < 40 for k in on(f))
        watch(fppd, rx, s, 0, lambda g: max(map(low, g)) >= 8, "a splash")
        plain = watch(fppd, rx, s, 1, lambda g: any(on(f) and min(on(f)) <= 1 for f in g), "a drop reaching the start")
    assert max(map(low, plain)) <= 6, f"a splash with Splash at 0:\n{picture(plain)}"
    assert any(on(f) and max(on(f)) >= 95 for f in plain), "the drop didn't come from the far end"


# FPP's hw_random() is random(), 31 bits, where WLED's gives 32.
half_a_strip = pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
    "FPP bug: hw_random(limit) only gives the lower half of its range (fcn_declare.h, FPP's hw_random())"))


@pytest.mark.parametrize("half", ["start", pytest.param("end", marks=half_a_strip)])
@pytest.mark.parametrize("name", ["PS DripDrop", "PS Starburst"])
def test_random_places_are_all_along_the_strip(fppd, name, half):
    """The rain of PS DripDrop starts, and the bursts of PS Starburst are,
    at random places of the whole strip."""
    s = Strips([600] * 4)
    options = {"Rain": "1", "Splash": "0", "Intensity": "255"} if name == "PS DripDrop" else {
        "Chance": "255", "Fragments": "0"}  # few and slow fragments: they fly less than 170 pixels
    with strips(fppd, s) as rx:
        fppd.start()
        for i in range(4):
            s.run(fppd, i, "WLED - " + name, Blur="0", color2=BLACK, brightness="255", **options)
        time.sleep(8)  # 40 bursts, or far more drops
        got = [pixels(s.of(f, i)) for _, f in rx.snapshot() for i in range(4)]
    assert len(got) > 100
    places = {k // 60 for f in got for k in on(f)}
    want = set(range(4)) if half == "start" else {8, 9}
    assert want <= places, f"nothing in 8 s at tenths {sorted(want - places)} of the strips, only at {sorted(places)}"


def test_halloween_eyes_open_blink_and_move(fppd):
    """Halloween Eyes: always one pair of eyes, 3 pixels each and 6 apart on
    200 pixels, or none; they blink where they are and open elsewhere."""
    s = Strips([200] * 4)
    with strips(fppd, s) as rx:
        fppd.start()
        for i in range(4):
            s.run(fppd, i, "WLED - Halloween Eyes", color1=WHITE, color2=BLACK, brightness="255",
                  **{"Eye off time": "2", "Eye on time": "30" if i < 2 else "255"})

        def places(got):
            """Where the eyes are, None while they're shut"""
            return runs(on(f)[0] if on(f) else None for f in got)

        def blinks(got):
            p = places(got)
            return sum(a == c is not None and b is None for a, b, c in zip(p, p[1:], p[2:]))
        got = [watch(fppd, rx, s, i, lambda g: len(set(places(g))) >= 4, "three pairs of eyes") for i in range(2)]
        got += [watch(fppd, rx, s, i, blinks, "a blink") for i in (2, 3)]
    for f in (f for g in got for f in g if on(f)):
        a = on(f)[0]
        assert on(f) == [a, a + 1, a + 2, a + 9, a + 10, a + 11], f"that's not a pair of eyes: {on(f)}"


@pytest.mark.parametrize("check", ["fades", pytest.param("through_all_three", marks=pytest.mark.xfail(
    strict=True, raises=AssertionError, reason=(
        "FPP bug, fixed in WLED since: Tri Fade's counter isn't 16 bits, so it nearly always fades from colour 3 to"
        " colour 1 and jumps back (FX.cpp, mode_tricolor_fade())")))])
def test_tri_fade(fppd, check):
    """Tri Fade fades the whole strip from colour 1 to 2 to 3 and back to 1."""
    s = Strips([20])
    with strips(fppd, s) as rx:
        fppd.start()
        s.run(fppd, 0, "WLED - Tri Fade", Speed="128", color1=RED, color2=GREEN, color3=BLUE, brightness="255")
        time.sleep(1)
        got = [pixels(s.of(f, 0)) for f in frames(rx, 8)]  # a round is 4 s
    assert all(len(set(f)) == 1 for f in got), "the strip isn't one colour"
    seen = [f[0] for f in got]
    if check == "fades":
        assert len(set(seen)) > 20, f"no fade: {set(seen)}"
        return
    jumps = [(a, b) for a, b in zip(seen, seen[1:]) if max(abs(x - y) for x, y in zip(a, b)) > 128]
    assert not jumps, f"{len(jumps)} jumps instead of a fade: {jumps[:3]}"
    assert all(max(c[k] for c in seen) > 220 for k in range(3)), "a colour is missing"


@pytest.mark.parametrize("name,options", [
    ("PS Pinball", {"Rolling": "1", "Collide": "1", "Size": "0", "Blur": "0"}),
    ("PS Chase", {"Playful": "1", "Position Color": "1"}),
    ("PS Hourglass", {"Interval": "0", "Start": "1", "Fast Reset": "1", "Gravity": "31"}),
    ("PS Springy", {"Smear": "1", "XL": "1"}),
    ("PS 1D Balance", {"Wrap": "1", "Random": "1", "Hardness": "255"}),
    ("PS Sparkler", {"Slide": "1", "Bounce": "1", "Large": "1", "Sparklers": "31"}),
    ("PS Starburst", {"Gravity": "1", "Colorful": "1", "Push": "1", "Chance": "255"}),
    ("PS Spray 1D", {"Bounce": "1", "Blur": "255", "Speed(-Plus/-)": "255"}),
], ids=lambda v: v.replace(" ", "-") if isinstance(v, str) else "")
def test_a_particle_effect_keeps_moving_with_its_options_on(fppd, name, options):
    """A particle effect with its options on is still moving after some
    seconds, on a short strip and a long one."""
    s = Strips([17, 250])
    with strips(fppd, s) as rx:
        fppd.start()
        known = {a["name"] for a in s.desc(fppd, "WLED - " + name)}
        assert set(options) <= known, f"{name} has {known}"
        for i in range(2):
            s.run(fppd, i, "WLED - " + name, color2=BLACK, **options)
        time.sleep(5)
        for i in range(2):
            since = time.monotonic()
            watch(fppd, rx, s, i, lambda g: len({tuple(f) for f in g}) >= 5 and any(map(on, g)), f"{name} moving",
                  since=since)


def test_effects_take_new_settings_all_the_time(fppd):
    """Somebody drags sliders and changes effects while strips run: every
    start takes over at once, the neighbours aren't touched, and the last
    thing asked for is what runs."""
    names = ["PacMan", "Fireworks 1D", "Tetrix", "Rolling Balls", "PS Pinball", "PS Hourglass", "Slow Transition",
             "PS Fireworks 1D", "PS Chase", "Halloween Eyes"]
    s = Strips([50, 7, 150])
    with strips(fppd, s) as rx:
        fppd.start()
        t0 = time.monotonic()
        for n in range(120):
            s.run(fppd, n % 3, "WLED - " + names[n // 3 % len(names)], n * 37 % 256 / 255, n % 2 == 0)
            if n % 10 == 9:
                time.sleep(0.1)
        got = [f for _, f in rx.snapshot(t0)]
        assert len(got) > 5 and not any(any(s.gaps(f)) for f in got)
        for i, colour in enumerate((RED, GREEN, BLUE)):
            one_colour(fppd, s, i, colour)
        want = [(255, 0, 0), (0, 255, 0), (0, 0, 255)]
        fppd.wait_for(lambda: rx.last() and all(set(pixels(s.of(rx.last(), i))) == {want[i]} for i in range(3)),
                      timeout=10, what="the last effects asked for")


def test_a_strip_changes_length_under_a_running_effect(fppd):
    """The models are saved with other lengths while effects run on them:
    fppd goes on, nothing is written past the new end, and an effect started
    then fills the new length."""
    s = Strips([100, 100])
    with strips(fppd, s) as rx:
        fppd.start()
        for length in (3, 60, 1, 100, 20):
            for i, name in enumerate(("PS Fireworks 1D", "Rolling Balls")):
                s.run(fppd, i, "WLED - " + name)
            time.sleep(0.4)
            fppd.post("/models", {"autoCreate": False, "models": [
                matrix(f"S{i}", start=s.starts[i] + 1, width=length, height=1) for i in range(2)]})
            for i in range(2):
                one_colour(fppd, s, i, WHITE)
            want = [(255, 255, 255)] * length + [(0, 0, 0)] * (100 - length)
            fppd.wait_for(lambda: rx.last() and all(pixels(s.of(rx.last(), i)) == want for i in range(2)), timeout=10,
                          what=f"both strips lit to pixel {length} and no further")


def test_overlapping_strips_each_keep_to_their_own_pixels(fppd):
    """Two models share pixels 20-39, each with its own effect. Where only
    one of them is, only its colour shows; stopping one leaves the other
    running, and it can be started again."""
    s = Strips([60])
    setup(fppd, [matrix("S0", start=1, width=40, height=1), matrix("S1", start=61, width=40, height=1)],
          channels=s.channels)
    with DdpReceiver(s.channels) as rx:
        fppd.start()

        def show(what, a, b):
            def ok():
                if not rx.last():
                    return False
                f = pixels(s.of(rx.last(), 0))
                return a(f[:20]) and b(f[40:]) and not any(s.gaps(rx.last()))
            fppd.wait_for(ok, timeout=10, what=what)

        def only(channel):
            return lambda px: any(map(any, px)) and not any(p[c] for p in px for c in range(3) if c != channel)

        def dark(px):
            return not any(map(any, px))
        for _ in range(3):
            s.run(fppd, 0, "WLED - Running", color1=RED, color2=BLACK)
            s.run(fppd, 1, "WLED - Running", color1=BLUE, color2=BLACK)
            show("red on the left and blue on the right", only(0), only(2))
            since = time.monotonic()
            for f in frames(rx, 1):
                f = pixels(s.of(f, 0))
                assert not any(p[2] for p in f[:20]) and not any(p[0] for p in f[40:]), "an effect left its model"
            assert rx.count(since) > 5
            s.stop(fppd, 0)
            show("the left strip dark and the right one still blue", dark, only(2))
            s.stop(fppd, 1)
            show("both dark", dark, dark)
