"""Effects: ESEQ files and FSEQ sequences overlaid on the channel data.

A DDP receiver on this machine stands in for the controller, so each check
is made on what fppd actually sends: where an effect lands, what is under it,
and what is left when it stops.
"""

import os
import time
import urllib.error

import pytest

from ddp import DdpReceiver
from eseq import eseq_bytes, model_frames, solid, write_eseq
from fseq import solid_frames, unique_frames, write_fseq
from show import CHANNELS, ddp_output, install, playlist, status

# The effect model: 12 channels (four RGB pixels) from channel 11.
START = 11
SIZE = 12
MODEL = slice(START - 1, START - 1 + SIZE)


def outputs_only(fppd):
    """A DDP output and nothing to play: whatever reaches the receiver is the
    effect's doing."""
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")


def effect_start(fppd, name, start_channel=0, loop=True, bg=False):
    return fppd.command("Effect Start", name, start_channel, "true" if loop else "false",
                        "true" if bg else "false")


def refused(fppd, command, *args):
    """Send a command fppd is to answer with an error; returns what it said."""
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command(command, *args)
    assert e.value.code == 500, (e.value.code, e.value.body)
    return e.value.body


def running(fppd):
    return sorted(e["name"] for e in fppd.get("/fppd/effects").get("runningEffects", []))


def last(rx):
    return rx.last() or bytes(CHANNELS)


def wait_output(fppd, rx, predicate, what, timeout=10):
    """Wait until the latest frame on the wire satisfies `predicate`; return it."""
    def check():
        f = last(rx)
        return f if predicate(f) else None
    return fppd.wait_for(check, timeout=timeout, interval=0.05, what=what)


def dark_outside(frame, keep):
    return not any(b for i, b in enumerate(frame) if i not in keep)


def test_effect_draws_its_model_and_clears_when_stopped(fppd):
    # Also guards 71e42b825: GET /api/fppd/effects lists what is running.
    """A looping ESEQ effect with nothing else playing drives exactly its
    model's channels, frame after frame from the file, and stopping it
    leaves those channels dark rather than frozen on its last frame
    (70db8abe8, b23ad8b17)."""
    frames = model_frames(40, SIZE)
    write_eseq(fppd, "fx", frames, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        effect_start(fppd, "fx")
        wait_output(fppd, rx, lambda f: f[MODEL] in frames, "the effect on its model's channels")
        assert running(fppd) == ["fx"]

        # Over two seconds (40 frames of 50 ms, looping) the model shows a
        # run of different file frames, and nothing lands outside it.
        since = time.monotonic()
        time.sleep(2)
        seen = rx.snapshot(since)
        model = set(range(MODEL.start, MODEL.stop))
        assert all(dark_outside(f, model) for _, f in seen), \
            "the effect wrote outside its model's channels"
        shown = {f[MODEL] for _, f in seen}
        assert shown <= set(frames), "the model showed data that is not in the effect file"
        assert len(shown) >= 10, f"the effect is not advancing: {len(shown)} distinct frames in 2 s"

        fppd.command("Effect Stop", "fx")
        wait_output(fppd, rx, lambda f: not any(f), "the output to go dark after Effect Stop")
        assert running(fppd) == []


def test_stopping_one_of_two_effects_clears_only_its_channels(fppd):
    """Stopping one of two effects darkens its channels while the other
    keeps running.

    Played during a playlist's pause entry: a player with no playlist
    blanks every frame anyway, but during a pause (or a media-only entry)
    nothing redraws the channels, so only the stopped effect's clear range
    can darken them (70db8abe8).
    """
    a = solid(20, SIZE, 0xA1)
    b = solid(20, 6, 0xB2)
    write_eseq(fppd, "A", a, START)
    write_eseq(fppd, "B", b, 41)
    fppd.write("playlists/Wait.json", playlist(
        "Wait", [{"type": "pause", "enabled": 1, "playOnce": 0, "duration": 60}]))
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Wait", "false", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the pause entry")
        effect_start(fppd, "A")
        effect_start(fppd, "B")
        wait_output(fppd, rx, lambda f: f[MODEL] == a[0] and f[40:46] == b[0], "both effects")
        fppd.command("Effect Stop", "A")
        wait_output(fppd, rx, lambda f: not any(f[MODEL]) and f[40:46] == b[0],
                    "A's channels dark with B still running")
        time.sleep(0.5)
        assert last(rx)[40:46] == b[0] and not any(last(rx)[MODEL])


