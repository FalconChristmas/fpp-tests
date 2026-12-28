"""Channel test mode (Test Start / Test Stop, /fppd/testing): what each test
pattern puts on the wire, over which channels, and what bad arguments do."""

import time

import pytest

from ddp import DdpReceiver
from show import CHANNELS, ddp_output, status

R, G, B = b"\xff\x00\x00", b"\x00\xff\x00", b"\x00\x00\xff"


def setup(fppd):
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")


def start_test(fppd, interval, pattern, *args):
    return fppd.command("Test Start", interval, pattern, *args)


def last(rx):
    return rx.last() or bytes(CHANNELS)


def wait_output(fppd, rx, predicate, what, timeout=10):
    def check():
        f = last(rx)
        return f if predicate(f) else None
    return fppd.wait_for(check, timeout=timeout, interval=0.05, what=what)


def lit(frame):
    return [i for i, b in enumerate(frame) if b]


def test_single_color_fills_exactly_the_range(fppd):
    """RGB Single Color repeats its colour over the channel range (1-based,
    inclusive) and touches nothing else; Test Stop leaves the output dark
    and status idle again.

    Also guards 8506acb38 under TSan: the running test pattern pointer is
    atomic. As a plain pointer, Test Start's SetupTest() replacing it (HTTP
    thread, under m_testLock) raced Testing() reading it without the lock.
    Shown red on master with the pointer made plain again.

    Also 9c489b10a: the Test Start / Test Stop FPP Commands exist. Shown red
    with neither registered (Test Start answers 500)."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 1000, "RGB Single Color", "11-40", "#FF8001")
        frame = wait_output(fppd, rx, lambda f: any(f), "the test colour")
        assert frame[10:40] == b"\xff\x80\x01" * 10
        assert not any(frame[:10]) and not any(frame[40:])
        assert status(fppd).get("status_name") == "testing"

        fppd.command("Test Stop")
        wait_output(fppd, rx, lambda f: not any(f), "the output dark after Test Stop")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", what="status idle")


def test_several_ranges(fppd):
    """A channel set of several ranges, comma- or semicolon-separated,
    lights each range and nothing between them (d9907912a)."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        for sets in ("1-3,10-12,31-33", "1-3;10-12;31-33"):
            start_test(fppd, 1000, "Single Channel Fill", sets, "200")
            want = [0, 1, 2, 9, 10, 11, 30, 31, 32]
            wait_output(fppd, rx, lambda f: lit(f) == want, f"exactly channels of {sets}")
            fppd.command("Test Stop")
            wait_output(fppd, rx, lambda f: not any(f), "dark")


def test_rgb_chase_moves_and_covers_a_partial_pixel(fppd):
    """R-G-B chase over ten channels (three pixels and one channel more):
    every frame is the R,G,B sequence starting somewhere, it moves on each
    cycle, and the trailing partial pixel is lit too (872f0876d)."""
    setup(fppd)
    rotations = {(R + G + B + R)[:10], (B + R + G + B)[:10], (G + B + R + G)[:10]}
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 200, "RGB Chase", "1-10", "R-G-B")
        wait_output(fppd, rx, lambda f: any(f), "the chase")
        since = time.monotonic()
        time.sleep(2)
        seen = {f[:10] for _, f in rx.snapshot(since)}
        assert seen <= rotations, f"chase frames that are not a rotation of R-G-B: {seen - rotations}"
        assert seen == rotations, f"the chase did not move through all three positions: {seen}"
        assert all(not any(f[10:]) for _, f in rx.snapshot(since)), "the chase spilled past channel 10"


