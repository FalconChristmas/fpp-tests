"""The 3D virtual display (HTTPVirtualDisplay3D): the server-sent event
stream the 3D preview page draws from.

Each frame it sends is every lit pixel, grouped by colour:
"RGB:i;j|RGB:k", the colour as three base64 RGB666 characters and i, j, k
the pixel's line number in config/virtualdisplaymap (after the header).
"""

import os
import random
import socket
import threading
import time

import pytest

import shims
from ddp import DdpReceiver
from fseq import write_fseq
from show import ddp_output, install, playlist, sequence_entry, status
from test_output_config import B64

PORT = 32339


def display(fppd, pixels, description="3D", **extra):
    """co-other.json with a 3D display, and a map of `pixels`: (x, y, z,
    first channel 0-based), each one RGB. A pixel given as (x, y, ch) is
    written in the map's short form, with no z.

    co-other.json is written to a temp file and renamed into place, as the
    UI's save (WriteFileAtomic) does: one reload per save. Written in place,
    the truncate and the write are two inotify events, and on a Pi 5 the
    second reload landed after the test had moved on."""
    lines = ["100,100"]
    for p in pixels:
        lines.append(",".join(map(str, p)) + ",3,RGB")
    fppd.write("config/virtualdisplaymap", "\n".join(lines) + "\n")
    tmp = fppd.write("config/.co-other.json.tmp", {"channelOutputs": [dict({
        "type": "HTTPVirtualDisplay3D", "enabled": 1, "startChannel": 1,
        "channelCount": 3, "port": PORT, "description": description}, **extra)]})
    os.rename(tmp, os.path.join(fppd.media, "config", "co-other.json"))


def connect(timeout=2):
    return socket.create_connection(("127.0.0.1", PORT), timeout=timeout)


def wait_listening(fppd):
    def up():
        try:
            connect(1).close()
            return True
        except OSError:
            return False
    fppd.wait_for(up, timeout=10, what="the 3D display's port")


def events(seconds, sock=None, first=5):
    """(event, data) for each event the display sends in `seconds`, counted
    from its first one (a new connection waits up to `first` seconds for
    that: it is a second or so before the display starts writing to it)."""
    s = sock or connect()
    s.settimeout(0.2)
    data = b""
    end = time.monotonic() + first
    started = False
    while time.monotonic() < end:
        try:
            chunk = s.recv(65536)
        except socket.timeout:
            continue
        if not chunk:
            break
        data += chunk
        if not started and b"event: " in data:
            started = True
            end = time.monotonic() + seconds
    if sock is None:
        s.close()
    out = []
    for block in data.decode(errors="replace").replace("\r\n", "\n").split("\n\n"):
        ev = dt = None
        for line in block.split("\n"):
            if line.startswith("event: "):
                ev = line[len("event: "):]
            elif line.startswith("data: "):
                dt = line[len("data: "):]
        if ev:
            out.append((ev, dt or ""))
    return out


def frame(data):
    """{colour: {pixel index, ...}} for one message's data."""
    out = {}
    for group in data.split("|"):
        colour, _, idx = group.partition(":")
        out[colour] = {int(i) for i in idx.split(";")}
    return out


def colour(value):
    return B64[value >> 2] * 3


def frames(seconds):
    return [frame(d) for e, d in events(seconds) if e == "message" and d]


