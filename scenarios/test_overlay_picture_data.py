"""Pictures put straight onto a pixel overlay model (PUT .../data): how they
are blended, clipped, converted and scaled, what a bad request answers, and
the picture a model is saved as."""

import base64
import glob
import json
import os
import urllib.error

import pytest

from ddp import DdpReceiver
from test_overlays import effect, matrix, put, raw_data, rgb_png, setup, wait_output

W, H = 6, 4


def start(fppd, cpn=3):
    setup(fppd, [matrix(width=W, height=H, cpn=cpn)])
    fppd.start()


def picture(pixel, w=W, h=H):
    return bytes(v for y in range(h) for x in range(w) for v in pixel(x, y))


def base(x, y):
    return 10 + x, 20 + y, 30


@pytest.mark.parametrize("blend, over", [
    ("opaque", lambda old, new: new),
    ("transparent", lambda old, new: tuple(n or o for o, n in zip(old, new))),
    ("transparentrgb", lambda old, new: new if any(new) else old),
])
def test_a_picture_is_blended_as_asked(fppd, blend, over):
    """A picture with black in it put over another one: "opaque" replaces all
    of it, "transparent" keeps the old channel where the new is 0, and
    "transparentrgb" keeps the old pixel where the new is black."""
    start(fppd)
    put(fppd, "model/M/data", picture(base))
    new = {(1, 1): (200, 0, 0), (2, 1): (0, 0, 0), (3, 1): (0, 210, 220), (1, 2): (1, 2, 3)}
    put(fppd, f"model/M/data?x=1&y=1&w=3&h=2&blend={blend}",
        picture(lambda x, y: new.get((x + 1, y + 1), (0, 0, 0)), 3, 2))

    def want(x, y):
        if 1 <= x < 4 and 1 <= y < 3:
            return over(base(x, y), new.get((x, y), (0, 0, 0)))
        return base(x, y)
    assert raw_data() == picture(want)


@pytest.mark.parametrize("at", [(-2, -1), (4, 2), (-2, 2), (4, -1)])
def test_a_picture_sliding_off_any_corner_is_clipped(fppd, at):
    """A picture posted half off the model, over each corner: what is on the
    model is drawn in place, the rest is not wrapped round to anywhere, and
    the answer says it was clipped."""
    start(fppd)
    put(fppd, "model/M/data", picture(base))
    r = put(fppd, f"model/M/data?x={at[0]}&y={at[1]}&w=4&h=3", picture(lambda x, y: (100 + x, 150 + y, 9), 4, 3))
    assert r["Clipped"] is True

    def want(x, y):
        sx, sy = x - at[0], y - at[1]
        return (100 + sx, 150 + sy, 9) if 0 <= sx < 4 and 0 <= sy < 3 else base(x, y)
    assert raw_data() == picture(want)


@pytest.mark.parametrize("fmt, cpn, pixel, shown", [
    ("mono", 3, (70,), (70, 70, 70)),
    ("grey", 4, (70,), (70, 70, 70, 0)),
    ("rgbw", 3, (10, 20, 250, 30), (40, 50, 255)),
    ("rgb", 4, (10, 20, 30), (10, 20, 30, 0)),
])
def test_a_picture_in_another_pixel_format_is_converted(fppd, fmt, cpn, pixel, shown):
    """A greyscale picture is grey on the model; one with white on lights with
    no white has the white added to the colour, no channel wrapping past
    255; and one with no white leaves an RGBW model's white off."""
    start(fppd, cpn)
    put(fppd, f"model/M/data?fmt={fmt}", bytes(pixel) * (W * H))
    assert raw_data() == bytes(shown) * (W * H)


@pytest.mark.parametrize("as_image", [False, True], ids=["pixels", "image"])
def test_a_picture_put_in_the_overlay_buffer_reaches_the_lights(fppd, as_image):
    """target=overlay writes the buffer other programs draw in, and the
    picture there reaches the model's lights, until the model is cleared."""
    start(fppd)
    data = picture(base)
    with DdpReceiver(150) as rx:
        put(fppd, "model/M/state", {"State": 1})
        r = put(fppd, "model/M/data?target=overlay" + ("&fmt=image&scale=none" if as_image else ""),
                rgb_png(W, H, data) if as_image else data)
        assert r["Target"] == "overlay"
        wait_output(fppd, rx, lambda f: f[:len(data)] == data, "the picture on the wire")
        fppd.command("Overlay Model Clear", "M")
        wait_output(fppd, rx, lambda f: not any(f), "the model to be dark")