def test_single_channel_chase(fppd):
    """Single Channel Chase lights one channel in every chaseSize, at the
    chase value, and moves one channel per cycle."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 200, "Single Channel Chase", "1-12", "77", "4")
        wait_output(fppd, rx, lambda f: any(f), "the chase")
        since = time.monotonic()
        time.sleep(2)
        frames = [f for _, f in rx.snapshot(since)]
        positions = set()
        for f in frames:
            on = lit(f)
            assert set(f[i] for i in on) == {77}, "a chase channel not at the chase value"
            assert len(on) == 3 and on[1] - on[0] == 4 and on[2] - on[1] == 4, on
            positions.add(on[0])
        assert positions == {0, 1, 2, 3}, f"the chase did not walk its 4 positions: {positions}"


@pytest.mark.parametrize("last_channel, value, size", [(12, 77, 4), (12, 127, 4), (12, 128, 4), (12, 255, 4),
                                                       (5, 77, 4), (4, 77, 4), (3, 77, 4)],
                         ids=["77", "127", "128", "255 (the page's default)", "a range longer than the chase size",
                              "a range as long as the chase size", "a range shorter than the chase size"])
def test_single_channel_chase_goes_on_after_the_first_walk(fppd, last_channel, value, size):
    """Channels 1 to last_channel chased at `value`, 100 ms a step: long after
    the first walk, the frames still show every step of the chase and nothing
    else.

    Regression: ffd5770c9c. Channel 1 was lit again only if the channel one chase
    size in was seen to hold the chase value. As a signed char it never did
    from 128 up, and a range no longer than the chase size has no such
    channel: the chase went dark after one walk. The level part shows only
    where char is signed, so not on a Pi or a BeagleBone."""
    setup(fppd)
    steps = {bytes(value if i < last_channel and i % size == step else 0 for i in range(CHANNELS))
             for step in range(size)}
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 100, "Single Channel Chase", f"1-{last_channel}", str(value), str(size))
        wait_output(fppd, rx, any, "the chase")
        time.sleep(2)
        since = time.monotonic()
        time.sleep(1.5)
        frames = {f for _, f in rx.snapshot(since)}
    assert frames == steps, f"lit channels, 2 s into the chase: {sorted(lit(f) for f in frames)}"


@pytest.mark.parametrize("size", ["0", "-3", "99999999"])
def test_single_channel_chase_with_a_bad_size(fppd, size):
    """A chase size below 2 or past channel space is clamped, not obeyed.

    Regression: SetupTest() stepped through the channels by the chase size,
    so 0 looped forever on the HTTP thread running the command (fppd
    wedged) and a negative size wrote before the test buffer (an ASan
    heap-buffer-overflow); CycleData() read one chase size in, past the
    buffer for a huge size (that read lands in other mapped memory, so the
    huge case passes either way). Fixed by 6966fdb11.
    """
    setup(fppd)
    fppd.start()
    try:
        start_test(fppd, 200, "Single Channel Chase", "1-12", "77", size)
    except Exception:
        pass  # an error answer is fine; a wedge or crash is not
    for _ in range(10):
        fppd.get("/fppd/status", timeout=5)
        time.sleep(0.2)
    fppd.command("Test Stop", timeout=5)


@pytest.mark.parametrize("args, what", [
    (["1000", "RGB Single Color"], "too few arguments"),
    (["1000", "RGB Single Color", "1-30", ""], "an empty colour"),
    (["1000", "RGB Single Color", "1-30", "#GGHHII"], "a colour that is not hex"),
    (["1000", "Single Channel Fill", "1-30", "lots"], "a value that is not a number"),
    (["1000", "Single Channel Chase", "1-30", "255", "x"], "a chase size that is not a number"),
    (["1000", "Custom Chase", "1-30", "", "3"], "an empty custom pattern"),
    (["1000", "Custom Chase", "1-30", "FF00", "7"], "an odd channels-per-node"),
    (["", "RGB Chase", "1-30", "R-G-B"], "an empty interval"),
    (["1000", "RGB Chase", "30-1", "R-G-B"], "a range given backwards"),
    # a range starting past every output: only its end was clamped, so the
    # pattern was copied that far past the channel buffer (SIGSEGV on the
    # output thread whenever the address is unmapped -- these two always are;
    # fixed by c4e8c2f44)
    (["1000", "RGB Chase", "1999999999-1999999999", "R-G-B"], "a range past every output"),
    (["1000", "RGB Chase", "1-3;500000000-500000000", "R-G-B"], "a good range and one past every output"),
    (["1000", "No Such Pattern", "1-30", "1"], "an unknown pattern"),
])
def test_bad_test_start_arguments_are_survived(fppd, args, what):
    """Test Start with bad arguments answers (an error is fine) and leaves
    fppd running and able to run a good test afterwards (73b282af2,
    9f80039ee, a117c89a7).

    Also f34202c74: a range given backwards (end before start) once ended
    fppd."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        try:
            fppd.post("/command", {"command": "Test Start", "args": args}, timeout=5)
        except Exception as e:
            if "wedged" in str(e):
                raise
        time.sleep(0.5)
        fppd.command("Test Stop")
        start_test(fppd, 1000, "RGB Single Color", "1-3", "#010203")
        wait_output(fppd, rx, lambda f: f[:3] == b"\x01\x02\x03", f"a good test after {what}")


