"""Overlay model details around a model's node numbers and its parent."""

import json
import time

import pytest

from ddp import DdpReceiver
from framebuffer import FakeFb
from test_fbdev import MODEL, fb_model
from test_overlay_model_reload import post_models
from test_overlays import CHANNELS, WIDTH, effect, fill, keeps_sending, matrix, setup, submodel, wait_output


def test_a_submodel_is_drawn_again_when_its_parent_changes(fppd):
    """A submodel stays on top of its parent when the parent is filled
    again: the parent's new fill covers the whole model, and the submodel's
    rectangle is drawn over it once more.

    Regression: 076ecd011. The submodel redrew only when its own buffer was
    dirty, so a parent change painted over it and it stayed gone."""
    setup(fppd, [matrix(), submodel("S", "M", 0, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", [0, 0, 50])
        wait_output(fppd, rx, lambda f: f[15:18] == bytes([0, 0, 50]), "the parent to fill")
        fill(fppd, "S", [200, 0, 0])
        wait_output(fppd, rx, lambda f: f[:6] == bytes([200, 0, 0] * 2), "the submodel to draw")
        fill(fppd, "M", [0, 0, 60])
        wait_output(fppd, rx, lambda f: f[15:18] == bytes([0, 0, 60]), "the parent to fill again")
        keeps_sending(rx)
        assert rx.last()[:6] == bytes([200, 0, 0] * 2), \
            f"the submodel was painted over by its parent: {rx.last()[:6].hex()}"


@pytest.mark.parametrize("order", [["Left"], ["Left", "Right"], ["Right", "Left"], ["Left", "Right", "Low"]],
                         ids=["one submodel", "two", "two, right one first", "three"])
@pytest.mark.parametrize("anew", ["a fill", "a clear"])
def test_all_submodels_are_drawn_again_when_their_parent_changes(fppd, order, anew):
    """Submodels that don't touch each other are lit in `order` over a parent,
    which is then filled or cleared: all of them stay on top of it.

    Regression: ec65ba0bfa. Drawing the first one marked the parent as clean, so
    the others were not drawn again."""
    at = {"Left": (0, 0), "Right": (4, 0), "Low": (0, 2)}
    colour = {"Left": (200, 0, 0), "Right": (0, 200, 0), "Low": (0, 200, 200)}

    def picture(parent):
        out = bytearray(bytes(parent) * (CHANNELS // 3))
        for name in order:
            x, y = at[name]
            out[(y * WIDTH + x) * 3:(y * WIDTH + x + 2) * 3] = bytes(colour[name] * 2)
        return bytes(out)

    setup(fppd, [matrix()] + [submodel(name, "M", *at[name], 2, 1) for name in at])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 50))
        for name in order:
            fill(fppd, name, colour[name])
        wait_output(fppd, rx, lambda f: f == picture((0, 0, 50)), "the submodels over the parent")
        new = (0, 0, 60) if anew == "a fill" else (0, 0, 0)
        if anew == "a fill":
            fill(fppd, "M", new)
        else:
            fppd.command("Overlay Model Clear", "M")
        wait_output(fppd, rx, lambda f: f[-3:] == bytes(new), "the parent's new picture")
        keeps_sending(rx)
        got = rx.last()
        gone = [n for n in order if got[(at[n][1] * WIDTH + at[n][0]) * 3:][:3] != bytes(colour[n])]
        assert not gone, f"painted over by the parent: {gone}, still there: {[n for n in order if n not in gone]}"
        assert got == picture(new)


def test_submodels_stay_on_a_parent_that_runs_an_effect(fppd):
    """Blink runs on the parent of two lit submodels: both stay on top of it.

    Regression: ec65ba0bfa. The second one was gone from the effect's first
    frame on."""
    red, green = (200, 0, 0), (0, 200, 0)
    setup(fppd, [matrix(), submodel("Left", "M", 0, 0, 2, 1), submodel("Right", "M", 4, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 50))
        fill(fppd, "Left", red)
        fill(fppd, "Right", green)
        wait_output(fppd, rx, lambda f: f[12:15] == bytes(green), "the submodels")
        effect(fppd, "M", "Blink", Speed="200", Intensity="50", Color1="#00003C", Color2="#000046")
        wait_output(fppd, rx, lambda f: f[-1] in (60, 70), "the effect")
        since = time.monotonic()
        assert rx.wait_frames(40, since=since), "output stopped"
        frames = [f for _, f in rx.snapshot(since)]
    assert {f[-1] for f in frames} == {60, 70}, "the effect stands still"
    # The effect draws on its own thread, so a frame can catch it at work
    gone = {n: sum(f[at:at + 6] != bytes(c * 2) for f in frames)
            for n, at, c in (("Left", 0, red), ("Right", 12, green))}
    assert max(gone.values()) <= len(frames) // 10, f"missing in this many of {len(frames)} frames: {gone}"


@pytest.mark.parametrize("last", ["First", "Second"])
def test_the_submodel_drawn_last_stays_on_top_when_the_parent_changes(fppd, last):
    """Two submodels on the same pixels, First enabled before Second, and
    `last` filled again last, so that it is on top. The parent is filled anew:
    the same one is still on top.

    Regression: ec65ba0bfa. Only First was drawn again."""
    colour = {"First": (200, 0, 0), "Second": (0, 200, 0)}
    setup(fppd, [matrix(), submodel("First", "M", 0, 0, 2, 1), submodel("Second", "M", 0, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 50))
        for name in ("First", "Second") + ((last,) if last == "First" else ()):
            fill(fppd, name, colour[name])
            wait_output(fppd, rx, lambda f: f[:6] == bytes(colour[name] * 2), f"{name} on top")
        for blue in (60, 70):
            fill(fppd, "M", (0, 0, blue))
            wait_output(fppd, rx, lambda f: f[-1] == blue, "the parent's new fill")
            keeps_sending(rx)
            assert rx.last()[:6] == bytes(colour[last] * 2), f"{last} is no longer on top"


@pytest.mark.parametrize("anew", ["Middle", "M"])
def test_a_submodel_of_a_submodel_stays_when_what_is_below_is_filled_anew(fppd, anew):
    """Inner lies on Middle, which lies on model M. Middle, or M, is filled
    anew: what lies above is still on top of it.

    Regression: ec65ba0bfa. Middle, drawn first, was clean when Inner looked
    whether it had changed."""
    red = (200, 0, 0)
    setup(fppd, [matrix(), submodel("Middle", "M", 0, 0, 4, 1), submodel("Inner", "Middle", 1, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 50))
        fill(fppd, "Middle", (0, 50, 0))
        fill(fppd, "Inner", red)
        wait_output(fppd, rx, lambda f: f[:12] == bytes((0, 50, 0) + red * 2 + (0, 50, 0)), "all three")
        middle = (0, 60, 0) if anew == "Middle" else (0, 50, 0)
        rest = (0, 0, 50) if anew == "Middle" else (0, 60, 0)
        fill(fppd, anew, (0, 60, 0))
        at = 0 if anew == "Middle" else 12
        wait_output(fppd, rx, lambda f: f[at:at + 3] == bytes((0, 60, 0)), "the new fill")
        keeps_sending(rx)
        assert rx.last()[:15] == bytes(middle + red * 2 + middle + rest), "a submodel is gone"


@pytest.mark.parametrize("order", [("Inner", "Middle", "Right"), ("Middle", "Inner", "Right"),
                                   ("Right", "Inner", "Middle", "Right"), ("Right", "Middle", "Inner")],
                         ids=" then ".join)
def test_a_model_and_a_submodel_with_its_own_are_filled_at_once(fppd, order):
    """Middle and Right lie side by side on model M, and Inner lies on Middle.
    They are lit in `order`, one frame after the other. Then one command
    fills M and Middle: Inner and Right are still on top.

    Regression: c991806c2f. Drawing Inner drew Middle too and marked M as clean
    before Right had looked whether it had changed, so Right was gone."""
    colour = {"Middle": (0, 50, 0), "Inner": (200, 0, 0), "Right": (0, 0, 200)}
    at = {"Middle": 0, "Inner": 3, "Right": 18}
    setup(fppd, [matrix(), submodel("Middle", "M", 0, 0, 4, 1), submodel("Inner", "Middle", 1, 0, 2, 1),
                 submodel("Right", "M", 6, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 50))
        for name in order:
            fill(fppd, name, colour[name])
            wait_output(fppd, rx, lambda f: f[at[name]:at[name] + 3] == bytes(colour[name]), name)
            rx.wait_frames(3, since=time.monotonic())
        fppd.command("Overlay Model Fill", "M,Middle", "Enabled", "#003C00")
        wait_output(fppd, rx, lambda f: f[-3:] == bytes((0, 60, 0)), "the new fill")
        keeps_sending(rx)
        new, row = (0, 60, 0), rx.last()[:27]
        assert row == bytes(new + colour["Inner"] * 2 + new * 3 + colour["Right"] * 2 + new)


def many_submodels(start=1):
    """A model M with 100 submodels on the same pixels, which take a good part
    of a frame to draw."""
    return [matrix(start=start, width=128, height=128)] + [submodel(f"S{i}", "M", 60, 0, 60, 120) for i in range(100)]


def test_a_submodel_stays_when_its_parent_changes_while_others_are_drawn(fppd):
    """N, with the submodel On N, is filled while the many submodels of model M
    are drawn: On N is still there, every time.

    Regression: c991806c2f. On N had been looked at already, and N was clean once
    it was drawn, so its fill covered the submodel for good."""
    setup(fppd, many_submodels(start=151) + [matrix("N"), submodel("On N", "N", 0, 0, 2, 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "On N", (200, 0, 0))
        for i in range(100):
            fill(fppd, f"S{i}", (200, 0, 0))
        for i in range(40):
            # The first time makes them the ones drawn last, so that On N is
            # looked at before them the second time
            for blue in (100, 200):
                fill(fppd, "M", (0, 0, blue))
                if blue == 100:
                    rx.wait_frames(3, since=time.monotonic())
            time.sleep(0.003 * (i % 9))  # another moment of the frame each time
            fill(fppd, "N", (0, 0, 101 + i))
            wait_output(fppd, rx, lambda f: f[-1] == 101 + i, "the fill")
            wait_output(fppd, rx, lambda f: f[:6] == bytes((200, 0, 0) * 2), f"the submodel in round {i}", timeout=2)


def test_a_model_cleared_and_turned_off_under_its_submodels_goes_dark(fppd):
    """During a playlist's pause, a filled model with many lit submodels is
    cleared and then disabled, again and again: its fill is gone every time.
    With the fault it stayed after about one round in five.

    Regression: c991806c2f. The model was marked as clean once the first
    submodel was drawn, long before it went out. Disabling takes a clean
    model for one that has gone out, so the clear was lost."""
    setup(fppd, many_submodels())
    fppd.write("playlists/Pause.json", {"name": "Pause", "repeat": 0, "loopCount": 0, "leadIn": [], "leadOut": [],
                                        "mainPlaylist": [{"type": "pause", "enabled": 1, "playOnce": 0,
                                                          "duration": 600}]})
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        # With no playlist the channels are blanked before every frame
        fppd.command("Start Playlist", "Pause", "false", "false")
        fppd.wait_for(lambda: fppd.get("/fppd/status")["status_name"] == "playing", what="the playlist")
        for i in range(100):
            fill(fppd, f"S{i}", (200, 0, 0))
        for i in range(40):
            fill(fppd, "M", (0, 0, 200))
            wait_output(fppd, rx, lambda f: f[:3] == bytes((0, 0, 200)), "the fill")
            time.sleep(0.003 * (i % 9))  # another moment of the frame each time
            fppd.command("Overlay Model Clear", "M")
            fppd.command("Overlay Model State", "M", "Disabled")
            wait_output(fppd, rx, lambda f: not any(f[:3]), f"the fill to be gone in round {i}", timeout=2)


def test_submodels_of_a_framebuffer_are_all_on_the_display(fppd):
    """Two submodels lie on a framebuffer model, which is filled anew: the
    display shows both on top of the new fill.

    Regression: ec65ba0bfa. The second one was missing on the display."""
    fb = FakeFb(fppd)
    fb_model(fppd)
    with open(f"{fppd.media}/config/model-overlays.json") as f:
        models = json.load(f)
    models["models"] += [submodel("Left", MODEL, 0, 0, 8, 8), submodel("Right", MODEL, 16, 0, 8, 8)]
    fppd.write("config/model-overlays.json", models)
    fb.start()

    def shown():
        px = fb.pixels() if fb.mode() else [[()] * 64] * 32
        return px[1][1], px[1][17], px[20][40]

    red, green = (200, 0, 0), (0, 200, 0)
    fill(fppd, MODEL, (0, 0, 50))
    fill(fppd, "Left", red)
    fill(fppd, "Right", green)
    fppd.wait_for(lambda: shown() == (red, green, (0, 0, 50)), what="the submodels on the display")
    fill(fppd, MODEL, (0, 0, 60))
    fppd.wait_for(lambda: shown()[2] == (0, 0, 60), what="the new fill on the display")
    fppd.wait_for(lambda: shown() == (red, green, (0, 0, 60)), timeout=3, what="both submodels on the new fill")


@pytest.mark.parametrize("parent_filled", [False, True], ids=["alone", "and filled"])
def test_a_framebuffer_added_after_its_submodel_was_lit_shows_it(fppd, parent_filled):
    """A submodel is filled while the framebuffer it lies on is not defined
    yet. The framebuffer is added, without a restart: the display shows the
    submodel, and the framebuffer's own fill around it.

    Regression: c991806c2f. The framebuffer was not active, as nothing had told
    it of the submodel, so it was never drawn."""
    fb = FakeFb(fppd)
    fb_model(fppd)
    path, left = "config/model-overlays.json", submodel("Left", MODEL, 0, 0, 8, 8)
    with open(f"{fppd.media}/{path}") as f:
        screen = json.load(f)["models"]
    fppd.write(path, {"autoCreate": False, "models": [left]})
    fb.start()
    fill(fppd, "Left", (200, 0, 0))
    post_models(fppd, screen + [left])
    if parent_filled:
        fill(fppd, MODEL, (0, 0, 60))
    want = (200, 0, 0), (0, 0, 60) if parent_filled else (0, 0, 0)
    fppd.wait_for(lambda: fb.mode() and (fb.pixels()[1][1], fb.pixels()[20][40]) == want, timeout=5,
                  what="the submodel on the display")


def test_a_custom_model_node_number_of_more_than_ten_characters_is_ignored(fppd):
    """A node number written with eleven digits draws nothing, rather than
    whatever node its low 32 bits make it.

    Regression: d77b6caf3. The text was converted unchecked: 42949672961 is
    10 * 2^32 + 1, so it drew as node 1."""
    custom = {"Name": "C", "Type": "Channel", "StartChannel": 1, "ChannelCount": 6,
              "ChannelCountPerNode": 3, "Orientation": "custom", "StartCorner": "TL",
              "StringCount": 1, "StrandsPerString": 1, "data": "2,42949672961"}
    setup(fppd, [custom])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "C", [0, 0, 55])
        wait_output(fppd, rx, lambda f: f[3:6] == bytes([0, 0, 55]), "node 2 to fill")
        keeps_sending(rx)
        assert rx.last()[:3] == bytes(3), \
            f"the eleven-digit node number drew as node 1: {rx.last()[:6].hex()}"

