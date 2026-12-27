"""A sequence keeps its own time while network input arrives that asks to be
sent out at once: DDP packets with the push flag, E1.31 sync packets and
ArtSync."""

import os
import struct
import time

import pytest

from fseq import unique_frames, write_fseq
from packets import ACN_ID, ARTNET_PORT, DDP_PORT, E131_PORT, Sender, artdmx, ddp, e131
from show import playlist, sequence_entry
from test_bridge_inputs import (ARTNET_SIZE, ARTNET_UNIVERSE, CHANNELS, E131_SIZE, OUT_PORT, region, setup,
                                wait_output)
from udp import Listener

STEP = 0.05  # 20 frames a second
DDP_OFFSET, DDP_DATA = 600, bytes([0xE0]) * 30
ART_SYNC = b"Art-Net\0" + struct.pack("<H", 0x5200) + bytes([0, 14, 0, 0])


def e131_sync(seq, universe=1):
    """An E1.31 (2016) universe synchronization packet: 49 bytes."""
    framing = struct.pack(">HIBHH", 0x7000 | 11, 0x00000001, seq & 0xFF, universe, 0)
    return (struct.pack(">HH", 0x0010, 0x0000) + ACN_ID + struct.pack(">HI", 0x7000 | 33, 0x00000008)
            + b"fpp-tests-cid-01" + framing)


INPUT = {
    "data only": lambda n: [
        (ddp(DDP_OFFSET, DDP_DATA, push=False, seq=n % 15 + 1), DDP_PORT),
        (e131(10, bytes([0xE0]) * E131_SIZE, seq=n), E131_PORT),
        (artdmx(ARTNET_UNIVERSE, bytes([0xE0]) * ARTNET_SIZE, seq=n % 255 + 1), ARTNET_PORT)],
    "DDP push": lambda n: [(ddp(DDP_OFFSET, DDP_DATA, seq=n % 15 + 1), DDP_PORT)],
    "E1.31 sync": lambda n: [(e131_sync(n), E131_PORT)],
    "ArtSync": lambda n: [(ART_SYNC, ARTNET_PORT)],
}


def play_with_input(fppd, master, packets):
    """Plays a sequence in which every frame carries its number, for 2 s by
    itself and 3 s with `packets` coming in 20 times a second. Returns the
    output during the input, as (time, frame number, data), and how many
    frames the sequence moved from its place meanwhile. That place is taken
    from the last time each frame went out, its regular one."""
    setup(fppd)
    if master:
        fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes="127.0.0.2", MultiSyncUnicast="0")
    frames = unique_frames(400, CHANNELS)
    write_fseq(os.path.join(fppd.media, "sequences", "Show.fseq"), frames, step_ms=int(STEP * 1000))
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")]))
    with Listener(OUT_PORT) as out:
        fppd.start()
        fppd.command("Start Playlist", "Show", "false", "false")
        wait_output(fppd, out, lambda f: f in frames, "the sequence")
        time.sleep(2)
        begin = time.monotonic()
        with Sender(packets, interval=STEP):
            time.sleep(3)
        end = time.monotonic()
        with out.lock:
            seen = [(t, int.from_bytes(data[:3], "big") - 1, data)
                    for t, data in out.packets if len(data) == CHANNELS and any(data)]

    sent_last = {number: t for t, number, _ in seen}

    def place(since, until):
        ahead = [number - t / STEP for number, t in sent_last.items() if since <= t < until]
        assert len(ahead) >= 10, ahead
        return sum(ahead) / len(ahead)

    during = [s for s in seen if begin <= s[0] < end]
    moved = place(end - 1, end) - place(begin - 1, begin)
    print(f"{moved:+.2f} frames, {len(during) / (end - begin):.1f} packets a second")
    return during, moved, frames


@pytest.mark.parametrize("sent", list(INPUT))
@pytest.mark.parametrize("master", [False, True], ids=["player", "MultiSync-master"])
def test_ignored_input_leaves_a_sequence_alone(fppd, master, sent):
    """With Bridge Data Priority at its default, input that comes in while a
    sequence plays is ignored: the sequence stays in its place and nothing
    more is sent. "data only" is the control, input that asks for nothing.

    Regression: 53b8f1942b. Each push or sync packet forced an output, and
    each forced output moved the sequence one frame on. A MultiSync master
    played at 35 frames a second instead of 20; a player without MultiSync
    held frames back again and stayed about 2 ahead."""
    during, moved, frames = play_with_input(fppd, master, INPUT[sent])
    assert all(data in frames for _, _, data in during), "the input got onto the sequence's channels"
    assert abs(moved) < 0.5, f"{sent}: the sequence is {moved:+.1f} frames from its place after 3 s"
    assert len(during) < 3 * 20 * 1.2, f"{sent}: {len(during)} outputs in 3 s of a 20 fps sequence"


@pytest.mark.parametrize("master", [False, True], ids=["player", "MultiSync-master"])
def test_pushed_data_over_a_sequence_goes_out_at_once_and_leaves_its_speed(fppd, master):
    """With Bridge Data Priority "Prioritize Bridge", each DDP push has its
    data sent at once, between the sequence's own frames, and the sequence
    stays in its place.

    Regression: 53b8f1942b, as above."""
    fppd.settings(bridgeDataPriority="Prioritize Bridge")
    during, moved, _ = play_with_input(fppd, master, INPUT["DDP push"])
    bridged = [s for s in during if region(s[2], DDP_OFFSET + 1, len(DDP_DATA)) == DDP_DATA]
    assert len(bridged) > 3 * 20 * 1.5, f"{len(bridged)} outputs with the pushed data in 3 s: the pushes waited"
    assert abs(moved) < 0.5, f"the sequence is {moved:+.1f} frames from its place after 3 s"