def test_start_channel_moves_the_effect(fppd):
    """Effect Start's start channel (1-based, like the file's) places the
    model there instead of where the file says (85567ae9a)."""
    frames = solid(20, SIZE, 0x5A)
    write_eseq(fppd, "fx", frames, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        effect_start(fppd, "fx", start_channel=31)
        moved = set(range(30, 30 + SIZE))
        frame = wait_output(fppd, rx, lambda f: f[30:30 + SIZE] == frames[0][:SIZE],
                            "the effect at channel 31")
        assert dark_outside(last(rx), moved), \
            f"the moved effect also drew elsewhere: {list(last(rx))}"


def test_effect_on_a_model_with_no_start_channel_starts_at_the_model(fppd):
    """Effect Start with a model and the start channel left empty (the
    command's default) draws the effect from the model's first channel; a
    start channel given with a model counts from 1 at the model's start.

    Regression: 23c204684 (#2041). An empty start channel was 0, and the
    model's start plus 0 put the effect one channel before the model.

    Also d0014305b: the Model argument itself (without it the effect
    starts at the given channel, not at the model)."""
    frames = solid(20, SIZE, 0x5A)
    write_eseq(fppd, "fx", frames, START)
    outputs_only(fppd)
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [{
        "Name": "M", "Type": "Channel", "StartChannel": 31, "ChannelCount": SIZE + 3,
        "ChannelCountPerNode": 3, "Orientation": "horizontal", "StartCorner": "TL",
        "StringCount": 1, "StrandsPerString": 1}]})
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Effect Start", "fx", "", "true", "false", "false", "M")
        at_model = set(range(30, 30 + SIZE))
        wait_output(fppd, rx, lambda f: any(f), "the effect on the wire")
        time.sleep(0.3)
        assert last(rx)[30:30 + SIZE] == frames[0] and dark_outside(last(rx), at_model), \
            f"the effect did not land on the model's channels 31-{30 + SIZE}: {list(last(rx)[:60])}"
        fppd.command("Effect Stop", "fx")
        wait_output(fppd, rx, lambda f: not any(f), "the output to go dark after Effect Stop")
        fppd.command("Effect Start", "fx", "4", "true", "false", "false", "M")
        moved = set(range(33, 33 + SIZE))
        wait_output(fppd, rx, lambda f: f[33:33 + SIZE] == frames[0],
                    "the effect at the model's fourth channel")
        assert dark_outside(last(rx), moved), list(last(rx)[:60])


def test_effect_that_does_not_loop_ends_by_itself(fppd):
    """A non-looping effect plays its frames once, then leaves the running
    list and the output dark (f2ab6fef1, 897084f16)."""
    frames = solid(20, SIZE, 0x33)  # one second
    write_eseq(fppd, "once", frames, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        effect_start(fppd, "once", loop=False)
        wait_output(fppd, rx, lambda f: f[MODEL] == frames[0], "the effect to show")
        fppd.wait_for(lambda: running(fppd) == [], timeout=10,
                      what="the one-shot effect to finish")
        wait_output(fppd, rx, lambda f: not any(f), "the output to go dark once it ended")


def test_effect_over_a_sequence(fppd):
    """An effect started while a sequence plays replaces the sequence on its
    model's channels only; once it stops, the sequence shows there again."""
    seq = solid_frames(600, CHANNELS, 0x10)  # 30 s
    fx = solid(20, SIZE, 0xC0)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, seq)
        write_eseq(fppd, "fx", fx, START)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        wait_output(fppd, rx, lambda f: f == seq[0], "the sequence on the wire")

        effect_start(fppd, "fx")
        frame = wait_output(fppd, rx, lambda f: f[MODEL] == fx[0], "the effect over the sequence")
        outside = frame[:MODEL.start] + frame[MODEL.stop:]
        assert set(outside) == {0x10}, "the effect disturbed channels outside its model"

        fppd.command("Effect Stop", "fx")
        wait_output(fppd, rx, lambda f: f == seq[0],
                    "the sequence to show on the model's channels again")
        assert status(fppd).get("status_name") == "playing"


