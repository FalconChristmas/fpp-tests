"""What a virtual display makes of its map (config/virtualdisplaymap): each
pixel's colour order, a preview of another shape than the display, a
background image, a damaged map, and configs older versions wrote.

The HTTP display's colours are read from its event stream and the framebuffer
one's from a fake device (framebuffer.py), so all of it runs anywhere.
"""

import json
import os
import socket
import time

import pytest

from ddp import DdpReceiver
from framebuffer import FakeFb
from show import ddp_output
from test_fbdev import virtual_display as fb_display
from test_fbdev import warned
from test_output_config import B64, VD_PORT, sse_messages, wait_for_display
from test_output_config import virtual_display as http_display

W, H = 64, 32


def set_channels(fppd, values, start=1):
    """Hold channels from `start` (1-based) at `values`."""
    for i, v in enumerate(values):
        fppd.request("PUT", f"/overlays/range/{start + i}-{start + i}", {"Value": v})


def code(rgb):
    return "".join(B64[v >> 2] for v in rgb)


def colours(messages):
    """{location: colour code} after all of `messages`, the later ones
    winning."""
    out = {}
    for m in messages:
        for group in m.split("|"):
            colour, _, locs = group.partition(":")
            for loc in locs.split(";"):
                out[loc] = colour
    return out


def location(x, y, height):
    """How the event stream names the preview's pixel at x, y."""
    y = height - y
    return "".join(B64[v] for v in (x >> 6, x & 63, y >> 6, y & 63))


def next_message(client):
    """The next pixels sent on the connection `client`, a binary file."""
    for line in client:
        if line.startswith(b"data: ") and len(line.strip()) > len(b"data:"):
            return line.strip().decode()[len("data: "):]
    raise AssertionError("the display closed the connection")


def save_display(fppd, **changes):
    """Save co-other.json with `changes` to its display, as the page does."""
    path = os.path.join(fppd.media, "config", "co-other.json")
    with open(path) as f:
        co = json.load(f)
    co["channelOutputs"][0].update(changes)
    tmp = fppd.write("config/.co-other.json.tmp", co)
    os.rename(tmp, path)


# (channels per pixel, the map's colour, the channels' values, the colour shown)
A, B, C, D = 40, 120, 200, 252
PIXELS = [
    (3, "RGB", (A, B, C), (A, B, C)),
    (3, "RBG", (A, B, C), (A, C, B)),
    (3, "GRB", (A, B, C), (B, A, C)),
    (3, "GBR", (A, B, C), (C, A, B)),
    (3, "BRG", (A, B, C), (B, C, A)),
    (3, "BGR", (A, B, C), (C, B, A)),
    (1, "Red", (A,), (A, 0, 0)),
    (1, "Green", (B,), (0, B, 0)),
    (1, "Blue", (C,), (0, 0, C)),
    (1, "White", (D,), (D, D, D)),
    (4, "RGBW", (A, B, C, D), (D, D, D)),
    (4, "RGBW", (A, B, C, 0), (A, B, C)),
    (3, "#FC7804", (0, 0, 0), (0xFC, 0x78, 0x04)),
]


@pytest.mark.parametrize("order", ["RGB", "RBG", "GRB", "GBR", "BRG", "BGR"])
def test_each_pixel_of_the_preview_has_its_own_colour_order(fppd, order):
    """A layout of strings in every colour order, single-colour strings,
    RGBW ones and a fixed-colour prop: the preview shows each as the lights
    do. The display's own colour order, which places the colours in its
    buffer, changes none of it, nor what is sent when one channel changes. A
    line with a colour that is no colour is left out alone, as are a blank
    one and a comment."""
    lines, values, ch = ["100,100"], [], 0
    for i, (cpp, colour, channels, _) in enumerate(PIXELS):
        lines.append(f"{i * 5},10,{ch},{cpp},{colour}")
        values += channels
        ch += cpp
    lines[3:3] = ["90,90,0,3,#GG0000", "", "# a comment"]
    http_display(fppd, lines, ch)
    save_display(fppd, colorOrder=order)
    fppd.start()
    wait_for_display(fppd)
    set_channels(fppd, values)

    want = {location(i * 5, 10, 100): code(shown) for i, (*_, shown) in enumerate(PIXELS)}
    fppd.wait_for(lambda: colours(sse_messages(1.5)) == want, timeout=30, what=f"every pixel's own colour, {want}")

    # A client already connected is sent only what changed.
    with socket.create_connection(("127.0.0.1", VD_PORT), timeout=10) as s:
        client = s.makefile("rb")
        assert colours([next_message(client)]) == want
        set_channels(fppd, [160], start=3)  # the first pixel's blue
        assert colours([next_message(client)]) == {location(0, 10, 100): code((A, B, 160))}
    assert "invalid color '#GG0000'" in fppd.log()


