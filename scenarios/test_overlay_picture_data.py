"""Pictures put straight onto a pixel overlay model (PUT .../data): how they
are blended, clipped, converted and scaled, what a bad request answers, and
the picture a model is saved as."""

import pytest
from test_overlays import matrix, put, raw_data, setup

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
