"""The way overlay effects move and end: bars and text in each direction, a
fade on a model that stays on, a missing picture, and commands naming models
that are not there."""

import time
import urllib.error

import pytest

from ddp import DdpReceiver
from test_overlays import effect, fill, matrix, put, raw_data, setup, submodel, wait_output
from test_text_effect import H, W, ink_box, settled, start, text

RED, BLUE = (255, 0, 0), (0, 0, 255)


@pytest.mark.parametrize("direction", ["Up", "Down", "Left", "Right"])
def test_bars_move_the_way_they_are_told(fppd, direction):
    """The Bars effect: bars right across the model, moving in the direction
    chosen and only that, through the model once per iteration, and then the
    model is dark."""
    size = 12
    setup(fppd, [matrix(width=size, height=size)], channels=size * size * 3)
    with DdpReceiver(size * size * 3) as rx:
        fppd.start()
        since = time.monotonic()
        effect(fppd, "M", "Bars", Direction=direction, time="3000", iterations="1", colorRep="1", colors="2",
               Color1="#FF0000", Color2="#0000FF")
        fppd.wait_for(lambda: not fppd.get("/overlays/model/M").get("effectRunning"), timeout=20, what="the end")
        wait_output(fppd, rx, lambda f: not any(f), "the model to go dark")
        frames = [f for _, f in rx.snapshot(since)]
    edges = []
    for f in frames:
        if not any(f):
            continue
        px = [[tuple(f[(y * size + x) * 3:][:3]) for x in range(size)] for y in range(size)]
        lines = px if direction in ("Up", "Down") else [list(c) for c in zip(*px)]
        if any(len(set(line)) != 1 for line in lines):
            continue  # a frame sent while the next was drawn; counted below
        colours = [line[0] for line in lines]
        assert set(colours) == {RED, BLUE}, colours
        at = [i for i in range(size) if colours[i] == BLUE and colours[i - 1] == RED]
        assert len(at) == 1, f"not one bar of each colour: {colours}"
        edges.append(at[0])
    assert len(edges) >= 20, f"only {len(edges)} whole frames of bars in {len(frames)}"
    sign = 1 if direction in ("Down", "Right") else -1
    steps = [sign * (b - a) % size for a, b in zip(edges, edges[1:])]
    assert all(s <= size // 2 for s in steps), f"the bars went back: {edges}"
    assert size - 2 <= sum(steps) <= size + 1, f"the bars went {sum(steps)} of {size} lines: {edges}"


@pytest.mark.parametrize("direction", ["Left to Right", "Top to Bottom", "Bottom to Top"])
def test_text_scrolls_the_way_it_is_told(fppd, direction):
    """Text scrolling in each direction comes in at the edge it starts from,
    moves only that way, and is gone past the other edge at the end."""
    font = start(fppd)
    with DdpReceiver(W * H * 3) as rx:
        since = time.monotonic()
        text(fppd, font, "HI", colors=((255, 255, 255),), position=direction, scroll="25")
        fppd.wait_for(lambda: any(any(f) for _, f in rx.snapshot(since)) and not any(rx.last()),
                      timeout=30, what="the text to cross the model")
        frames = [f for _, f in rx.snapshot(since) if any(f)]
    boxes = [ink_box([[max(f[(y * W + x) * 3:][:3]) for x in range(W)] for y in range(H)]) for f in frames]
    assert len(boxes) >= 8, boxes
    across = direction == "Left to Right"
    # Along the way it goes: its leading edge while coming in, its trailing one after.
    lead, trail = {"Left to Right": (2, 0), "Top to Bottom": (3, 1), "Bottom to Top": (1, 3)}[direction]
    sign = -1 if direction == "Bottom to Top" else 1
    last = (W if across else H) - 1
    first_edge, last_edge = (last, 0) if sign < 0 else (0, last)
    out = next(i for i, b in enumerate(boxes) if b[lead] == last_edge)  # it starts to leave
    for way in ([sign * b[lead] for b in boxes[:out]], [sign * b[trail] for b in boxes[out:]]):
        assert way == sorted(way), f"the text went back: {boxes}"
    assert abs(boxes[0][lead] - first_edge) <= 3, f"it did not come in at the edge: {boxes[:3]}"
    assert abs(boxes[-1][trail] - last_edge) <= 3, f"it did not leave at the other edge: {boxes[-3:]}"
    still = {(b[1], b[3]) if across else (b[0], b[2]) for b in boxes[len(boxes) // 3:len(boxes) // 2]}
    assert len(still) == 1, f"the text moved the other way too: {still}"


@pytest.mark.parametrize("fade_out, left", [("0", [0, 0, 200]), ("400", [0, 0, 0])], ids=["in", "in-and-out"])
def test_a_fade_leaves_a_model_that_was_on_as_it_ended(fppd, fade_out, left):
    """Color Fade with Auto Enable off, on a model already on: it fades in
    and stays at the colour, or fades out to black, and the model stays on."""
    setup(fppd, [matrix()])
    with DdpReceiver(150) as rx:
        fppd.start()
        put(fppd, "model/M/state", {"State": 1})
        since = time.monotonic()
        fppd.command("Overlay Model Effect", "M", "False", "Color Fade", "#0000C8", "400", fade_out)
        fppd.wait_for(lambda: not fppd.get("/overlays/model/M").get("effectRunning"), what="the fade to end")
        blues = [f[2] for _, f in rx.snapshot(since)]
        assert any(0 < b < 200 for b in blues), f"no step of the fade was sent: {blues}"
        wait_output(fppd, rx, lambda f: f == bytes(left * 50), "the colour the fade ends in")
        assert fppd.get("/overlays/model/M")["isActive"] == 1, "the fade turned the model off"
        assert raw_data() == bytes(left * 50)


def refused(fppd, name, *args):
    """What fppd answers a command it refuses."""
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command(name, *args)
    return e.value.body


def test_an_image_that_is_missing_or_damaged_is_warned_about(fppd):
    """The Image effect with a file that is gone, one that is no image and
    no file at all: refused, with a warning naming the file, and what was on
    the model stays there."""
    setup(fppd, [matrix()])
    fppd.write("images/broken.png", b"\x89PNG\r\n\x1a\nnothing more")
    fppd.start()
    fill(fppd, "M", [1, 2, 3])
    for image, why in (("gone.png", "file not found"), ("broken.png", "could not read"), ("", "no image specified")):
        why_not = refused(fppd, "Overlay Model Effect", "M", "Enabled", "Image", "None", "Center", "10", "0", image)
        assert "Could not start effect" in why_not, why_not
        warnings = fppd.get("/fppd/status").get("warnings", [])
        assert any(why in w and image in w for w in warnings), (image, warnings)
    assert raw_data() == bytes([1, 2, 3] * 50)
    assert not fppd.get("/overlays/model/M").get("effectRunning")


def test_the_image_list_names_every_image_and_nothing_else(fppd):
    """The images the Image effect offers: every image file, in folders too,
    in order, without the other files; and an empty list for no images."""
    fppd.start()
    assert fppd.get("/overlays/images") == []
    for name in ("b.png", "a.JPG", "trees/pine.gif", "notes.txt", "noext", "trees/deep/oak.webp"):
        fppd.write("images/" + name, b"x")
    assert fppd.get("/overlays/images") == ["a.JPG", "b.png", "trees/deep/oak.webp", "trees/pine.gif"]


def test_a_command_naming_a_missing_model_changes_none(fppd):
    """Each overlay command given a list with one model that is not there,
    or too few arguments, is refused and leaves the other model alone."""
    setup(fppd, [matrix()])
    fppd.start()
    fill(fppd, "M", [1, 2, 3])
    for name, args, why in [
        ("Overlay Model State", ["M,Gone", "Disabled"], "No model found: Gone"),
        ("Overlay Model Clear", ["M,Gone"], "No model found: Gone"),
        ("Overlay Model Fill", ["M,Gone", "Enabled", "#FF0000"], "No model found: Gone"),
        ("Overlay Model Effect", ["M,Gone", "Enabled", "Color Fade", "#FF0000", "0", "0"], "No model found: Gone"),
        ("Overlay Model State", ["M"], "needs 2 arguments"),
        ("Overlay Model Clear", [], 'requires the "Model" argument'),
        ("Overlay Model Fill", ["M"], "needs 2 or 3 arguments"),
        ("Overlay Model Effect", ["M", "Enabled"], "needs at least 3 arguments"),
        ("Overlay Model Effect", ["M", "Enabled", "Color Fade", "#FF0000"], "Could not start effect"),
        ("Overlay Model Effect", ["M", "Enabled", "Bars", "Up"], "Could not start effect"),
        ("Overlay Model Effect", ["M", "Enabled", "Image", "None"], "Could not start effect"),
    ]:
        answer = refused(fppd, name, *args)
        assert why in answer, (name, args, answer)
        model = fppd.get("/overlays/model/M")
        assert model["isActive"] == 1 and not model.get("effectRunning"), (name, args)
        assert raw_data() == bytes([1, 2, 3] * 50), (name, args)


def test_an_effect_on_all_models_runs_on_each(fppd):
    """"--All Models--" runs an effect on every model there is, a submodel
    among them."""
    setup(fppd, [matrix("A", width=5, height=2), matrix("B", start=31, width=5, height=2),
                 submodel("Part", "B", 1, 0, 2, 1)])
    fppd.start()
    effect(fppd, "--All Models--", "Bars", time="60000")
    fppd.wait_for(lambda: {m["Name"]: bool(m.get("effectRunning")) for m in fppd.get("/overlays/models")}
                  == {"A": True, "B": True, "Part": True}, what="the effect on each model")


def test_text_sent_over_http_looks_as_the_effect_does(fppd):
    """PUT .../text with a colour mode draws what the Text effect does with
    the same settings, those left out in the middle at their defaults; and
    with AutoEnable a scrolling message has the model on until it is over,
    as the old Text command, which names no Auto Enable, has it."""
    font = start(fppd)
    text(fppd, font, mode="Gradient Horizontal", colors=(RED, BLUE, (0, 255, 0)))
    want = settled(fppd, "the effect's text")
    assert len({p for row in want for p in row}) > 5, "the effect drew no gradient"
    fppd.command("Overlay Model Clear", "M")
    fppd.wait_for(lambda: not any(raw_data()), what="the model to be cleared")
    body = {"Message": "HHHH", "Color": "#FF0000", "Font": font, "FontSize": 14, "AntiAlias": False,
            "Position": "Center", "PixelsPerSecond": 10}
    # Color2 is left out: its default is blue.
    put(fppd, "model/M/text", dict(body, ColorMode="Gradient Horizontal", NumColors="3", Color3="#00FF00"))
    assert settled(fppd, "the text sent over HTTP") == want

    def on():
        m = fppd.get("/overlays/model/M")
        return bool(m["isActive"]), bool(m.get("effectRunning"))
    for send in (lambda: put(fppd, "model/M/text", dict(body, Position="Right to Left", PixelsPerSecond=60,
                                                        AutoEnable=True)),
                 lambda: fppd.command("Overlay Model Text", "M", "#FF0000", font, "14", "false",
                                      "Right to Left", "60", "HHHH")):
        fppd.command("Overlay Model State", "M", "Disabled")
        fppd.wait_for(lambda: on() == (False, False), what="the model to be off")
        send()
        fppd.wait_for(lambda: on() == (True, True) and any(raw_data()), what="the message to scroll")
        fppd.wait_for(lambda: on() == (False, False), timeout=20, what="the model to be off after the message")