def last_lights(fppd, tail, cpp, values, end="\n"):
    """The colours the preview shows for the last lines of a map, one for
    each of `tail`: "<cpp>,<colour>" lines with `values` on their channels.
    An RGB line, which must be right, comes before each."""
    lines, sent, want = ["100,100"], [], {}
    for i, (colour, v) in enumerate(zip(tail, values)):
        lines += [f"{i * 5},50,{len(sent)},3,RGB", f"{i * 5},10,{len(sent) + 3},{cpp},{colour}"]
        want[location(i * 5, 50, 100)] = code((D, D, D))
        sent += [D, D, D, *v]
    http_display(fppd, lines, len(sent))
    with open(os.path.join(fppd.media, "config", "virtualdisplaymap"), "w", newline="") as f:
        f.write("\n".join(lines) + end)
    fppd.start()
    wait_for_display(fppd)
    set_channels(fppd, sent)
    fppd.wait_for(lambda: want.items() <= colours(sse_messages(1.5)).items(), timeout=30, what="the lines before")
    shown = colours(sse_messages(1.5))
    return [shown.get(location(i * 5, 10, 100)) for i in range(len(tail))]


UNKNOWN = pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
    "fpp bug: InitializePixelMap() doesn't know the colour and keeps the one of the line before"))


@pytest.mark.parametrize("orders", [
    ["RGBW"],
    pytest.param(["RBGW", "GBRW", "GRBW", "BRGW", "BGRW"], marks=UNKNOWN),
    pytest.param(["WRGB", "WRBG", "WGBR", "WGRB", "WBRG", "WBGR"], marks=UNKNOWN),
], ids=["RGBW", "white-last", "white-first"])
def test_a_four_channel_pixel_is_shown_in_its_own_order(fppd, orders):
    """A pixel in each four-channel colour order xLights offers, its white
    off: the preview shows its red, green and blue.

    xLights writes the first word of the model's string type into the map:
    a model of "GRBW Nodes" (SK6812, say) is GRBW. RGBW, the one fppd knows,
    is the control."""
    channel = {"R": A, "G": B, "B": C, "W": 0}
    got = last_lights(fppd, orders, 4, [[channel[c] for c in o] for o in orders])
    wrong = {o: g for o, g in zip(orders, got) if g != code((A, B, C))}
    assert not wrong, f"not {code((A, B, C))}: {wrong}"


@pytest.mark.parametrize("end", [
    "\n",
    pytest.param("", marks=pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
        "fpp bug: InitializePixelMap() cuts the last character of a line that has no line feed"))),
    pytest.param("\r\n", marks=pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
        "fpp bug: InitializePixelMap() leaves the carriage return on the colour"))),
], ids=["newline", "no-newline", "crlf"])
def test_the_last_line_of_a_map_edited_by_hand(fppd, end):
    """The last light of a map keeps its colour order when an editor left no
    line feed after it, or ended the line as Windows does. The preview page
    reads both. xLights writes neither: a plain line feed is the control."""
    got = last_lights(fppd, ["BGR"], 3, [(A, B, C)], end)
    assert got == [code((C, B, A))], f"the last light shows as {got}, not {code((C, B, A))}"


@pytest.fixture
def background():
    """A function writing a w x h image of pixels(x, y) where the displays
    look for theirs, and returning its name."""
    made = []

    def write(w, h, pixel):
        folder = "/home/fpp/media/images"  # LoadBackgroundImage()'s fixed one
        os.makedirs(folder, exist_ok=True)
        name = f"fpp-tests-bg-{os.getpid()}-{time.monotonic_ns()}.ppm"
        made.append(os.path.join(folder, name))
        with open(made[-1], "wb") as f:
            f.write(b"P6\n%d %d\n255\n" % (w, h) + bytes(v for y in range(h) for x in range(w) for v in pixel(x, y)))
        return name
    yield write
    for path in made:
        os.remove(path)


def ramp(x, y):
    return x * 3 + 10, y * 7 + 10, 200


