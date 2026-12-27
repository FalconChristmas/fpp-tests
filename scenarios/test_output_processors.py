"""Output processors (config/outputprocessors.json), checked on the wire.

A sequence holds one frame over and over; each processor's effect on it is
worked out here independently and compared with what reaches a DDP
receiver. Channel numbers in the config are 1-based, as the UI shows them.
"""

import time

import pytest

from ddp import DdpReceiver
from fseq import unique_frames
from show import CHANNELS, install, playlist, status


def ramp():
    """Channel i holds a value that names it; some channels are 0."""
    return bytes((i * 7) % 256 if i % 5 else 0 for i in range(CHANNELS))


def proc(type_, **kw):
    p = {"type": type_, "active": 1, "description": "test"}
    p.update(kw)
    return p


def write_processors(fppd, processors):
    fppd.write("config/outputprocessors.json", {"outputProcessors": processors})


def run(fppd, processors, frames=None, seconds=30):
    """Play `frames` (a static ramp by default) through `processors` and
    return the receiver once frames arrive."""
    frames = frames or [ramp()] * (seconds * 20)
    install(fppd, frames)
    write_processors(fppd, processors)
    fppd.start()
    fppd.command("Start Playlist", "Show", "false", "false")
    return frames


def latest(fppd, rx, predicate=lambda f: True, what="a frame", timeout=10):
    def check():
        f = rx.last()
        return f if f is not None and any(f) and predicate(f) else None
    return fppd.wait_for(check, timeout=timeout, interval=0.05, what=what)


def remap(src, dst, count, loops, reverse):
    def apply(d):
        d = bytearray(d)
        block = bytes(d[src - 1:src - 1 + count])
        if reverse == 1:
            block = block[::-1]
        elif reverse == 2:
            px = [block[i:i + 3] for i in range(0, count, 3)]
            block = b"".join(px[::-1])
        elif reverse == 3:
            px = [block[i:i + 4] for i in range(0, count, 4)]
            block = b"".join(px[::-1])
        for l in range(loops):
            at = dst - 1 + l * count
            d[at:at + count] = block
        return bytes(d)
    return apply


def per_channel(start, count, fn):
    def apply(d):
        d = bytearray(d)
        for i in range(start - 1, start - 1 + count):
            d[i] = fn(d[i])
        return bytes(d)
    return apply


def reorder(start, pixels, order):
    def apply(d):
        d = bytearray(d)
        for p in range(pixels):
            at = start - 1 + p * 3
            rgb = d[at:at + 3]
            d[at:at + 3] = bytes(rgb[int(c) - 1] for c in str(order))
        return bytes(d)
    return apply


def three_to_four(start, pixels, algorithm, order):
    def apply(d):
        d = bytearray(d)
        src = [bytes(d[start - 1 + p * 3:start - 1 + p * 3 + 3]) for p in range(pixels)]
        for p, (r, g, b) in enumerate(src):
            w = 0
            if algorithm == 1 and r == g == b:
                w, r, g, b = r, 0, 0, 0
            elif algorithm == 2:
                maxc = max(r, g, b)
                if maxc == 0:
                    w = 0
                else:
                    import struct
                    f32 = lambda x: struct.unpack('f', struct.pack('f', float(x)))[0]
                    minc = min(r, g, b)
                    multiplier = f32(255.0 / maxc)
                    h0, h1, h2 = f32(r * multiplier), f32(g * multiplier), f32(b * multiplier)
                    maxW = max(h0, h1, h2)
                    minW = min(h0, h1, h2)
                    whiteness = int(f32(f32(f32((maxW + minW) / 2.0) - 127.5) * f32(255.0 / 127.5) / multiplier))
                    if whiteness < 0:
                        whiteness = 0
                    elif whiteness > minc:
                        whiteness = minc
                    w = whiteness
                    r -= whiteness
                    g -= whiteness
                    b -= whiteness
            out = bytes([w, r, g, b]) if order == 4123 else bytes([r, g, b, w])
            at = start - 1 + p * 4
            d[at:at + 4] = out
        return bytes(d)
    return apply


def fold(start, count, nodesize):
    def apply(d):
        d = bytearray(d)
        nodes = count // nodesize
        src = [bytes(d[start - 1 + n * nodesize:start - 1 + (n + 1) * nodesize]) for n in range(nodes)]
        for n, node in enumerate(src):
            pos = nodes - n // 2 - 1 if n % 2 else n // 2
            at = start - 1 + pos * nodesize
            d[at:at + nodesize] = node
        return bytes(d)
    return apply


