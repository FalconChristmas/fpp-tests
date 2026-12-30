"""Virtual displays in a show: the framebuffer, browser and 3D ones together
while a sequence plays and after it stops, displays drawn on part of a screen
or on a panel, and one whose port another program holds.

The framebuffer is a fake device (framebuffer.py) and the browser displays
are read from their event streams, so all of it runs anywhere.
"""

import json
import os
import socket

import pytest

import test_virtual_display_3d as three_d
from ddp import DdpReceiver
from framebuffer import FakeFb
from fseq import write_fseq
from show import ddp_output, playlist, sequence_entry
from test_fbdev import virtual_display as fb_display
from test_output_config import VD_PORT, sse_messages, wait_for_display
from test_virtual_display_map import H, W, code, colours, location, set_channels, wait_screen

# (x, y, the light's colour in the sequence)
LIGHTS = [(3, 4, (252, 0, 0)), (40, 20, (0, 252, 0)), (63, 31, (0, 0, 252)), (0, 0, (120, 80, 40))]
FRAME = bytes(v for *_, rgb in LIGHTS for v in rgb)
MAP = "\n".join([f"{W},{H}"] + [f"{x},{y},0,{i * 3},3,RGB" for i, (x, y, _) in enumerate(LIGHTS)]) + "\n"


def http(kind, port):
    return {"type": kind, "enabled": 1, "startChannel": 1, "channelCount": len(FRAME), "width": -1, "height": -1,
            "pixelSize": 1, "colorOrder": "RGB", "port": port}


def on_screen(lit):
    """want(x, y) for wait_screen()."""
    at = {(x, H - 1 - y): rgb for x, y, rgb in LIGHTS} if lit else {}
    return lambda x, y: at.get((x, y), (0, 0, 0))


def test_three_displays_show_the_sequence_and_go_dark_when_it_stops(fppd):
    """A Virtual Display on a screen, the browser preview and the 3D one, all
    on at once: each shows the playing sequence's lights in their places. The
    screen and the preview are dark once it is stopped (the 3D one isn't: see
    test_the_lights_go_out_when_a_sequence_is_stopped).

    Coverage, not a red check: no fix is behind it."""
    fb = FakeFb(fppd, width=W, height=H, bpp=32)
    fppd.write("config/co-other.json", {"channelOutputs": fb_display()["channelOutputs"] + [
        http("HTTPVirtualDisplay", VD_PORT), http("HTTPVirtualDisplay3D", three_d.PORT)]})
    fppd.write("config/virtualdisplaymap", MAP)
    write_fseq(os.path.join(fppd.media, "sequences", "Show.fseq"), [FRAME] * 1200)
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")]))
    fppd.settings(DisableFakeNetworkBridges="1")
    fb.start()
    wait_for_display(fppd)
    three_d.wait_listening(fppd)

    flat = {location(x, y, H): code(rgb) for x, y, rgb in LIGHTS}
    solid = {code(rgb): {i} for i, (*_, rgb) in enumerate(LIGHTS)}
    fppd.command("Start Playlist", "Show")
    wait_screen(fppd, fb, on_screen(True), "the sequence on the screen")
    fppd.wait_for(lambda: colours(sse_messages(1.5)) == flat, timeout=20, what=f"the sequence in the preview, {flat}")
    fppd.wait_for(lambda: solid in three_d.frames(1), timeout=20, what=f"the sequence in the 3D preview, {solid}")

    # Viewers from before the stop see their lights go out.
    with socket.create_connection(("127.0.0.1", VD_PORT), timeout=10) as s:
        client = s.makefile("rb")
        seen = {}

        def next_colours():
            line = client.readline().strip()
            if line.startswith(b"data: ") and len(line) > 6:
                seen.update(colours([line.decode()[6:]]))
            return seen
        fppd.wait_for(lambda: next_colours() == flat, timeout=15, interval=0, what="the lights at a viewer")
        fppd.command("Stop Now")
        fppd.wait_for(lambda: set(next_colours().values()) == {code((0, 0, 0))}, timeout=15, interval=0,
                      what="every light out at a viewer")
    wait_screen(fppd, fb, on_screen(False), "a dark screen")