def start_on_fb(fppd, header, points=("0,0,0,3,RGB",), **output):
    fb = FakeFb(fppd, width=W, height=H, bpp=32)
    co = fb_display()
    co["channelOutputs"][0].update(output)
    fppd.write("config/co-other.json", co)
    fppd.write("config/virtualdisplaymap", "\n".join([header, *points]) + "\n")
    fppd.settings(DisableFakeNetworkBridges="1")
    fb.start()
    return fb


def wait_screen(fppd, fb, want, what):
    """Wait until every pixel of the device is what want(x, y) says."""
    def wrong():
        if fb.mode() is None:
            return ["no mode set"]
        px = fb.pixels()
        return [(x, y, px[y][x], want(x, y)) for y in range(H) for x in range(W) if px[y][x] != want(x, y)]
    try:
        fppd.wait_for(lambda: not wrong(), timeout=15, what=what)
    except TimeoutError as e:
        bad = wrong()
        raise AssertionError(f"{e}: {len(bad)} pixels wrong, (x, y, is, should be): {bad[:6]}\n{fppd.tail()}") from None


@pytest.mark.parametrize("percent", [None, 100, 20])
def test_the_background_image_is_behind_the_lights(fppd, background, percent):
    """A Virtual Display with a photo of the house behind it: the photo is on
    the screen at the brightness set (half, if none is), before anything
    plays, and the light in front of it is seen, on or off."""
    extra = {} if percent is None else {"backgroundBrightness": percent}
    fb = start_on_fb(fppd, f"{W},{H}", ["10,5,0,3,RGB"], backgroundFilename=background(W, H, ramp), **extra)
    level = (percent or 50) / 100.0

    def photo(x, y):
        return tuple(int(v * level) for v in ramp(x, y))
    for light in ((0, 0, 0), (255, 128, 1)):
        set_channels(fppd, light)
        wait_screen(fppd, fb, lambda x, y: light if (x, y) == (10, H - 1 - 5) else photo(x, y),
                    f"the photo with the light {light} on it")


def test_a_square_preview_is_centred_on_a_wide_display(fppd, background):
    """A 16x16 layout on a 64x32 display: the lights are twice as far apart
    and in the middle, on top of the same part of the photo, with nothing at
    the sides."""
    fb = start_on_fb(fppd, "16,16", ["0,0,0,3,RGB", "15,15,3,3,RGB"],
                     backgroundFilename=background(32, 32, ramp), backgroundBrightness=100)

    def photo(x, y):
        return ramp(x - 16, y) if 16 <= x < 48 else (0, 0, 0)
    set_channels(fppd, [255, 1, 2, 3, 255, 4])
    lights = {(16, 31): (255, 1, 2), (46, 1): (3, 255, 4)}
    wait_screen(fppd, fb, lambda x, y: lights.get((x, y)) or photo(x, y), "the lights over the photo")


