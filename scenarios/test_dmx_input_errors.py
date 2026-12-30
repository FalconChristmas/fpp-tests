"""DMX input as a serial port really gives it: a frame in pieces, more slots
than are configured, and packets on the same line that are not channel data.

A whole frame in one read is in test_bridge_inputs.py."""

import contextlib
import os
import threading
import time

import pytest

from serial import PtyReader
from test_bridge_inputs import OUT_PORT, raw_output, region, udp_outputs, wait_output
from udp import Listener

START, COUNT = 501, 100


@contextlib.contextmanager
def dmx(fppd, *packets):
    """fppd with a DMX input on START.., COUNT, being sent `packets` over and
    over: each a list of pieces, written 0.3 ms apart, 30 ms from the next.
    Yields (receiver of the output, device)."""
    with PtyReader() as pty, Listener(OUT_PORT) as out:
        fppd.write("config/co-universes.json", udp_outputs())
        fppd.write("config/co-other.json", raw_output())
        fppd.write("config/ci-dmx.json", {"channelInputs": [{
            "type": "dmx", "enabled": 1, "device": pty.device, "startAddress": START, "channelCount": COUNT}]})
        fppd.start()
        stop = threading.Event()

        def sender():
            while not stop.is_set():
                for pieces in packets:
                    for p in pieces:
                        os.write(pty.master, p)
                        end = time.perf_counter() + 0.0003
                        while time.perf_counter() < end:
                            pass
                    stop.wait(0.03)

        t = threading.Thread(target=sender, daemon=True)
        t.start()
        try:
            yield out, pty.device
        finally:
            stop.set()
            t.join()


def pieces(data, size):
    return [data[i:i + size] for i in range(0, len(data), size)]


def frames(out, seconds=2):
    """The frames sent in the next `seconds`."""
    since = time.monotonic()
    time.sleep(seconds)
    with out.lock:
        return [p for t, p in out.packets if t >= since]


def test_a_frame_in_pieces_fills_its_channels_and_no_more(fppd):
    """A 512-slot frame read 48 bytes at a time lands whole on the input's
    100 channels, and the slots past them on none.

    Coverage, not a red check: no fix is behind it."""
    slots = bytes(i % 200 + 20 for i in range(512))
    with dmx(fppd, pieces(b"\x00" + slots, 48)) as (out, _):
        frame = wait_output(fppd, out, lambda f: region(f, START, COUNT) == slots[:COUNT],
                            "the whole frame on channels 501-600")
        assert not any(frame[:START - 1]) and not any(frame[START - 1 + COUNT:]), "DMX data outside its channels"
        for f in frames(out):
            assert not any(f[START - 1 + COUNT:]), "a slot past the 100th reached a channel"


# 0xCC is RDM, device management, on the same pair of wires.
@pytest.mark.parametrize("size", [
    200,
    pytest.param(24, marks=pytest.mark.xfail(
        strict=True, raises=AssertionError,
        reason="fpp bug: the DMX input drops a packet with another start code only as far as the read it began in; "
               "the next read of it is taken for more slots of the frame before")),
])
def test_packets_that_are_not_channel_data_are_kept_off_the_channels(fppd, size):
    """A desk sending 40 slots, and between its frames a packet with another
    start code: read whole (the control) or in pieces, it changes no channel
    and is counted as an error."""
    slots = bytes([90] * 40)
    with dmx(fppd, [b"\x00" + slots], pieces(b"\xcc" + bytes([33] * 100), size)) as (out, device):
        wait_output(fppd, out, lambda f: region(f, START, 40) == slots, "the desk's 40 slots")
        got = {bytes(region(f, START, COUNT)) for f in frames(out)}
        row = [u for u in fppd.get("/fppd/e131stats")["universes"] if str(u["id"]) == device][0]
        assert int(row["errors"]) > 0, row
        assert got == {slots + bytes(COUNT - 40)}, "the other packet's bytes reached the channels"
