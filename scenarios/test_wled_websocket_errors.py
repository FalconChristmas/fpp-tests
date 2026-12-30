"""What the WLED WebSocket (WLEDAPIResponder) does with frames that are not
a state change: pings and closes as an app's library sends them, and nonsense."""

import struct
import time

from test_wled_api import WS, http, start


def state(ws):
    """Ask for the state, and return the next text frame."""
    ws.send({"v": True})
    while True:
        op, payload = ws.recv()
        if op == 0x1:
            return payload


def test_a_ping_is_answered_and_a_close_is_closed(fppd):
    """A ping gets a pong with its own payload, and the connection goes on
    working; a close gets a close back, and then the end.

    Coverage, not a red check: no fix is behind it."""
    start(fppd)
    ws = WS()
    ws.send(b"are you there", opcode=0x9)
    assert ws.recv() == (0xA, b"are you there")
    ws.send(b"", opcode=0xA)  # a pong nobody asked for
    assert b'"state"' in state(ws)
    ws.send(struct.pack(">H", 1000), opcode=0x8)
    while ws.recv()[0] != 0x8:  # a state broadcast may come first
        pass
    assert ws.s.recv(1) == b"", "still open after the close"


def test_nonsense_changes_nothing_and_a_huge_frame_is_refused(fppd):
    """Text that is not JSON, or not an object, leaves the lights and the
    connection as they were. A frame that says it is 4 GB long ends that
    connection at once, without waiting for the rest; others go on.

    Coverage, not a red check: no fix is behind it."""
    start(fppd)
    ws, other = WS(), WS()
    before = http("GET", "/json/state")[1]
    for bad in ("{not json", "[1, 2]", "7", ""):
        ws.send(bad)
    assert b'"state"' in state(ws)
    assert http("GET", "/json/state")[1] == before
    ws.s.sendall(bytes([0x81, 0x80 | 127]) + struct.pack(">Q", 1 << 32) + b"abcd")
    began = time.monotonic()
    while ws.s.recv(4096):
        pass
    assert time.monotonic() - began < 3
    assert b'"state"' in state(other)