CASES = {
    "Remap": ([proc("Remap", source=1, destination=31, count=6, loops=2, reverse=0)],
              remap(1, 31, 6, 2, 0)),
    "Remap reversed by channel": ([proc("Remap", source=4, destination=61, count=9, loops=1, reverse=1)],
                                  remap(4, 61, 9, 1, 1)),
    "Remap reversed by pixel": ([proc("Remap", source=4, destination=61, count=9, loops=1, reverse=2)],
                                remap(4, 61, 9, 1, 2)),
    "Remap reversed by RGBW pixel": ([proc("Remap", source=4, destination=61, count=12, loops=1, reverse=3)],
                                     remap(4, 61, 12, 1, 3)),
    "Remap reversed by RGBW pixel, multiple loops": ([proc("Remap", source=4, destination=61, count=12, loops=2, reverse=3)],
                                                     remap(4, 61, 12, 2, 3)),
    "Remap reversed single channel": ([proc("Remap", source=4, destination=61, count=1, loops=3, reverse=1)],
                                      remap(4, 61, 1, 3, 1)),
    "Remap reversed over its own source": ([proc("Remap", source=4, destination=7, count=9, loops=1, reverse=1)],
                                            remap(4, 7, 9, 1, 1)),
    "Brightness 50%": ([proc("Brightness", start=1, count=60, brightness=50, gamma=1.0)],
                       per_channel(1, 60, lambda v: int(127.5 * v / 255 + 0.5))),
    "Set Value": ([proc("Set Value", start=41, count=5, value=200)],
                  per_channel(41, 5, lambda v: 200)),
    "Clamp Value": ([proc("Clamp Value", start=1, count=CHANNELS, value=100)],
                    per_channel(1, CHANNELS, lambda v: min(v, 100))),
    "Scale Value": ([proc("Scale Value", start=1, count=30, scale=2.0)],
                    per_channel(1, 30, lambda v: min(255, int(2 * v + 0.5)))),
    "Override Zero": ([proc("Override Zero", start=1, count=30, value=9)],
                      per_channel(1, 30, lambda v: v or 9)),
    "Reorder Colors 321": ([proc("Reorder Colors", start=1, count=10, colorOrder=321)],
                           reorder(1, 10, 321)),
    "Reorder Colors 231": ([proc("Reorder Colors", start=31, count=5, colorOrder=231)],
                           reorder(31, 5, 231)),
    "Three to Four, no white": ([proc("Three to Four", start=1, count=5, colorOrder=1234, algorithm=0)],
                                three_to_four(1, 5, 0, 1234)),
    "Three to Four, WRGB": ([proc("Three to Four", start=1, count=5, colorOrder=4123, algorithm=0)],
                            three_to_four(1, 5, 0, 4123)),
    "Three to Four, advanced white": ([proc("Three to Four", start=1, count=5, colorOrder=1234, algorithm=2)],
                                      three_to_four(1, 5, 2, 1234)),
    "Fold by channel": ([proc("Fold", source=1, count=12, node=0)], fold(1, 12, 1)),
    "Fold by RGB pixel": ([proc("Fold", source=31, count=18, node=1)], fold(31, 18, 3)),
    "a chain, in file order": ([proc("Set Value", start=1, count=6, value=40),
                                proc("Remap", source=1, destination=101, count=6, loops=1, reverse=0),
                                proc("Scale Value", start=101, count=6, scale=1.5)],
                               lambda d: per_channel(101, 6, lambda v: int(1.5 * v + 0.5))(
                                   remap(1, 101, 6, 1, 0)(per_channel(1, 6, lambda v: 40)(d)))),
}


@pytest.mark.parametrize("what", list(CASES))
def test_processor_output(fppd, what):
    """Each processor transforms the frame exactly as documented, and
    nowhere else.

    Regression: 476c9df96 (Fold by channel). The Fold copied three bytes a
    node whatever its node size, so a By Channel fold read past the end of
    its scratch copy: an ASan heap-buffer-overflow on the first frame.

    Features: 039e08db3 (Fold), 202ee2bb2 (Scale Value), 764094326 (Clamp
    Value), a476f4f49 (Override Zero). Without one, its type is unknown and the frame goes out as it
    came in."""
    processors, expect = CASES[what]
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, processors)
        want = expect(frames[0])
        got = latest(fppd, rx)
        time.sleep(0.3)
        got = rx.last()
        diff = [(i + 1, frames[0][i], want[i], got[i]) for i in range(CHANNELS) if want[i] != got[i]]
        assert not diff, f"{what}: channel (in, expected, got): {diff[:12]}"


