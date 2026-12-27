"""A rectangle submodel in a transparent state: what it draws shows over the
show, and what it no longer draws is gone."""

import pytest

from ddp import DdpReceiver
from fseq import solid_frames
from show import install
from test_overlay_image_effect import flat, write_png
from test_overlays import CHANNELS, WIDTH, fill, keeps_sending, matrix, setup, submodel, wait_output

X0, Y0, W, H = 3, 2, 4, 2
COLOUR = (200, 100, 50)


def corner(rgb, rest=(0, 0, 0)):
    out = bytearray(bytes(rest) * (CHANNELS // 3))
    for y in range(Y0, Y0 + H):
        for x in range(X0, X0 + W):
            out[(y * WIDTH + x) * 3:(y * WIDTH + x) * 3 + 3] = bytes(rgb)
    return bytes(out)


@pytest.mark.parametrize("name, state", [("Corner", "Enabled"), ("Whole", "Transparent"),
                                         ("Corner", "Transparent"), ("Corner", "TransparentRGB")])
@pytest.mark.parametrize("wipe", ["fill", "clear"])
def test_a_submodel_wiped_to_black_goes_dark(fppd, name, state, wipe):
    """A model filled with a colour and then with black (or cleared) is dark
    again: a submodel in any state, as a whole model is ("Whole").

    Regression: 353db94300. In the transparent states a submodel's black pixels
    were skipped when it was copied into its parent, so the parent kept every
    pixel that had ever been lit."""
    whole = name == "Whole"
    models = [matrix("Whole")] if whole else [matrix(), submodel("Corner", "M", X0, Y0, W, H)]
    setup(fppd, models)
    lit = bytes(COLOUR) * (CHANNELS // 3) if whole else corner(COLOUR)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Overlay Model Fill", name, state, "#%02X%02X%02X" % COLOUR)
        wait_output(fppd, rx, lambda f: f == lit, "the colour")
        if wipe == "fill":
            fppd.command("Overlay Model Fill", name, "Don't Set", "#000000")
        else:
            fppd.command("Overlay Model Clear", name)
        wait_output(fppd, rx, lambda f: not any(f), "the wiped model to go dark", timeout=3)


@pytest.mark.parametrize("state", ["Enabled", "Transparent"])
def test_the_show_is_seen_again_where_a_submodel_was_wiped(fppd, state):
    """Over a playing sequence, a transparent submodel wiped to black lets
    the sequence through; an opaque one is black there.

    Regression: 353db94300."""
    show = (90, 90, 90)
    install(fppd, solid_frames(400, CHANNELS, 90))
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        matrix(), submodel("Corner", "M", X0, Y0, W, H)]})
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")
        wait_output(fppd, rx, lambda f: f == bytes(show) * (CHANNELS // 3), "the sequence")
        fppd.command("Overlay Model Fill", "Corner", state, "#C86432")
        wait_output(fppd, rx, lambda f: f == corner(COLOUR, show), "the submodel over the sequence")
        fppd.command("Overlay Model Clear", "Corner")
        want = corner((0, 0, 0), show) if state == "Enabled" else bytes(show) * (CHANNELS // 3)
        wait_output(fppd, rx, lambda f: f == want, "the submodel's colour to be gone", timeout=3)


@pytest.mark.parametrize("state", ["Enabled", "Transparent"])
def test_an_image_scrolled_on_a_submodel_leaves_no_trail(fppd, state):
    """A one-pixel image scrolling across a 4x2 submodel lights one pixel at
    a time, transparent or not.

    Regression: 353db94300. Every pixel it passed stayed lit."""
    setup(fppd, [matrix(), submodel("Corner", "M", X0, Y0, W, H)])
    write_png(fppd, "dot.png", flat(1, 1, COLOUR))
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Overlay Model Effect", "Corner", state, "Image", "None", "Right to Left", "4", "0", "dot.png")
        fppd.wait_for(lambda: any(any(f) for _, f in rx.snapshot()), what="the image")
        fppd.wait_for(lambda: not any(m.get("effectRunning") for m in fppd.get("/overlays/models")),
                      what="the scroll to end")
        lit = [sum(1 for i in range(0, CHANNELS, 3) if any(f[i:i + 3])) for _, f in rx.snapshot()]
    assert max(lit) == 1, f"{max(lit)} pixels were lit at once"


@pytest.mark.parametrize("state", ["Transparent", "TransparentRGB"])
def test_the_parents_picture_is_seen_again_where_a_submodel_was_wiped(fppd, state):
    """A submodel lit over the parent's own picture, and then cleared, gives
    that picture back; when the parent is filled anew meanwhile, the new one.

    Regression: 353db94300."""
    red, green = (200, 0, 0), (0, 150, 0)
    setup(fppd, [matrix(), submodel("Corner", "M", X0, Y0, W, H)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", red)
        wait_output(fppd, rx, lambda f: f == corner(red, red), "the parent's picture")
        fppd.command("Overlay Model Fill", "Corner", state, "#0000FF")
        # Transparent is per channel: blue is added to the red
        over = (200, 0, 255) if state == "Transparent" else (0, 0, 255)
        wait_output(fppd, rx, lambda f: f == corner(over, red), "the submodel over it")
        fppd.command("Overlay Model Clear", "Corner")
        wait_output(fppd, rx, lambda f: f == corner(red, red), "the parent's picture again", timeout=3)
        fppd.command("Overlay Model Fill", "Corner", state, "#0000FF")
        wait_output(fppd, rx, lambda f: f == corner(over, red), "the submodel over it again")
        fill(fppd, "M", green)
        fppd.command("Overlay Model Clear", "Corner")
        wait_output(fppd, rx, lambda f: f == corner(green, green), "the parent's new picture", timeout=3)


def test_a_submodel_wiped_over_another_leaves_the_other_lit(fppd):
    """Two transparent submodels on the same pixels: with the second one
    cleared, the first one's colour is seen there again.

    Regression: 353db94300."""
    setup(fppd, [matrix(), submodel("Below", "M", X0, Y0, W, H), submodel("Above", "M", X0, Y0, W, H)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Overlay Model Fill", "Below", "TransparentRGB", "#C80000")
        wait_output(fppd, rx, lambda f: f == corner((200, 0, 0)), "the first submodel")
        fppd.command("Overlay Model Fill", "Above", "TransparentRGB", "#0000FF")
        wait_output(fppd, rx, lambda f: f == corner((0, 0, 255)), "the second submodel")
        fppd.command("Overlay Model Clear", "Above")
        wait_output(fppd, rx, lambda f: f == corner((200, 0, 0)), "the first submodel again", timeout=3)


@pytest.mark.parametrize("state", ["Transparent", "TransparentRGB"])
@pytest.mark.parametrize("wipe", ["clear", "disable"])
def test_submodels_that_overlap_go_dark_in_any_order(fppd, state, wipe):
    """Two transparent submodels share some pixels, the second one on top. The
    first one is cleared, or disabled while it is lit, and then the second is
    cleared: everything is dark.

    Regression: a525e8fd7b. The second one had taken the first one's colour as
    what was under it, and put it back for good."""
    red, blue = (200, 0, 0), (0, 0, 200)

    def picture(below, above):
        out = bytearray(CHANNELS)
        for x0, y0, rgb in ((X0, Y0, below), (X0 + 2, Y0 + 1, above)):
            for y in range(y0, y0 + H):
                for x in range(x0, x0 + W):
                    at = (y * WIDTH + x) * 3
                    old = out[at:at + 3]
                    if state == "Transparent":  # per channel
                        out[at:at + 3] = bytes(n or o for n, o in zip(rgb, old))
                    elif any(rgb):
                        out[at:at + 3] = bytes(rgb)
        return bytes(out)

    setup(fppd, [matrix(), submodel("Below", "M", X0, Y0, W, H), submodel("Above", "M", X0 + 2, Y0 + 1, W, H)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Overlay Model Fill", "Below", state, "#C80000")
        wait_output(fppd, rx, lambda f: f == picture(red, (0, 0, 0)), "the first submodel")
        fppd.command("Overlay Model Fill", "Above", state, "#0000C8")
        wait_output(fppd, rx, lambda f: f == picture(red, blue), "both submodels")
        if wipe == "clear":
            fppd.command("Overlay Model Clear", "Below")
            wait_output(fppd, rx, lambda f: f == picture((0, 0, 0), blue), "the second submodel alone", timeout=3)
        else:
            fppd.command("Overlay Model State", "Below", "Disabled")
        fppd.command("Overlay Model Clear", "Above")
        wait_output(fppd, rx, lambda f: not any(f), "both to be gone", timeout=3)


@pytest.mark.parametrize("state", ["Transparent", "TransparentRGB"])
def test_a_parent_filled_with_the_submodels_colour_keeps_it(fppd, state):
    """The parent is filled with the very colour that a transparent submodel
    shows. The submodel is cleared: the parent is still lit all over.

    Regression: a525e8fd7b. The parent's pixels under the submodel were not
    seen as new, so a black rectangle was left."""
    red = (200, 0, 0)
    setup(fppd, [matrix(), submodel("Corner", "M", X0, Y0, W, H)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fill(fppd, "M", (0, 0, 0))
        fppd.command("Overlay Model Fill", "Corner", state, "#C80000")
        wait_output(fppd, rx, lambda f: f == corner(red), "the submodel")
        fill(fppd, "M", red)
        wait_output(fppd, rx, lambda f: f == corner(red, red), "the parent in the same colour")
        fppd.command("Overlay Model Clear", "Corner")
        fppd.wait_for(lambda: not any(fppd.get("/overlays/model/Corner/data")["data"]), what="the clear")
        keeps_sending(rx)
        assert rx.last() == corner(red, red), "the parent's picture has a hole"