def test_most_recently_started_effect_wins(fppd):
    """Two effects on the same channels: the one started last is drawn on
    top, whichever internal slot it landed in.

    Regression: 94a6af81f. Effects were drawn in slot order, so an effect
    restarted into a lower slot (freed by stopping it) was hidden under
    one started before it.
    """
    a = solid(20, SIZE, 0xAA)
    b = solid(20, SIZE, 0xBB)
    write_eseq(fppd, "A", a, START)
    write_eseq(fppd, "B", b, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        effect_start(fppd, "A")                        # slot 0
        effect_start(fppd, "B")                        # slot 1
        wait_output(fppd, rx, lambda f: f[MODEL] == b[0], "B, started last, on top")
        fppd.command("Effect Stop", "A")
        effect_start(fppd, "A")                        # slot 0 again, but newest
        wait_output(fppd, rx, lambda f: f[MODEL] == a[0], "A, restarted last, on top")
        # and it stays on top
        time.sleep(1)
        assert last(rx)[MODEL] == a[0], "the restarted effect fell back under the older one"


def test_stop_by_pattern_and_list(fppd):
    # Also guards 5138b0c02: the Effects Stop command stops everything.
    """Effect Stop takes a shell pattern or a comma-separated list of names,
    and stops only what matches.

    Regression: e6ed9c001, which added the patterns and lists (shown red
    against master with StopEffect back to one exact name: "snow_*" stopped
    nothing)."""
    for name in ("snow_a", "snow_b", "star"):
        write_eseq(fppd, name, solid(20, SIZE, 0x44), START)
    outputs_only(fppd)
    fppd.start()
    for name in ("snow_a", "snow_b", "star"):
        effect_start(fppd, name)
    assert running(fppd) == ["snow_a", "snow_b", "star"]

    fppd.command("Effect Stop", "snow_*")
    assert running(fppd) == ["star"]

    for name in ("snow_a", "snow_b"):
        effect_start(fppd, name)
    fppd.command("Effect Stop", "star,snow_b")
    assert running(fppd) == ["snow_a"]

    fppd.command("Effects Stop")
    assert running(fppd) == []


def test_effect_start_if_not_running(fppd):
    """Effect Start with "If Not Running" leaves a running copy of that effect
    alone and says so; a different effect still starts, and without the
    option a second copy runs.

    Regression: 36a43a419, which added the option to .eseq effects (the FSEQ
    one is test_fseq_effect_start_options)."""
    write_eseq(fppd, "fx", model_frames(40, SIZE), START)
    write_eseq(fppd, "other", model_frames(40, SIZE, seed=1), START)
    outputs_only(fppd)
    fppd.start()

    def start(name, if_not_running):
        return fppd.command("Effect Start", name, 0, "true", "false", if_not_running)

    assert "NOT Started" not in str(start("fx", "true")), "nothing was running, so it should start"
    assert running(fppd) == ["fx"]
    assert "Effect NOT Started" in str(start("fx", "true"))
    assert running(fppd) == ["fx"], "If Not Running started a second copy"
    start("other", "true")
    assert running(fppd) == ["fx", "other"], "If Not Running refused a different effect"
    start("fx", "false")
    assert running(fppd) == ["fx", "fx", "other"], "a plain second start should run a second copy"


def test_fseq_effect_start_options(fppd):
    """FSEQ Effect Start runs a sequence as an effect. Started twice it runs
    twice; "If Not Running" refuses the second start, and "Restart If
    Running" jumps the running one back to its first frame instead of
    starting another (e0555f1d8). If Not Running is 1c7641851."""
    frames = unique_frames(60, CHANNELS)  # 3 s
    write_fseq(os.path.join(fppd.media, "sequences", "Glow.fseq"), frames, step_ms=50)
    outputs_only(fppd)
    lookup = {f: i for i, f in enumerate(frames)}

    def fseq_effect(*opts):
        # name, loop, bg, ifNotRunning, restartIfRunning
        return fppd.command("FSEQ Effect Start", "Glow", "false", "false", *opts)

    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fseq_effect("false", "false")
        wait_output(fppd, rx, lambda f: f in lookup, "the sequence running as an effect")

        fseq_effect("true", "false")
        assert running(fppd) == ["Glow"], "If Not Running started a second copy"

        # Let it get past halfway, then restart it in place.
        wait_output(fppd, rx, lambda f: lookup.get(f, 0) >= 35, "the effect to pass frame 35")
        fseq_effect("false", "true")
        assert running(fppd) == ["Glow"], "Restart If Running started a second copy"
        wait_output(fppd, rx, lambda f: 0 <= lookup.get(f, 99) < 20,
                    "the effect to jump back to its start", timeout=3)
        # Restarted at about 1.8 s in, it now ends about 3 s later -- past
        # when the first start alone would have ended.
        time.sleep(2)
        assert running(fppd) == ["Glow"], "the restarted effect ended on the old schedule"

        fppd.command("FSEQ Effect Stop", "Glow")
        fseq_effect("false", "false")
        fseq_effect("false", "false")
        assert running(fppd) == ["Glow", "Glow"], "a plain second start should run a second copy"


def test_background_effect_starts_with_fppd(fppd):
    """effects/background.eseq starts, looping, when fppd does (94a01b729)."""
    frames = solid(20, SIZE, 0x66)
    write_eseq(fppd, "background", frames, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        assert running(fppd) == ["background"]
        wait_output(fppd, rx, lambda f: f[MODEL] == frames[0], "the background effect")
        time.sleep(1.5)  # longer than the file: it loops
        assert running(fppd) == ["background"]


@pytest.mark.parametrize("mine, starts", [
    (["background_box1"], "background_box1"),
    (["background-box1"], "background-box1"),
    (["background_box1", "background-box1"], "background-box1"),
    ([], "background"),
], ids=["underscore", "hyphen", "both", "none_of_its_own"])
def test_a_remote_starts_its_own_background_effect(fppd, mine, starts):
    """A remote named box1 starts background_box1.eseq or background-box1.eseq
    in place of background.eseq: either separator works, as it does for a
    remote's own sequences, and the hyphen first if both are there. With no
    file of its own it starts background.eseq.

    Regression, with the hyphen: acbf8103b7 (fpp#3390). The file was found,
    but the name with the underscore was started: with both files that one
    ran, and with only the hyphen one no background effect ran at all."""
    write_eseq(fppd, "background", solid(20, SIZE, 0x11), START)
    for name in mine:
        write_eseq(fppd, name, solid(20, SIZE, 0x66), START)
    outputs_only(fppd)
    fppd.settings(fppMode="remote", HostName="box1")
    fppd.start()
    assert running(fppd) == [starts]


def test_pause_background_effects_while_a_sequence_plays(fppd):
    """With pauseBackgroundEffects set, an effect started as a background
    effect is not drawn while a sequence plays; a foreground one still is."""
    seq = solid_frames(600, CHANNELS, 0x10)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, seq)
        write_eseq(fppd, "bg", solid(20, SIZE, 0xB0), START)
        write_eseq(fppd, "fg", solid(20, 3, 0xF0), 41)
        fppd.settings(pauseBackgroundEffects="1")
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        effect_start(fppd, "bg", bg=True)
        effect_start(fppd, "fg")
        wait_output(fppd, rx, lambda f: f[40:43] == b"\xf0" * 3, "the foreground effect")
        time.sleep(0.5)
        assert last(rx)[MODEL] == seq[0][MODEL], "a background effect drew over the sequence"
        assert sorted(running(fppd)) == ["bg", "fg"]


def test_pause_background_effects_changed_while_they_run(fppd):
    """pauseBackgroundEffects can be turned on and off while a background
    effect runs over a sequence: the effect stops drawing and starts again.

    Regression: 2fefcdaaf, under TSan. The settings listener wrote the flag,
    a plain volatile int, while the output thread read it every frame.
    Proved by reverting it on 0ec85d6ae, since its parent has other races.
    (test_bridge_inputs catches the same commit's m_dataProcessed half.)
    """
    seq = solid_frames(600, CHANNELS, 0x10)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, seq)
        write_eseq(fppd, "bg", solid(20, SIZE, 0xB0), START)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        effect_start(fppd, "bg", bg=True)
        wait_output(fppd, rx, lambda f: f[MODEL] == b"\xb0" * SIZE, "the background effect")
        for _ in range(3):
            fppd.settings(pauseBackgroundEffects="1")
            wait_output(fppd, rx, lambda f: f[MODEL] == seq[0][MODEL], "the effect to pause")
            fppd.settings(pauseBackgroundEffects="0")
            wait_output(fppd, rx, lambda f: f[MODEL] == b"\xb0" * SIZE, "the effect to resume")