def test_hold_value_holds_through_zeros(fppd):
    """Hold Value keeps each channel at its last non-zero value while the
    sequence drops it to zero."""
    lit = bytes([50] * 30) + bytes(CHANNELS - 30)
    dark = bytes(CHANNELS)
    frames = [lit if (i // 10) % 2 == 0 else dark for i in range(600)]
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [proc("Hold Value", start=1, count=15)], frames=frames)
        latest(fppd, rx, what="the lit frames")
        since = time.monotonic()
        time.sleep(2)  # four lit/dark cycles
        seen = {f[:30] for _, f in rx.snapshot(since)}
        assert all(f[:15] == bytes([50] * 15) for f in seen), "held channels went dark"
        assert any(not any(f[15:30]) for f in seen), "unheld channels never went dark"


def test_processors_reload_when_the_file_is_saved(fppd):
    """Saving outputprocessors.json while a sequence plays applies the new
    chain at once, without a restart (46d0e1a1f)."""
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", start=1, count=3, value=11)])
        latest(fppd, rx, lambda f: f[:3] == b"\x0b\x0b\x0b", "the first chain")
        time.sleep(1.1)
        write_processors(fppd, [proc("Set Value", start=1, count=3, value=22)])
        latest(fppd, rx, lambda f: f[:3] == b"\x16\x16\x16", "the saved chain", timeout=15)
        write_processors(fppd, [])
        latest(fppd, rx, lambda f: f[:3] == frames[0][:3], "no processors", timeout=15)


@pytest.mark.parametrize("bad", [
    proc("Set Value", start=8388600, count=100, value=1),
    proc("Set Value", start=2000000000, count=100, value=1),
    proc("Remap", source=1, destination=2000000000, count=50, loops=1, reverse=0),
    proc("Remap", source=1, destination=8388600, count=50, loops=4, reverse=0),
    proc("Remap", source=-5, destination=1, count=10, loops=1, reverse=0),
    proc("Brightness", start=1, count=-10, brightness=50, gamma=1.0),
    proc("Fold", source=0, count=30, node=1),
    proc("Fold", source=1, count=30, node=7),
    proc("Three to Four", start=8388600, count=100, colorOrder=1234, algorithm=0),
    proc("Brightness", start=1, count=30),
    proc("No Such Processor", start=1, count=30),
    proc("Brightness", start=1, count=30, brightness=50, gamma="nan"),
    proc("Brightness", start="1", count="30", brightness="50", gamma="2.2"),
    proc("Set Value", start=[1], count={"a": 1}, value=None),
    proc("Remap", source="x", destination=31, count=6, loops=1e300, reverse="y"),
    proc("Set Value", start=2000000000, count=2000000000, value=1),
    proc("Reorder Colors", start=1, count=800000000, colorOrder=321),
    proc("Set Value", start=-20, count=5, value=1),
], ids=["set past the end", "set far past the end", "remap far past the end", "remap past the end", "remap negative source",
        "negative count", "fold source 0", "fold unknown node", "three-to-four past the end",
        "brightness with no values", "unknown type", "gamma nan", "numbers as strings",
        "values of the wrong type", "remap junk", "set range overflows an int",
        "reorder count overflows an int", "set entirely before channel 1"])
def test_bad_processor_is_refused_or_survived(fppd, bad):
    """A processor whose channels fall outside channel space, or with a bad
    or missing value, is refused (with a warning) or clamped -- never let
    write outside the channel buffer -- and the show plays on.

    Regressions: 8173f97c7 (processors reaching past the sequence buffer:
    the far cases and a negative source crash its parent; ones just past
    the end land in unchecked memory there), 0d9f83978 (values of the wrong
    JSON type terminated fppd at startup), and the Fold and Brightness
    checks from the same audit), and 7562208f2 (a start or count large
    enough to overflow the int the range is reported in looked like an
    empty range, was let through and wrote billions of channels; the
    overflow cases crash its parent)."""
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [bad, proc("Set Value", start=150, count=1, value=7)])
        latest(fppd, rx, lambda f: f[149] == 7, "the good processor after the bad one")
        time.sleep(1)
        assert status(fppd).get("status_name") == "playing"