@pytest.mark.parametrize("scale, want", [
    # A 2x4 picture, red over blue. Fill: scaled three times, 6x12, and its middle kept.
    ("fill", [[(255, 0, 0)] * W] * 2 + [[(0, 0, 255)] * W] * 2),
    ("stretch", [[(255, 0, 0)] * W] * 2 + [[(0, 0, 255)] * W] * 2),
    ("none", [[(0, 0, 0)] * 2 + [c] * 2 + [(0, 0, 0)] * 2 for c in [(255, 0, 0)] * 2 + [(0, 0, 255)] * 2]),
])
def test_an_image_is_scaled_as_asked(fppd, scale, want):
    """An image of another shape than the model: "fill" covers the model and
    cuts off what is over, "stretch" fits all of it, "none" leaves it its
    size in the middle. It is known for an image by itself, with no fmt."""
    start(fppd)
    put(fppd, f"model/M/data?scale={scale}", rgb_png(2, 4, [255, 0, 0] * 4 + [0, 0, 255] * 4))
    raw = raw_data()
    got = [[tuple(raw[(y * W + x) * 3:][:3]) for x in range(W)] for y in range(H)]
    # Scaling blurs the row on each side of the edge between the colours.
    rows = range(H) if scale == "none" else (0, H - 1)
    for y in rows:
        assert all(max(abs(a - b) for a, b in zip(g, w)) <= 60 for g, w in zip(got[y], want[y])), \
            f"row {y}: {got[y]}, not {want[y]}"
    assert got[1][3][0] > got[1][3][2] and got[2][3][2] > got[2][3][0], f"the edge is not in the middle: {got}"


def test_a_picture_that_makes_no_sense_changes_nothing(fppd):
    """Each kind of bad request is refused with what was wrong with it, and
    the picture on the model stays as it was."""
    start(fppd)
    good = picture(base)
    put(fppd, "model/M/data", good)
    b64 = base64.b64encode(good).decode()
    png = rgb_png(2, 2, [9] * 12)
    bad = [
        ("x=two", good, 'Argument "x" is not an integer'),
        ("w=6px", good, 'Argument "w" is not an integer'),
        ("y=99999999999999", good, 'Argument "y" is not an integer'),
        ("blend=mix", good, 'Unknown blend "mix"'),
        ("target=wall", good, 'Unknown target "wall"'),
        ("fmt=cmyk", good, 'Unknown fmt "cmyk"'),
        ("x=6", good, "has no area"),
        ("w=0", good, "has no area"),
        ("", b"", "Empty body"),
        ("", good[:-1], "Body is"),
        ("x=-9&w=2&h=1", good[:6], "landed entirely outside the model"),
        ("x=60&w=2&h=1&target=overlay", good[:6], "landed entirely outside the model"),
        ("fmt=image&scale=big", png, 'Unknown scale "big"'),
        ("fmt=image", b"this is no image", "could not decode image"),
        ("fmt=image", png[:40], "could not decode image"),
        ("fmt=image&scale=none&x=50&y=50&w=2&h=2", png, "landed entirely outside the model"),
        ("", {"Pixels": b64}, 'needs a base64 "Data" member'),
        ("", {"Data": b64, "X": "left"}, 'JSON member "X" is not an integer'),
        ("", {"Data": ""}, "did not decode to any bytes"),
        ("", b'{"Data": ', "Could not parse the JSON body"),
    ]
    wrong = []
    for args, body, why in bad:
        try:
            put(fppd, "model/M/data?" + args, body)
            wrong.append((args, body[:20] if isinstance(body, bytes) else body, "accepted"))
        except urllib.error.HTTPError as e:
            if e.code != 400 or why not in json.loads(e.body)["Message"]:
                wrong.append((args, e.code, e.body))
        if raw_data() != good:
            wrong.append((args, "changed the picture"))
            put(fppd, "model/M/data", good)
    assert not wrong, wrong


def test_a_picture_ends_the_effect_running_on_its_model(fppd):
    """A picture put on a model takes it over from the effect running there,
    and stays; with stopEffect=false the effect keeps the model."""
    start(fppd)
    put(fppd, "model/M/state", {"State": 1})

    def running():
        return fppd.get("/overlays/model/M").get("effectRunning")
    effect(fppd, "M", "Bars", time="60000", iterations="30")
    fppd.wait_for(running, what="the effect to start")
    good = picture(base)
    put(fppd, "model/M/data?stopEffect=false", good)
    fppd.wait_for(lambda: raw_data() != good, what="the effect to draw over the picture")
    assert running(), "stopEffect=false stopped the effect"
    put(fppd, "model/M/data", good)
    fppd.wait_for(lambda: not running(), what="the effect to end")
    assert raw_data() == good, "the effect drew over the picture"


def test_an_rgbw_model_is_saved_as_it_looks(fppd):
    """Saving a model with white lights writes an image with the white in the
    colours, and with no name given the file is named after the model and
    the time. One that cannot be written (a folder is in its place) is
    logged, and the next is saved."""
    start(fppd, 4)
    put(fppd, "model/M/data?fmt=rgbw", picture(lambda x, y: (10 * x, 20 * y, 7, 100 if x % 2 else 0)))
    os.makedirs(os.path.join(fppd.media, "images", "taken.png"))
    put(fppd, "model/M/save", {"File": "taken.png"})
    assert "Could not save model" in fppd.log(), fppd.tail()
    put(fppd, "model/M/save", {"File": ""})
    saved = glob.glob(os.path.join(fppd.media, "images", "M-20*.png"))
    assert len(saved) == 1, os.listdir(os.path.join(fppd.media, "images"))
    put(fppd, "model/M/data", bytes(W * H * 3))
    with open(saved[0], "rb") as f:
        put(fppd, "model/M/data?fmt=image&scale=none", f.read())
    assert raw_data() == picture(lambda x, y: tuple(c + (100 if x % 2 else 0) for c in (10 * x, 20 * y, 7)) + (0,))