def test_a_display_on_part_of_a_screen_draws_only_there(fppd):
    """A Virtual Display on a submodel, one region of a screen: the layout is
    scaled to the region, and the rest of the screen stays as it was.

    Coverage, not a red check: no fix is behind it."""
    sx, sy, sw, sh = 8, 4, 32, 16
    fb = FakeFb(fppd, width=W, height=H, bpp=32)
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        {"Name": "Screen", "Type": "FB", "Width": W, "Height": H, "Device": "fb1", "PixelSize": 1},
        {"Name": "Region", "Type": "Sub", "Parent": "Screen", "XOffset": sx, "YOffset": sy, "Width": sw,
         "Height": sh, "StartChannel": 1, "ChannelCount": sw * sh * 3, "ChannelCountPerNode": 3,
         "Orientation": "horizontal", "StartCorner": "TL", "StringCount": sh, "StrandsPerString": 1}]})
    fppd.write("config/co-other.json", fb_display(device="", model="Region"))
    fppd.write("config/virtualdisplaymap", MAP)  # twice the region's size
    fppd.settings(DisableFakeNetworkBridges="1")
    fb.start()
    set_channels(fppd, FRAME)
    at = {(sx + int(x / 2), sy + int(sh - y / 2 - 1)): rgb for x, y, rgb in LIGHTS}
    assert len(at) == len(LIGHTS)
    wait_screen(fppd, fb, lambda x, y: at.get((x, y), (0, 0, 0)), "the lights in the region, and nothing outside it")


def test_a_display_on_a_panel_lights_the_panel(fppd):
    """A Virtual Display on an LED panel's model, which is switched on: the
    layout is drawn on the panel's own channels.

    Coverage, not a red check: no fix is behind it."""
    pw, ph, first = 16, 8, 101
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        {"Name": "Panel", "Type": "Channel", "StartChannel": first, "ChannelCount": pw * ph * 3,
         "ChannelCountPerNode": 3, "Orientation": "horizontal", "StartCorner": "TL", "StringCount": ph,
         "StrandsPerString": 1}]})
    fppd.write("config/co-other.json", fb_display(device="", model="Panel"))
    fppd.write("config/virtualdisplaymap", f"{pw},{ph}\n2,1,0,3,RGB\n15,7,3,3,RGB\n")
    total = first - 1 + pw * ph * 3
    fppd.write("config/co-universes.json", ddp_output(total))
    fppd.settings(DisableFakeNetworkBridges="1")
    want = bytearray(pw * ph * 3)
    for (x, y), rgb in (((2, ph - 1 - 1), (252, 120, 4)), ((15, 0), (1, 2, 253))):
        want[(y * pw + x) * 3:(y * pw + x) * 3 + 3] = bytes(rgb)
    with DdpReceiver(total) as rx:
        fppd.start()
        fppd.request("PUT", "/overlays/model/Panel/state", {"State": 1})
        set_channels(fppd, (252, 120, 4, 1, 2, 253))
        fppd.wait_for(lambda: rx.last() and rx.last()[first - 1:] == bytes(want), timeout=15,
                      what="the layout on the panel's channels")


@pytest.mark.parametrize("kind, port", [("HTTPVirtualDisplay", VD_PORT), ("HTTPVirtualDisplay3D", three_d.PORT)])
def test_a_display_whose_port_is_taken_says_so_and_the_lights_go_on(fppd, kind, port):
    """Another program has the display's port: a warning says so, the lights
    are sent all the same, and once the port is free saving the outputs
    brings the display up and takes the warning down.

    Coverage, not a red check: no fix is behind it."""
    def in_use():
        return [w["message"] for w in fppd.get("/fppd/status").get("warningInfo", []) if w.get("id") == 37]
    fppd.write("config/co-other.json", {"channelOutputs": [http(kind, port)]})
    fppd.write("config/virtualdisplaymap", MAP)
    fppd.write("config/co-universes.json", ddp_output(len(FRAME)))
    fppd.settings(DisableFakeNetworkBridges="1")
    with DdpReceiver(len(FRAME)) as rx:
        with socket.socket(socket.AF_INET6) as taken:
            taken.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            taken.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            taken.bind(("::", port))
            taken.listen()
            fppd.start()
            fppd.wait_for(lambda: any("bind to its port" in m for m in in_use()), timeout=15, what="the warning")
            set_channels(fppd, FRAME)
            fppd.wait_for(lambda: rx.last() == FRAME, timeout=15, what="the lights")
        path = os.path.join(fppd.media, "config", "co-other.json")
        tmp = fppd.write("config/.co-other.json.tmp",
                         json.dumps({"channelOutputs": [dict(http(kind, port), description="again")]}))
        os.rename(tmp, path)
        wait_for_display(fppd, port)
        fppd.wait_for(lambda: not in_use(), timeout=15, what="the warning to go")