def half(v):
    return int(127.5 * v / 255 + 0.5)


BRIGHTNESS_DEFAULTS = {
    "gamma blank": ({"brightness": 50, "gamma": None}, half,
                    "has no gamma value, using 1.0"),
    "gamma missing": ({"brightness": 100}, lambda v: v,
                      "has no gamma value, using 1.0"),
    "gamma 0": ({"brightness": 100, "gamma": 0}, lambda v: v,
                "has an invalid gamma (0.000000), using 1.0"),
    "brightness blank": ({"brightness": None, "gamma": 1.0}, lambda v: v,
                         "has no brightness value, using 100"),
    "brightness missing": ({"gamma": 1.0}, lambda v: v,
                           "has no brightness value, using 100"),
    "brightness over 100": ({"brightness": 150, "gamma": 1.0}, lambda v: v,
                            "has an invalid brightness (150), clamping"),
    "brightness below 0": ({"brightness": -20, "gamma": 1.0}, lambda v: 0,
                           "has an invalid brightness (-20), clamping"),
}


@pytest.mark.parametrize("what", list(BRIGHTNESS_DEFAULTS))
def test_brightness_with_a_blank_or_bad_value(fppd, what):
    """A Brightness processor with a blank (null) or missing brightness or
    gamma uses the UI's defaults, 100 and 1.0, and one out of range is
    clamped: dark channels stay dark, lit ones get the brightness asked
    for, and a warning names the processor.

    Regression: c595ea4a5. Both values were read unchecked, so a blank or
    missing one read as 0. A gamma of 0 made every entry of the table
    pow(x, 0) = 1 times the brightness, so dark channels lit up (at 100%
    with brightness 100); a brightness of 0 blacked the range out; 150
    scaled the range by 1.5. No warning was raised for any of them.

    Also eb5c2b325: the processor read its description from the misspelt key
    "desription", so the warning named it as ''.
    """
    values, fn, message = BRIGHTNESS_DEFAULTS[what]
    p = proc("Brightness", start=1, count=60, description="Porch")
    p.update(values)
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [p])
        want = per_channel(1, 60, fn)(frames[0])
        latest(fppd, rx)
        time.sleep(0.3)
        got = rx.last()
        diff = [(i + 1, frames[0][i], want[i], got[i]) for i in range(CHANNELS) if want[i] != got[i]]
        assert not diff, f"{what}: channel (in, expected, got): {diff[:12]}"
    expected = "Brightness output processor 'Porch' " + message
    warnings = fppd.get("/fppd/status").get("warnings", [])
    assert expected in warnings, f"no warning {expected!r}; warnings: {warnings}"


FOLD_BAD_START = {
    "source 0 by channel": {"source": 0, "count": 30, "node": 0},
    "source 0 by RGB pixel": {"source": 0, "count": 30, "node": 1},
    "negative source": {"source": -5, "count": 30, "node": 0},
}


@pytest.mark.parametrize("what", list(FOLD_BAD_START))
def test_fold_with_a_start_before_channel_1(fppd, what):
    """A Fold whose start channel is 0 or negative is switched off with a
    warning naming that start: the whole frame reaches the wire as the
    sequence has it, and a processor after it still applies.

    Regression: cc321b2d1. The 1-based start had 1 taken off unchecked, so
    a start of 0 folded the span from one channel before the sequence
    buffer: channels 1-29 went out folded around a byte that is not in the
    buffer (channel 1 carried channel 2's value, and so on), and a negative
    start read and wrote further before it. No warning was raised. ASan
    sees none of this, because the buffer is mmap()ed and has no redzone.
    Since 8173f97c7 the chain's range check refuses such a Fold too, with
    a different warning, so with this fix reverted on master the frame is
    right and only the warning is missing.
    """
    fold = proc("Fold", **FOLD_BAD_START[what])
    marker = proc("Set Value", start=150, count=1, value=7)
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [fold, marker])
        want = frames[0][:149] + b"\x07"
        # The marker is set on the blank frames before the sequence's data is
        # in, too, so also wait for channels 31-149, which no Fold here can
        # reach, to hold the sequence's values.
        got = latest(fppd, rx, lambda f: f[149] == 7 and f[30:149] == want[30:149],
                     "the sequence through the processor after the Fold")
        diff = [(i + 1, frames[0][i], want[i], got[i]) for i in range(CHANNELS) if want[i] != got[i]]
        assert not diff, f"{what}: channel (in, expected, got): {diff[:12]}"
    expected = ("Fold output processor has an invalid start channel (%d), disabling it"
                % FOLD_BAD_START[what]["source"])
    # Raised when the processor is built, before the first frame goes out.
    warnings = fppd.get("/fppd/status").get("warnings", [])
    assert expected in warnings, f"no warning {expected!r}; warnings: {warnings}"