def test_a_start_channel_past_int_max_is_refused(fppd):
    """A start channel past INT_MAX is refused, not wrapped. atoi() turned
    4294967295 into -1, so "4294967295-30" became channels 0..29 starting one
    byte before the channel buffer: a write outside it on every frame, and
    the pattern landing one byte off on the wire, which is what shows here
    without a sanitizer.

    Regression: 63be4acc8."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 1000, "RGB Single Color", "4294967295-30", "#010203")
        time.sleep(1.5)
        assert not any(last(rx)), f"a wrapped range was tested: {last(rx)[:12].hex()}"
        fppd.command("Test Stop")
        start_test(fppd, 1000, "RGB Single Color", "1-3", "#010203")
        wait_output(fppd, rx, lambda f: f[:3] == b"\x01\x02\x03", "a good test afterwards")


def test_testing_api_describes_the_patterns(fppd):
    """GET /fppd/testing/tests lists the patterns; /fppd/testing/tests/<name>
    gives each one's arguments; GET /fppd/testing returns the running
    test's config."""
    setup(fppd)
    fppd.start()
    names = fppd.get("/fppd/testing/tests")
    assert "RGB Chase" in names and "Single Channel Chase" in names and len(names) >= 8
    for name in names:
        info = fppd.get("/fppd/testing/tests/" + name.replace(" ", "%20"))
        assert isinstance(info, dict) and "args" in info, f"{name}: {info!r}"
    start_test(fppd, 500, "RGB Chase", "1-30", "R-G-B")
    cfg = fppd.get("/fppd/testing").get("config", {})
    assert cfg.get("mode") == "RGBChase" and cfg.get("channelSet") == "1-30", cfg