def test_a_wide_photo_is_centred(fppd, background):
    """A background photo wider than the display is in the middle, as wide
    as the display, with nothing above and below it."""
    fb = start_on_fb(fppd, f"{W},{H}", backgroundFilename=background(W, H // 2, ramp), backgroundBrightness=100)

    def photo(x, y):
        return ramp(x, y - H // 4) if H // 4 <= y < H * 3 // 4 else (0, 0, 0)
    wait_screen(fppd, fb, lambda x, y: (0, 0, 0) if (x, y) == (0, H - 1) else photo(x, y), "the photo in the middle")


def test_a_background_outside_the_images_folder_is_not_read(fppd, background):
    """A background file name with a path in it is refused, and the display
    works without one."""
    name = background(W, H, ramp)
    fb = start_on_fb(fppd, f"{W},{H}", ["10,5,0,3,RGB"], backgroundFilename="../images/" + name)
    set_channels(fppd, [255, 128, 1])
    wait_screen(fppd, fb, lambda x, y: (255, 128, 1) if (x, y) == (10, H - 1 - 5) else (0, 0, 0),
                "the light on a black screen")
    assert "Invalid background filename" in fppd.log()


@pytest.mark.parametrize("header", ["0,0", "wide,high", "100,-5", "100000,100000"])
def test_a_damaged_map_stops_only_the_display(fppd, header):
    """A map whose first line gives no usable size (an export cut short, a
    disk that was full): the display is left out, the lights are not, and it
    is back once the layout is exported again."""
    good = ["100,100", "2,2,0,3,RGB"]
    http_display(fppd, [header] + good[1:], 3)
    fppd.write("config/co-universes.json", ddp_output(30))
    fppd.settings(DisableFakeNetworkBridges="1")
    with DdpReceiver(30) as rx:
        fppd.start()
        set_channels(fppd, [A, B, C])
        fppd.wait_for(lambda: rx.last() and rx.last()[:3] == bytes([A, B, C]), timeout=20, what="the lights")
        assert "Invalid virtual display" in fppd.log(), fppd.tail()
        fppd.write("config/virtualdisplaymap", "\n".join(good) + "\n")
        save_display(fppd, description="saved again")
        wait_for_display(fppd)
        fppd.wait_for(lambda: code((A, B, C)) in colours(sse_messages(1.5)).values(), timeout=30,
                      what="the display's pixel once its map is whole")


def test_a_display_saved_by_an_old_version_still_draws(fppd):
    """A Virtual Display saved with the names of old versions ("ModelName",
    "PixelSize") draws on its model, each light as big as it was."""
    fb = FakeFb(fppd, width=W, height=H, bpp=32)
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        {"Name": "Screen", "Type": "FB", "Width": W, "Height": H, "Device": "fb1"}]})
    fppd.write("config/co-other.json", {"channelOutputs": [{
        "enabled": 1, "type": "VirtualDisplay", "startChannel": 1, "channelCount": 3,
        "ModelName": "Screen", "PixelSize": 4}]})
    fppd.write("config/virtualdisplaymap", f"{W},{H}\n10,5,0,3,RGB\n")
    fppd.settings(DisableFakeNetworkBridges="1")
    fb.start()
    set_channels(fppd, [255, 128, 1])
    x0, y0 = 10, H - 1 - 5
    dot = {(x0 + dx, y0 + dy) for dx in range(-2, 2) for dy in range(-2, 2) if dx * dx + dy * dy <= 4}
    wait_screen(fppd, fb, lambda x, y: (255, 128, 1) if (x, y) in dot else (0, 0, 0), "the light, four pixels wide")


@pytest.mark.parametrize("output", [{}, {"device": "", "width": W, "height": H}], ids=["nothing", "no-device"])
def test_a_display_with_no_model_says_so(fppd, output):
    """A Virtual Display with neither a model nor a device to make one on is
    left out with a warning that says what is missing."""
    fppd.write("config/co-other.json", {"channelOutputs": [dict(
        {"enabled": 1, "type": "VirtualDisplay", "startChannel": 1, "channelCount": 3}, **output)]})
    fppd.write("config/virtualdisplaymap", f"{W},{H}\n10,5,0,3,RGB\n")
    fppd.start()
    fppd.wait_for(lambda: warned(fppd, "empty Pixel Overlay Model name"), timeout=15, what="the warning")


def test_a_display_lets_go_of_a_model_that_changes_size(fppd):
    """The model a Virtual Display draws on is made smaller while it runs:
    the display lets go of it instead of drawing past its end, and the lights
    go on."""
    fb = FakeFb(fppd, width=W, height=H, bpp=32)
    model = {"Name": "Screen", "Type": "FB", "Width": W, "Height": H, "Device": "fb1", "PixelSize": 1}
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [model]})
    fppd.write("config/co-other.json", fb_display(device="", model="Screen"))
    fppd.write("config/virtualdisplaymap", f"{W},{H}\n60,2,0,3,RGB\n")
    fppd.write("config/co-universes.json", ddp_output(30))
    fppd.settings(DisableFakeNetworkBridges="1")
    with DdpReceiver(30) as rx:
        fb.start()
        set_channels(fppd, [A, B, C])
        wait_screen(fppd, fb, lambda x, y: (A, B, C) if (x, y) == (60, H - 1 - 2) else (0, 0, 0), "the light")
        fppd.post("/models", {"autoCreate": False, "models": [dict(model, Width=W // 2, Height=H // 2)]})
        fppd.wait_for(lambda: "changed shape; detaching" in fppd.log(), timeout=15, what="the display to let go")
        set_channels(fppd, [C, A, B])
        fppd.wait_for(lambda: rx.last() and rx.last()[:3] == bytes([C, A, B]), timeout=15, what="the lights")
        since = time.monotonic()
        rx.wait_frames(20, timeout=15, since=since)
        assert rx.count(since) >= 20, "the lights stopped"