def test_reload_never_drops_the_chain(fppd):
    """A brightness limit stays on through reloads of outputprocessors.json:
    a file caught half-written keeps the running chain, and rewriting the
    file over and over never lets a frame out without it.

    Regression: d4011f0ee. A reload that failed to parse loaded an empty
    chain, and every reload removed the old processors before adding the
    new ones one at a time -- either way frames went out at full brightness.
    """
    full = [bytes([255] * CHANNELS)] * 1200
    limit = [proc("Brightness", start=1, count=CHANNELS, brightness=10, gamma=1.0)]
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, limit, frames=full)
        latest(fppd, rx, lambda f: f[0] == 26, "the limited output")
        since = time.monotonic()
        import os
        path = os.path.join(fppd.media, "config", "outputprocessors.json")
        for i in range(40):
            with open(path, "w") as f:  # caught part way through a write
                f.write('{"outputProcessors": [{"type": "Brightness", "active": 1, ')
            time.sleep(0.05)
            write_processors(fppd, limit)
            time.sleep(0.05)
        time.sleep(1)
        over = [f[0] for _, f in rx.snapshot(since) if f[0] > 26]
        assert not over, f"{len(over)} frames went out without the brightness limit"


def test_playlist_remap_remove_then_saving_the_processors(fppd):
    """A playlist Remap entry with action "remove" that matches a Remap from
    the Output Processors page switches it off, and saving the Output
    Processors page afterwards loads the new chain without a double free.

    Regression: 42852d014. removeProcessor() (4f13d1049) deleted the
    processor it removed, but one loaded from outputprocessors.json was
    still on fromJsonProcessors (d4011f0ee), and the next loadFromJSON()
    deleted it again: an ASan double free.
    """
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Remap", source=1, destination=31, count=6, loops=1, reverse=0)])
        latest(fppd, rx, lambda f: f[30:36] == frames[0][0:6], "the remap applied")
        fppd.write("playlists/Off.json", playlist("Off", [{
            "type": "remap", "enabled": 1, "playOnce": 0, "action": "remove",
            "source": 1, "destination": 31, "count": 6, "loops": 1, "reverse": 0}]))
        fppd.command("Start Playlist", "Off", "false", "false")
        time.sleep(2)
        time.sleep(1.1)  # a save in a later second, as a person makes it
        write_processors(fppd, [proc("Set Value", start=1, count=3, value=22)])
        fppd.command("Start Playlist", "Show", "false", "false")
        latest(fppd, rx, lambda f: f[:3] == b"\x16\x16\x16", "the saved chain", timeout=15)


def test_hold_value_starts_dark(fppd):
    """Hold Value over channels that are dark from the first frame keeps
    them dark: there is nothing to hold yet, so they go out as 0 until they
    first light. Channels after the held span light as the sequence has
    them, so frames are known to be arriving.

    Regression: cb744c57b. The held values were allocated uninitialized, and
    a 0 in the frame means "send the held value", so every held channel that
    had not yet gone non-zero carried heap garbage (an ASan build's 0xbe
    malloc fill here) on the wire."""
    frame = bytes(15) + bytes([60] * 15) + bytes(CHANNELS - 30)
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [proc("Hold Value", start=1, count=15)], frames=[frame] * 600)
        latest(fppd, rx, lambda f: f[15:30] == bytes([60] * 15), "the sequence's lit channels")
        since = time.monotonic()
        time.sleep(1)
        frames = [f for _, f in rx.snapshot(since)]
        assert frames, "no frames in a second of playback"
        held = {f[:15] for f in frames}
        assert held == {bytes(15)}, f"held channels that were never lit went out as {[h.hex() for h in held]}"