def test_lit_pixels_stream_by_colour_and_map_index(fppd):
    """Pixels whose channels start well past channel 1 show their own
    channels' colours, grouped by colour, listed by map line, dark pixels
    left out; the map's short (no z) lines count the same as full ones.
    The display is 683fdb52d's.

    Regression: af5528025. Init() rebased every pixel's channel by the
    lowest channel in the map, but PrepData() is handed the whole sequence
    buffer: each pixel showed channel ch - 300 here, which is dark, so the
    display sent nothing but pings.
    """
    display(fppd, [(0, 0, 0, 300), (1, 0, 0, 303), (2, 0, 306), (3, 0, 0, 309)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/301-303", {"Value": 200})
    fppd.request("PUT", "/overlays/range/307-312", {"Value": 100})
    fppd.request("PUT", "/overlays/range/310-312", {"Value": 200})
    want = {colour(200): {0, 3}, colour(100): {2}}
    got = frames(2)
    assert got, "the display sent no frames with the pixels lit"
    assert want in got, f"expected {want}, the display sent {got[-3:]}"


def test_going_dark_sends_one_black_frame_then_pings(fppd):
    """When everything goes dark the display sends one frame listing every
    pixel as black, so the preview clears, and then only keep-alive pings."""
    display(fppd, [(0, 0, 0, 0), (1, 0, 0, 3), (2, 0, 0, 6)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-9", {"Value": 120})
    s = connect()
    try:
        lit = [frame(d) for e, d in events(1.5, s) if e == "message" and d]
        assert {colour(120): {0, 1, 2}} in lit, f"the lit pixels never arrived: {lit[-3:]}"
        fppd.request("PUT", "/overlays/range/1-9", {"Value": 0})
        after = events(3, s, first=1)
    finally:
        s.close()
    msgs = [frame(d) for e, d in after if e == "message" and d]
    black = [m for m in msgs if m == {"000": {0, 1, 2}}]
    assert black, f"no all-black frame after the lights went out: {msgs[-3:]}"
    tail = after[[i for i, (e, d) in enumerate(after) if e == "message" and
                  frame(d) == {"000": {0, 1, 2}}][-1] + 1:]
    assert tail and all(e == "ping" for e, _ in tail), \
        f"the dark display kept sending frames: {tail[:5]}"


class Viewer:
    """One preview client: every message event's data, as it arrives."""

    def __init__(self, port=PORT):
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=2)
        self.sock.settimeout(0.2)
        self.messages, self.buf, self.running = [], b"", True
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        while self.running:
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                return
            *blocks, self.buf = (self.buf + chunk).replace(b"\r\n", b"\n").split(b"\n\n")
            for block in blocks:
                for line in block.decode().split("\n"):
                    if line.startswith("data: ") and line != "data: ":
                        self.messages.append(frame_text(line[len("data: "):]))

    def close(self):
        self.running = False
        self.thread.join()
        self.sock.close()


def frame_text(data):
    """{colour: {pixel as the display names it, ...}} for one message."""
    return {c: set(p.split(";")) for c, _, p in (g.partition(":") for g in data.split("|"))}


def play_until_dark(fppd, viewer, pixels, stop, rounds):
    """Play Show `rounds` times and let it go dark by itself, or stop it.
    The rounds whose picture, all messages put together, was still lit a
    second after."""
    left_lit, shown = [], {}

    def picture():
        while viewer.messages:
            for col, which in viewer.messages.pop(0).items():
                shown.update(dict.fromkeys(which, col))
        return [shown.get(p, "000") for p in pixels]

    for n in range(rounds):
        fppd.command("Start Playlist", "Show", "false", "false")
        fppd.wait_for(lambda: "000" not in picture(), what="the lit picture")
        time.sleep(0.5 + random.random() * 0.5)
        if stop:
            fppd.command("Stop Now")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", what="idle")
        time.sleep(1)
        if set(picture()) != {"000"}:
            left_lit.append(n)
    return left_lit


@pytest.mark.parametrize("interval", [25, 100], ids=["25 ms", "100 ms"])
@pytest.mark.parametrize("stop", [False, True], ids=["dark in the sequence", "Stop Now"])
def test_the_preview_goes_dark_with_the_lights(fppd, stop, interval):
    """Three pixels lit by a sequence, which then goes dark for its last two
    seconds or is stopped, eight times over: each time the last picture the
    preview gets is the black one, whatever the display's update interval.

    Regression: 3ecd4f8be7. Only lit pixels are sent, and the one all-black
    frame that clears the preview was looked for on every 10th frame. After a
    stop two or three more frames are prepared, so the preview mostly kept
    its last lit picture."""
    lit = [bytes([200] * 9)] * (600 if stop else 24)
    install(fppd, lit + [bytes(9)] * (0 if stop else 40))
    display(fppd, [(0, 0, 0, 0), (1, 0, 0, 3), (2, 0, 0, 6)], updateInterval=interval)
    fppd.start()
    wait_listening(fppd)
    viewer = Viewer()
    try:
        left_lit = play_until_dark(fppd, viewer, ["0", "1", "2"], stop, rounds=8)
    finally:
        viewer.close()
    assert not left_lit, f"{len(left_lit)} of 8 times the last picture sent was still lit (rounds {left_lit})"


def test_a_page_that_connects_while_all_is_dark_is_cleared(fppd):
    """A page that loses its connection keeps the last picture it got. When it
    is back, the lights dark by then and frames still coming, the first
    picture it gets is the black one, whatever other viewers have been sent.

    Regression: eb26b1b497. The black frame had gone to the viewers of that
    moment, and the one that came back got only pings."""
    display(fppd, [(0, 0, 0, 0), (1, 0, 0, 3)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-6", {"Value": 120})
    first = Viewer()
    try:
        fppd.wait_for(lambda: {colour(120): {"0", "1"}} in first.messages, what="the lit picture")
        fppd.request("PUT", "/overlays/range/1-6", {"Value": 0})
        fppd.wait_for(lambda: {"000": {"0", "1"}} in first.messages, what="the black picture")
        time.sleep(0.5)
        got = events(1)
    finally:
        first.close()
    assert got, "nothing at all was sent to the page that connected"
    assert [frame(d) for e, d in got if e == "message"] == [{"000": {0, 1}}], \
        f"sent to a page that connected in the dark: {got[:5]}"


def test_update_interval_limits_the_frame_rate(fppd):
    """updateInterval is the time between frames sent, whatever the output
    frame rate: 100 ms is about ten a second.

    Regression: b59c62f81. updateInterval counted output frames, clamped to
    1-10, and the 3D display sent every frame regardless: 59 events in 3 s
    at 100 ms."""
    display(fppd, [(0, 0, 0, 0)], updateInterval=100)
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-3", {"Value": 255})
    n = len(events(3))
    assert 15 <= n <= 36, f"{n} events in 3 s at a 100 ms update interval"


def test_every_connection_is_served_after_config_reloads(fppd):
    """After the output config is saved (and the display re-created) a few
    times, every new connection to the display's port gets frames.

    Regression: bc99a712c. The display never closed its listening socket and
    bound with SO_REUSEPORT, so each reload left the old listener open beside
    the new one and the kernel spread connections across all of them: after
    three reloads about three in four connections went to a listener nobody
    accepted on, and hung.
    """
    pixels = [(0, 0, 0, 0)]
    display(fppd, pixels)
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-3", {"Value": 255})
    started = lambda: fppd.log().count("HTTPVirtualDisplay3D listening on port")
    for i in range(3):
        before = started()
        display(fppd, pixels, description=f"3D reload {i}")
        fppd.wait_for(lambda: started() > before, timeout=15,
                      what=f"reload {i + 1} to re-create the display")
        time.sleep(0.5)
    fppd.request("PUT", "/overlays/range/1-3", {"Value": 255})
    starved = 0
    for _ in range(16):
        if not [e for e, _ in events(0.1, first=3) if e in ("message", "ping")]:
            starved += 1
    assert not starved, f"{starved} of 16 connections got nothing after three reloads"


def test_clients_come_and_go_while_it_streams(fppd):
    """Preview clients that connect, take a frame and hang up, one after
    another and two at a time, are each served, and leave the display
    serving the next.

    Regression (TSan): 73f7fd82d. The accept thread set m_connListChanged
    under the connection list's lock while the select thread read it
    without, a volatile bool shared between threads; c08e4f453 had made the
    same flags atomic on the 2D display only.
    """
    display(fppd, [(0, 0, 0, 0), (1, 0, 0, 3)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-6", {"Value": 255})
    want = {colour(255): {0, 1}}
    for i in range(8):
        a = connect()
        b = connect() if i % 2 else None
        try:
            for s in filter(None, (a, b)):
                got = [frame(d) for e, d in events(0.1, s, first=5) if e == "message" and d]
                assert want in got, f"client {i} got {got[-2:]}"
        finally:
            a.close()
            if b:
                b.close()


def test_a_viewer_hanging_up_with_frames_unread_is_not_an_error(fppd):
    """Viewers that take a frame and hang up while more are already waiting
    for them, as Apache's proxy does when a browser tab is closed during a
    show: the connection is reset (RST), and fppd logs no error for it.

    Regression: b363b62ab. recv() failing with ECONNRESET was logged at Err
    as "Read failed for 3D socket N, connection N", about 60 times in 10
    days on one player with the 3D preview open in a browser."""
    display(fppd, [(0, 0, 0, 0), (1, 0, 0, 3)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/1-6", {"Value": 255})
    reset = 0
    for i in range(20):
        s = connect(timeout=5)
        try:
            got = [e for e, _ in events(0.1, s, first=5) if e in ("message", "ping")]
            assert got, f"viewer {i} got nothing"
            # Let more frames (or pings) arrive unread, so close() sends an RST.
            time.sleep(0.3)
            try:
                if s.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT):
                    reset += 1
            except BlockingIOError:
                pass
        finally:
            s.close()
    assert reset >= 10, f"only {reset} of 20 viewers hung up with frames unread"
    time.sleep(1.5)
    failed = [l for l in fppd.log().splitlines() if "Read failed for 3D socket" in l]
    assert not failed, f"{len(failed)} error lines for viewers that hung up: {failed[:3]}"


def test_a_pixel_off_the_flat_preview_does_not_shift_the_ones_after_it(fppd):
    """A pixel outside the map's flat preview (one with no layout position,
    or behind the yard) keeps its place in the 3D display's numbering: the
    page knows each pixel by its line in the map, and dropping one moved the
    colours of all that follow it onto their neighbours."""
    display(fppd, [(0, 0, 0, 0), (-2147483648, -2147483648, 0, 3), (5000, 2, 0, 6), (3, 0, 0, 9)])
    fppd.start()
    wait_listening(fppd)
    fppd.request("PUT", "/overlays/range/10-12", {"Value": 200})
    want = {colour(200): {3}}
    fppd.wait_for(lambda: want in frames(1), timeout=20, what=f"only the last pixel lit, {want}")


def test_pixels_of_a_large_layout_are_sent_by_their_own_number(fppd):
    """One light at a time of a 12,000 pixel layout: the frame names that
    pixel, whatever the number of digits in its number.

    Coverage, not a red check: no fix is behind it."""
    lit = [7, 10, 64, 98, 123, 1024, 4096, 11999]
    display(fppd, [(i % 100, i // 100, i % 7, i * 3) for i in range(12000)])
    fppd.start()
    wait_listening(fppd)
    for i in lit:
        ch = i * 3 + 1
        fppd.request("PUT", f"/overlays/range/{ch}-{ch + 2}", {"Value": 200})
    want = {colour(200): set(lit)}
    fppd.wait_for(lambda: want in frames(1), timeout=20, what=f"the pixels {lit}, by number")


@pytest.mark.xfail(strict=True, raises=AssertionError, reason=(
    "fpp bug: HTTPVirtualDisplay3DOutput::PrepData() looks for black in every 10th frame; a stop sends two or three"))
def test_the_lights_go_out_when_a_sequence_is_stopped(fppd):
    """A sequence is stopped with a viewer connected, eight times over: each
    time the viewer is told that the lights are out.

    Otherwise the page leaves the last frame up until it has heard nothing
    for 6 s. fppd sends only a few dark frames before it goes idle, so one
    stop in a few does come out right."""
    display(fppd, [(i, 0, 0, i * 3) for i in range(4)])
    write_fseq(os.path.join(fppd.media, "sequences", "Lit.fseq"), [bytes([200] * 12)] * 1200)
    fppd.write("playlists/Lit.json", playlist("Lit", [sequence_entry("Lit.fseq")]))
    fppd.start()
    wait_listening(fppd)
    lit, dark = {colour(200): {0, 1, 2, 3}}, {colour(0): {0, 1, 2, 3}}
    left_on = []
    for i in range(8):
        with connect() as s:
            fppd.command("Start Playlist", "Lit")
            shown = [frame(d) for e, d in events(1 + i * 0.05, s) if e == "message" and d]
            if lit not in shown:
                raise RuntimeError(f"the sequence never showed (precondition): {shown[-3:]}")
            fppd.command("Stop Now")
            after = [frame(d) for e, d in events(1.5, s, first=1.5) if e == "message" and d]
            left_on.append(dark not in after)
    assert not any(left_on), f"left lit by {sum(left_on)} stops of {len(left_on)}: {left_on}"


def slow_viewer(fppd, mode):
    """A 3D display and a DDP output of 50 pixels on a test pattern, whose
    preview viewers take what they are sent as co_sseclient.c's `mode`."""
    display(fppd, [(i % 10, i // 10, 0, i * 3) for i in range(50)])
    fppd.write("config/co-universes.json", ddp_output(150))
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start(preload=[shims.build("co_sseclient.c")], extra_env={"CO_SSE_PORT": str(PORT), "CO_SSE_MODE": mode})
    wait_listening(fppd)
    fppd.command("Test Start", "100", "RGB Cycle", "1-150", "R-G-B")


def test_a_trickling_viewer_does_not_hold_up_the_lights(fppd):
    """A viewer that takes a frame a few bytes at a time (co_sseclient.c)
    doesn't hold up the lights, as with the flat preview
    (test_output_config.py).

    Regression: 2504cf877."""
    with DdpReceiver(150) as rx:
        slow_viewer(fppd, "trickle")
        assert rx.wait_frames(10, timeout=10), "no DDP frames"
        with connect():
            time.sleep(1)
            since = time.monotonic()
            time.sleep(5)
            times = [t for t, _ in rx.snapshot(since)]
    gaps = [b - a for a, b in zip(times, times[1:])]
    assert gaps, "the lights stopped"
    assert max(gaps) < 0.3, f"the lights stopped for {max(gaps) * 1000:.0f} ms behind the slow viewer"


def test_a_viewer_that_takes_nothing_is_dropped(fppd):
    """A viewer that never takes a byte is closed after a few seconds.

    Regression: 2504cf877."""
    slow_viewer(fppd, "stall")
    with connect(timeout=30) as s:
        try:
            data = s.recv(65536)
        except socket.timeout:
            pytest.fail("fppd kept a viewer that took nothing for 30 s")
        except ConnectionError:
            data = b""
    assert data == b"", data[:200]