def bad_eseqs():
    good = eseq_bytes(solid(4, SIZE, 0x77), START)
    return {
        # 0d52af91c: a zero channel count divided by zero opening the file.
        # That traps on x86 and 32-bit ARM; aarch64 division by zero yields
        # 0, so on a Pi 5 this case passes either way.
        "zero channel count": b"ESEQ" + bytes([1, 0, 0, 0]) + bytes(4) + (11).to_bytes(4, "little") + bytes(4),
        "header only": good[:20],
        "cut inside the header": good[:12],
        # 768207cba: a model past the end of channel space; its clear range
        # zeroed memory past the channel buffer when the effect ended
        "model past the end of channel space": eseq_bytes(solid(4, SIZE, 0x77), 0x7FFFFFF0),
        "not an effect file": b"hello, world\n" * 4,
        "empty": b"",
    }


@pytest.mark.parametrize("what", list(bad_eseqs()))
def test_bad_effect_file_is_refused_or_survived(fppd, what):
    """A broken ESEQ file, started looping and then once through, neither
    takes fppd down nor leaves it unable to run a good effect afterwards.
    (Regressions: 0d52af91c, 768207cba.)"""
    write_eseq_raw = bad_eseqs()[what]
    fppd.write("effects/bad.eseq", write_eseq_raw)
    good = solid(20, SIZE, 0x77)
    write_eseq(fppd, "good", good, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        for loop in (False, True):
            try:
                effect_start(fppd, "bad", loop=loop)
            except urllib.error.HTTPError as e:
                assert e.code == 500 and "Effect could not be started: bad" in e.body, (e.code, e.body)
        time.sleep(1)
        fppd.command("Effect Stop", "bad")
        time.sleep(0.3)
        effect_start(fppd, "good")
        wait_output(fppd, rx, lambda f: f[MODEL] == good[0], "a good effect after the bad one")
        fppd.command("Effects Stop")
        wait_output(fppd, rx, lambda f: not any(f), "the output to go dark")


def test_fseq_effect_starts_refused_at_the_limit_dont_leak_the_file(fppd):
    """With the most effects fppd will run (100) already running, every
    further FSEQ Effect Start is refused -- and leaves nothing open behind
    it: fppd holds the same number of descriptors on the sequence after
    fifty refused starts as before them.

    Regression: f39edf939. StartEffect owns the FSEQFile it is handed, but
    its "maximum number of effects already running" return didn't delete
    it, so each refused start leaked the file, its descriptor and its
    buffers -- and a caller retrying at the ceiling leaked one per try."""
    write_fseq(os.path.join(fppd.media, "sequences", "Glow.fseq"),
               unique_frames(20, CHANNELS), step_ms=50)
    outputs_only(fppd)
    fppd.start()

    def open_on_glow():
        fd_dir = f"/proc/{fppd.proc.pid}/fd"
        n = 0
        for fd in os.listdir(fd_dir):
            try:
                n += os.readlink(os.path.join(fd_dir, fd)).endswith("/Glow.fseq")
            except OSError:
                pass
        return n

    for _ in range(100):
        fppd.command("FSEQ Effect Start", "Glow", "true", "false", "false", "false")
    fppd.wait_for(lambda: len(running(fppd)) == 100, timeout=20, what="100 effects running")
    before = open_on_glow()
    assert before >= 100, f"only {before} descriptors on the sequence with 100 effects running"

    for _ in range(50):
        assert refused(fppd, "FSEQ Effect Start", "Glow", "true", "false", "false", "false") == \
            "Effect could not be started: Glow"
    time.sleep(0.5)
    # The starts reached the limit check (not an earlier refusal).
    assert fppd.log().count("maximum number of effects already running") >= 50
    assert len(running(fppd)) == 100
    assert open_on_glow() == before, \
        f"{open_on_glow() - before} descriptors on the sequence leaked by 50 refused starts"


# --- frame rate --------------------------------------------------------------
#
# Regression: 6019acbe3. An effect stepped one file frame per output frame, and
# the output runs at the playing sequence's rate (or, with no sequence, at
# the first effect's), so an effect at any other rate played at that one: a
# 50 ms effect over a 25 ms sequence ran twice as fast, a 25 ms one over a
# 50 ms sequence half as fast.

def rate_effect(fppd, name, count, step_ms):
    """An FSEQ effect on MODEL only whose frames name themselves there.
    Returns {model bytes: frame index}."""
    frames = unique_frames(count, CHANNELS)
    write_fseq(os.path.join(fppd.media, "sequences", f"{name}.fseq"), frames,
               step_ms=step_ms, sparse=[(MODEL.start, SIZE)])
    lookup = {f[MODEL]: i for i, f in enumerate(frames)}
    assert len(lookup) == count
    return lookup


def play_once(fppd, rx, name, lookup, timeout=15):
    """Start `name` once through and return [(time, frame index)] of every
    packet that showed one of its frames, after it has ended."""
    since = time.monotonic()
    fppd.command("FSEQ Effect Start", name, "false", "false", "false", "false")
    fppd.wait_for(lambda: name not in running(fppd), timeout=timeout,
                  what=f"{name} to play through and end")
    time.sleep(0.2)
    return [(t, lookup[f[MODEL]]) for t, f in rx.snapshot(since) if f[MODEL] in lookup]


def assert_plays_at(shown, count, step_ms, min_distinct):
    # A slower output skips frames, so time the first and last ones shown.
    t0, i0 = shown[0]
    t1, i1 = shown[-1]
    assert i0 <= 1 and i1 >= count - 2, f"the effect ran frames {i0}..{i1} of 0..{count - 1}"
    want = (i1 - i0) * step_ms / 1000
    took = t1 - t0
    assert abs(took - want) < 0.35, \
        f"frames {i0}..{i1} at {step_ms} ms should take {want:.2f} s on the wire, took {took:.2f} s"
    distinct = len({i for _, i in shown})
    assert distinct >= min_distinct, f"only {distinct} of {count} frames reached the wire"


@pytest.mark.parametrize("seq_ms,fx_ms", [(25, 50), (50, 25)])
def test_effect_plays_at_its_own_rate_over_a_sequence(fppd, seq_ms, fx_ms):
    """An FSEQ effect over a sequence with a different frame rate plays at
    its own rate: two seconds of effect take two seconds on the wire. When
    the sequence is the faster one every effect frame is shown."""
    seq = solid_frames(30000 // seq_ms, CHANNELS, 0x10)  # 30 s
    count = 2000 // fx_ms
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, seq, step_ms=seq_ms)
        lookup = rate_effect(fppd, "Fx", count, fx_ms)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        wait_output(fppd, rx, lambda f: f == seq[0], "the sequence on the wire")
        shown = play_once(fppd, rx, "Fx", lookup)
        assert_plays_at(shown, count, fx_ms, count - 2 if seq_ms < fx_ms else count // 3)
        assert status(fppd).get("status_name") == "playing"


def test_effects_at_two_rates_with_no_sequence(fppd):
    """With nothing playing, a 25 ms effect started while a 50 ms one runs
    plays at 25 ms, and the output speeds up to show all of its frames."""
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        slow = solid(20, 6, 0x5E)
        write_eseq(fppd, "slow", slow, 101)  # ESEQ: always 50 ms
        lookup = rate_effect(fppd, "Fast", 80, 25)
        fppd.start()
        effect_start(fppd, "slow")
        wait_output(fppd, rx, lambda f: f[100:106] == slow[0], "the 50 ms effect")
        shown = play_once(fppd, rx, "Fast", lookup)
        assert_plays_at(shown, 80, 25, 76)


def test_effect_at_the_sequence_rate_shows_each_frame_once(fppd):
    """An effect at the same rate as the sequence under it shows each of
    its frames in one output frame, in order: none twice, none skipped,
    though the output wakes a little early or late every frame."""
    seq = solid_frames(600, CHANNELS, 0x10)
    count = 60
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, seq, step_ms=50)
        lookup = rate_effect(fppd, "Fx", count, 50)
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        wait_output(fppd, rx, lambda f: f == seq[0], "the sequence on the wire")
        shown = [i for _, i in play_once(fppd, rx, "Fx", lookup)]
        repeats = len(shown) - len(set(shown))
        skipped = sorted(set(range(count)) - set(shown))
        assert shown == sorted(shown), f"frames out of order: {shown}"
        # The receiver can lose a packet now and then; fppd must not.
        assert repeats <= 1 and len(skipped) <= 1, \
            f"{repeats} frames shown twice, skipped {skipped}: {shown}"


def test_starting_an_effect_logs_no_range_warning(fppd):
    """Starting an effect logs nothing about the file lacking channels: an
    ESEQ holds only its model's channels, and nothing asks it for more.

    Regression: 21d49e6af. Effects never prepare a read, so the first frame
    asked for channel 1 up to the file's last channel, which a model's file
    never covers: every effect start logged "Requested output range outside
    read ranges" (~310 lines in one show night from a button re-triggering
    an effect). a2813a852 later reworded the warning; both are checked."""
    frames = model_frames(20, SIZE)
    write_eseq(fppd, "fx", frames, START)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        for _ in range(3):
            effect_start(fppd, "fx")
            # The control: the effect is on its model's channels.
            wait_output(fppd, rx, lambda f: f[MODEL] in frames, "the effect on its model's channels")
            fppd.command("Effect Stop", "fx")
            fppd.wait_for(lambda: running(fppd) == [], timeout=10, what="the effect to stop")
    warned = [l for l in fppd.log().splitlines()
              if "outside read ranges" in l or "does not contain all output channels" in l]
    assert not warned, f"{len(warned)} range warnings from starting an effect: {warned[:3]}"


@pytest.mark.parametrize("command, args", [("Effect Start", ["0", "false", "false"]),
                                           ("FSEQ Effect Start", ["false", "false"])],
                         ids=["eseq", "fseq"])
def test_starting_a_missing_effect_is_an_error(fppd, command, args):
    """Effect Start and FSEQ Effect Start of a file that does not exist answer
    with an error naming it, log it, raise a warning and leave no running
    effects.

    Regression: 755f734c1. Both ignored the failure and answered "Effect
    Started", so the Effects page, a script or a recurring task was told an
    effect was running that never was.
    """
    outputs_only(fppd)
    fppd.start()
    assert refused(fppd, command, "does-not-exist", *args) == "Effect could not be started: does-not-exist"
    assert running(fppd) == []
    assert "Unable to open effect: " in fppd.log()
    assert any("cannot open" in w and "does-not-exist" in w for w in status(fppd).get("warnings", []))


def test_starting_an_eseq_with_no_model_range_is_refused(fppd):
    """An .eseq file with no model range is refused with a warning."""
    # A regular V2 fseq (no sparse ranges) named as .eseq.
    frames = solid_frames(20, CHANNELS, 0x11)
    write_fseq(os.path.join(fppd.media, "effects", "norange.eseq"), frames, step_ms=50)
    outputs_only(fppd)
    fppd.start()
    assert refused(fppd, "Effect Start", "norange", "0", "false", "false") == \
        "Effect could not be started: norange"
    time.sleep(0.5)
    assert "norange" not in running(fppd)
    assert any("no model range" in w for w in fppd.get("/fppd/status").get("warnings", []))


@pytest.mark.parametrize("command", ["Effect Start", "FSEQ Effect Start"])
def test_the_background_argument_says_what_it_does(fppd, command):
    """The Background argument of the effect commands carries help text,
    which the command editor shows as its tooltip.

    Regression: 3a1040d40. It had a label only, and nothing said that a
    background effect keeps running underneath a playlist.
    """
    fppd.start()
    described = {c["name"]: c for c in fppd.get("/commands")}[command]
    background = {a["description"]: a for a in described["args"]}["Background"]
    assert "underneath a playlist" in background.get("help", ""), background