MODEL_START, MODEL_PIXELS = 31, 8


def span_model(fppd):
    """A Channel model of 8 RGB pixels over channels 31-54."""
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [{
        "Name": "Span", "Type": "Channel", "StartChannel": MODEL_START,
        "ChannelCount": MODEL_PIXELS * 3, "ChannelCountPerNode": 3,
        "Orientation": "horizontal", "StartCorner": "TL",
        "StringCount": 1, "StrandsPerString": 1}]})


@pytest.mark.parametrize("start, count", [(10, 20), (1, 30)],
                         ids=["from mid-model", "from the model's first channel"])
def test_a_model_processor_running_past_the_model_is_clamped_to_it(fppd, start, count):
    """A Set Value on a model whose channel count runs past the model's end
    sets the model's channels from its start up to and including the
    model's last channel, and none of the channels after the model.

    Regression: 32282dbe0. Only the count was compared with the model's
    size, ignoring where in the model it started, so 20 channels from the
    model's 10th (of 24) ran 5 channels past the model; and when the clamp
    did fire (30 from the first) it cut one short, leaving the model's last
    channel unset."""
    span_model(fppd)
    model_end = MODEL_START + MODEL_PIXELS * 3 - 1
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", model="Span", start=start, count=count, value=200),
                            proc("Set Value", start=150, count=1, value=7)])
        want = per_channel(MODEL_START + start - 1, model_end - (MODEL_START + start - 1) + 1,
                           lambda v: 200)(frames[0][:149] + b"\x07")
        got = latest(fppd, rx, lambda f: f[149] == 7 and f[:MODEL_START - 1] == want[:MODEL_START - 1],
                     "the sequence through the processors")
        time.sleep(0.3)
        got = rx.last()
        diff = [(i + 1, frames[0][i], want[i], got[i]) for i in range(CHANNELS) if want[i] != got[i]]
        assert not diff, f"channel (in, expected, got): {diff[:12]}"


def wait_processed(fppd, rx, frames, want, what):
    """Wait for a frame that carries the marker processor's work, then
    compare it with `want` everywhere."""
    latest(fppd, rx, lambda f: f[149] == 7, "the sequence through the processors")
    time.sleep(0.3)
    got = rx.last()
    diff = [(i + 1, frames[0][i], want[i], got[i]) for i in range(CHANNELS) if want[i] != got[i]]
    assert not diff, f"{what}: channel (in, expected, got): {diff[:12]}"


def test_a_processor_that_is_switched_off_does_nothing(fppd):
    """A processor with "active": 0 is skipped, and the active processors
    around it still apply.

    Regression: 70f38c3e8 (with the per-processor active flag its processors
    read from their config). The checkbox on the Output Processors page was
    saved but never read, so a processor that had been switched off went on
    working."""
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", start=1, count=5, value=222, active=0),
                            proc("Set Value", start=21, count=5, value=111, active=1),
                            proc("Set Value", start=150, count=1, value=7)])
        want = per_channel(150, 1, lambda v: 7)(per_channel(21, 5, lambda v: 111)(frames[0]))
        wait_processed(fppd, rx, frames, want, "an inactive processor")


def test_brightness_on_a_model_counts_from_the_models_first_channel(fppd):
    """A Brightness processor with a model scales the model's channels,
    counting its start from the model's first channel, and no others.

    Regression: 7dab69b2c. Brightness took only a hard-coded start channel,
    so a model's brightness limit landed on channels 1-24 and the lights it
    was meant for stayed at full brightness."""
    span_model(fppd)
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Brightness", model="Span", start=1, count=MODEL_PIXELS * 3, brightness=50, gamma=1.0),
                            proc("Set Value", start=150, count=1, value=7)])
        want = per_channel(MODEL_START, MODEL_PIXELS * 3, half)(frames[0][:149] + b"\x07" + frames[0][150:])
        wait_processed(fppd, rx, frames, want, "brightness on a model")


MODEL_PROCESSORS = {
    "Override Zero": (lambda: proc("Override Zero", model="Span", start=1, count=MODEL_PIXELS * 3, value=9),
                      per_channel(MODEL_START, MODEL_PIXELS * 3, lambda v: v or 9)),
    "Reorder Colors": (lambda: proc("Reorder Colors", model="Span", start=1, count=MODEL_PIXELS, colorOrder=321),
                       reorder(MODEL_START, MODEL_PIXELS, 321)),
}