def test_test_pattern_keeps_cycling_through_a_clock_step(fppd):
    """A cycling test pattern keeps moving when the wall clock steps back.
    The next cycle was due at a wall-clock time, so a step back held the
    pattern still for as long as the step. Fixed by 867cc6ba3."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start(fake_time="2026-12-24 18:00:00")
        start_test(fppd, 200, "RGB Chase", "1-9", "R-G-B")
        wait_output(fppd, rx, lambda f: any(f), "the chase")
        fppd.set_clock("2026-12-24 17:00:00")
        time.sleep(0.5)
        since = time.monotonic()
        time.sleep(2)
        seen = {f[:9] for _, f in rx.snapshot(since)}
        assert len(seen) >= 3, f"the chase stopped moving after the clock stepped back: {len(seen)} frame(s)"


def test_a_cycle_longer_than_35_minutes_holds_the_pattern(fppd):
    """A test cycle longer than 2,147,483 ms (about 35.8 minutes) holds the
    pattern for that long. The next cycle was due cycleMS * 1000
    microseconds on, worked out as an int, so it wrapped: the 4,294,968 ms
    here (about 71.6 minutes) came out as 704 microseconds and the chase
    moved on every frame. The Channel Fader's 86,400,000 ms came out as
    about 500 s, after which its held values moved over by one node.

    Regression: cba840d58 (FalconChristmas/fpp#3275, bug #3274)."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 4294968, "RGB Chase", "1-9", "R-G-B")
        wait_output(fppd, rx, lambda f: any(f), "the chase")
        since = time.monotonic()
        time.sleep(2)
        frames = [f[:9] for _, f in rx.snapshot(since)]
        moves = sum(a != b for a, b in zip(frames, frames[1:]))
        assert len(frames) > 1 and moves == 0, \
            f"the chase moved {moves} times in 2 s ({len(frames)} frames) on a 71.6-minute cycle"


def advertised_range(fppd):
    """The channel range Test Start's argument list offers by default: the
    outputs' channels, as the channel tester page fills it in."""
    info = fppd.get("/fppd/testing/tests/RGB%20Chase")
    return [a for a in info["args"] if a.get("name") == "ChannelRange"][0]["contents"]


def test_the_outputs_range_survives_an_output_config_reload(fppd):
    """After co-universes.json is saved again, the channel range test mode
    offers is still the outputs' channels, not the 1-8 placeholder for no
    outputs at all.

    Regression: fc72e4196. Recomputing the ranges checked each new range
    against the previous computation's list instead of the one being built,
    so on every reload each range looked covered already, the list came out
    empty and the {0,8} default went in: test mode and the debug output saw
    channels 1-8 until fppd restarted."""
    setup(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    fppd.start()
    before = advertised_range(fppd)
    assert before and before != ["1-8"], f"the outputs' range at startup: {before}"

    def computed():
        # logged as the new list is put in place
        return fppd.log().count("Determined range needed")
    base = computed()
    time.sleep(1.1)  # a save in a later second, as a person makes it
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.wait_for(lambda: computed() > base, timeout=10,
                  what="the ranges recomputed for the reload of co-universes.json")
    time.sleep(0.5)
    after = advertised_range(fppd)
    assert after == before, f"the range offered after the reload: {after}, at startup: {before}"


RW, GW, BW, WW = b"\xff\x00\x00\x00", b"\x00\xff\x00\x00", b"\x00\x00\xff\x00", b"\x00\x00\x00\xff"


@pytest.mark.parametrize("pattern", ["RGB Single Color", "RGB Chase", "RGB Cycle"])
def test_rgbw_patterns_step_by_whole_four_channel_nodes(fppd, pattern):
    """The RGBW forms of the patterns lay four channels a node over 16
    channels (four RGBW nodes): an 8-digit single colour with W at 0 repeats
    all four of its bytes; the R-G-B-W chase shows R, G, B and W nodes,
    each in its own node, moving one node a cycle; the R-G-B-W cycle shows
    every node the same one of the four colours, through all four. Nothing
    past channel 16 lights.

    Regression: 5bcd75820. The fill only stepped by four when W was not 0,
    so #11223300 went out as 11 22 33 11 22 33...; the R-G-B-W chase and
    cycle patterns were three-channel triplets ("FF000000FF000000FFFF"),
    stepped by three, so W never lit and every node was misaligned."""
    setup(fppd)
    rotations = {RW + GW + BW + WW, WW + RW + GW + BW, BW + WW + RW + GW, GW + BW + WW + RW}
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        if pattern == "RGB Single Color":
            start_test(fppd, 200, pattern, "1-16", "#11223300")
            frame = wait_output(fppd, rx, lambda f: any(f), "the test colour")
            time.sleep(0.5)
            frame = last(rx)
            assert frame[:16] == b"\x11\x22\x33\x00" * 4, frame[:16].hex(" ")
            assert not any(frame[16:]), "the fill spilled past channel 16"
            return
        start_test(fppd, 200, pattern, "1-16", "R-G-B-W")
        wait_output(fppd, rx, lambda f: any(f), "the pattern")
        since = time.monotonic()
        time.sleep(2)
        frames = [f for _, f in rx.snapshot(since)]
        seen = {f[:16] for f in frames}
        if pattern == "RGB Chase":
            want = rotations
        else:
            want = {node * 4 for node in (RW, GW, BW, WW)}
        assert seen <= want, f"frames that are not whole RGBW nodes: {[s.hex(' ') for s in seen - want][:4]}"
        assert seen == want, f"the {pattern} did not step through all four: {[s.hex(' ') for s in seen]}"
        assert all(not any(f[16:]) for f in frames), "the pattern spilled past channel 16"


@pytest.mark.parametrize("channels", ["", "*"])
def test_a_blank_or_star_channel_range_tests_every_channel(fppd, channels):
    """Test Start with a blank channel range, or "*", lights every channel
    rather than none.

    Regression: 1ba16bb45."""
    setup(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 1000, "RGB Single Color", channels, "#FF8001")
        frame = wait_output(fppd, rx, lambda f: any(f), "the test colour")
        assert frame[:3] == b"\xff\x80\x01"
        assert frame[-3:] == b"\xff\x80\x01"
        fppd.command("Test Stop")


def test_the_channel_range_argument_lists_the_output_ranges_as_choices(fppd):
    """The description of a test pattern's Channel Range argument offers the
    outputs' ranges in its "contents" (what the Test Start command editor
    shows as choices), alongside the models list.

    Regression: 6a8fd40a1 (#1316). The ranges were published as the
    argument's "default", so the editor started on one and offered no
    choices.

    Also f889da4ba: the channel range is an argument each pattern lists
    (the Test Start command itself has only the interval and pattern)."""
    setup(fppd)
    fppd.start()
    got = fppd.get("/fppd/testing/tests/RGB%20Chase", timeout=10)
    arg = [a for a in got["args"] if a["name"] == "ChannelRange"][0]
    assert arg["contentListUrl"] == "api/models?simple=true", arg
    assert arg.get("contents") and "1-" in arg["contents"][0], arg
    assert "default" not in arg, arg


def test_ranges_outside_the_outputs_are_logged_once_per_test_start(fppd):
    """A Test Start with several ranges past this player's outputs logs one
    warning naming how many and the first, not one per range; the ranges
    inside the outputs are still tested. A single range outside them logs
    the message it always did.

    Regression: 703b47c1e (fpp, channeltester). A model group's test from the
    Display Testing page sends hundreds of ranges, and a remote that outputs
    none of them wrote that many warnings on every change of the test."""
    setup(fppd)
    outside = "the output channels (1-%d)" % CHANNELS

    def warnings():
        return [l for l in fppd.log().splitlines() if outside in l]

    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_test(fppd, 1000, "Single Channel Fill",
                   "1-3,200-202,300-302,10-12,400-402,500-502", "200")
        wait_output(fppd, rx, lambda f: lit(f) == [0, 1, 2, 9, 10, 11],
                    "the two ranges inside the outputs")
        fppd.wait_for(warnings, what="the warning for the ranges outside the outputs")
        time.sleep(1)
        got = warnings()
        assert len(got) == 1, "one warning per range:\n" + "\n".join(got)
        assert "4 test channel ranges, the first '200-202', are outside " + outside in got[0], got[0]

        start_test(fppd, 1000, "Single Channel Fill", "1-3,600-602", "200")
        fppd.wait_for(lambda: len(warnings()) > 1, what="the single range's warning")
        time.sleep(1)
        got = warnings()[1:]
        assert got == [l for l in got if "Test channel range '600-602' is outside " + outside in l] \
            and len(got) == 1, "\n".join(got)
        fppd.command("Test Stop")