@pytest.mark.parametrize("what", list(MODEL_PROCESSORS))
def test_most_processors_take_a_model_for_their_channels(fppd, what):
    """Override Zero and Reorder Colors (with Set Value, Hold Value, Remap
    and Three to Four) work on a named overlay model's channels, counted from
    the model's first channel.

    Regression: 2fe5c5185. Only Brightness knew about models; on the others
    the model name was ignored and the processor worked on channels counted
    from channel 1."""
    span_model(fppd)
    make, fn = MODEL_PROCESSORS[what]
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [make(), proc("Set Value", start=150, count=1, value=7)])
        want = fn(frames[0][:149] + b"\x07" + frames[0][150:])
        wait_processed(fppd, rx, frames, want, what)


def test_a_paused_sequence_is_not_dimmed_again_on_every_send(fppd):
    """A paused sequence's frame goes through a Brightness processor once:
    held, it stays at half, frame after frame, rather than halving again on
    each pass of the output loop until it is black.

    Regression: 26454a9f1. A frame the output thread processes again (a
    paused or held sequence) was processed from the already processed data,
    so in-place processors and plugins compounded; fppd now starts each pass
    from the frame as read. (The control-channel half of that commit is gone
    from master.)"""
    import os
    from fseq import write_fseq
    from show import ddp_output
    from test_sequence_api import api
    frame = ramp()
    write_fseq(os.path.join(fppd.media, "sequences", "Held.fseq"), [frame] * 600, step_ms=50)
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")
    write_processors(fppd, [proc("Brightness", start=1, count=CHANNELS, brightness=50, gamma=1.0)])
    want = per_channel(1, CHANNELS, lambda v: int(127.5 * v / 255 + 0.5))(frame)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        api(fppd, "/sequence/Held/start/0")
        latest(fppd, rx, lambda f: f == want, what="the dimmed frame")
        api(fppd, "/sequence/current/togglePause")
        time.sleep(1.0)
        since = time.monotonic()
        assert rx.wait_frames(10, since=since), "no frames while paused"
        held = {f for _, f in rx.snapshot(since=since)}
        api(fppd, "/sequence/current/stop")
    bad = [f for f in held if f != want]
    assert not bad, ("a paused frame was dimmed again: channel (want, got) "
                     f"{[(i + 1, want[i], bad[0][i]) for i in range(CHANNELS) if want[i] != bad[0][i]][:8]}")


CORRECTIONS = {
    "past the last channel": (proc("Set Value", start=8388600, count=100, value=1), "outside 1-",
                              proc("Set Value", start=1, count=60, value=80)),
    "Brightness left blank": (proc("Brightness", start=1, count=60, brightness=None, gamma=1.0),
                              "has no brightness value",
                              proc("Brightness", start=1, count=60, brightness=80, gamma=1.0)),
    "Fold from channel 0": (proc("Fold", source=0, count=30, node=0), "invalid start channel",
                            proc("Fold", source=1, count=30, node=0)),
}


@pytest.mark.parametrize("what", list(CORRECTIONS))
def test_a_corrected_processor_takes_its_warning_down(fppd, what):
    """A processor with a bad value raises a warning. The row is corrected and
    saved: its work reaches the wire, and the warning goes.

    Regression: 8f6dc40af3. Brightness and Fold raised theirs outside the list
    that a reload takes down, so they stayed up until fppd restarted. One for
    a processor past the last channel was on it."""
    bad, text, good = CORRECTIONS[what]

    def shown():
        return [w for w in fppd.get("/fppd/status").get("warnings", []) if text in w]

    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [bad, proc("Set Value", start=150, count=1, value=7)])
        latest(fppd, rx, lambda f: f[149] == 7, "the sequence")
        fppd.wait_for(shown, what=f"the warning {text!r}")
        time.sleep(1.1)  # the file's time has to change
        write_processors(fppd, [good, proc("Set Value", start=150, count=1, value=9)])
        latest(fppd, rx, lambda f: f[149] == 9 and f[:60] != ramp()[:60], "the corrected processors")
        fppd.wait_for(lambda: not shown(), timeout=6, what="the warning to go")
