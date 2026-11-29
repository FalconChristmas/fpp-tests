"""The PRU DDR region of an AM62x board (the reserved 0x8f000000 area the
PRUs read frames from) as the PRU sees it: read by the test through its own
non-cacheable /dev/mem mapping, which goes to DDR as the PRU does, past any
CPU cache.

Device only: run with run-local.sh --host-pru on a PocketBeagle2 with the
device's own fppd stopped. Skipped elsewhere.
"""

import mmap
import os
import time

import pytest

from am335x import _bind_tree_sources
from bbcape import pixel_output, strings_config, write_string_cape
import pru
from pru import real_pru  # noqa: F401 (a fixture)
from test_am62x_string_pins import consumer, gpio_debugfs

PINS = ["P2-25", "P2-10"]
ADDRESS_DMA, RESPONSE = 0, 8  # BBB48StringData, in PRU1's data RAM
PIXELS = 50  # an unsigned cape is licensed for 0 outputs: 50 pixels a port
SIZE = PIXELS * 3 * 4  # a 32-bit lane word per byte slot
CHANGES = 8  # white/black pairs: a stale line shows in some reads, not all
FRAME_IN_DRAM = 512  # where BBB48String copies the frame's first 7.5KB


def ddr(address, size):
    """`size` bytes of DDR at physical `address`, through an O_SYNC (so
    non-cacheable) mapping: what is in DDR, not in a CPU cache."""
    page = address & ~0xFFF
    fd = os.open("/dev/mem", os.O_RDONLY | os.O_SYNC)
    try:
        mm = mmap.mmap(fd, size + (address - page), mmap.MAP_SHARED, mmap.PROT_READ, offset=page)
    finally:
        os.close(fd)
    try:
        return bytes(mm[address - page:address - page + size])
    finally:
        mm.close()


def test_a_bbb48string_frame_reaches_ddr_as_written(real_pru, fppd):
    """Two 50 pixel BBB48String strings on PRU1, lit white and black in
    turn, eight times each: 0.4 s into each colour, both frame buffers PRU1
    is handed (the DDR addresses it reads from) hold in DDR the frame fppd
    sent, as fppd also copies it into PRU1's data RAM -- every bit lane of
    both strings set for white, none for black.

    Regression: 6068d985b. On the AM62x the region was mapped through the
    cacheable /dev/mem mapping, and the A53 allocates on write, so parts of
    fppd's frames sat dirty in its cache while DDR, which the PRU reads,
    kept an older one (10 to 18 of the 32 reads stale): the PRU sent stale
    data.
    """
    held = [p for p in PINS if consumer(gpio_debugfs(), p)]
    if held:
        pytest.skip(f"{held} are held on this board")
    _bind_tree_sources(fppd.tree)
    write_string_cape("TestDDR", {"outputs": [{"pin": p} for p in PINS]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestDDR", [pixel_output(0, PIXELS, 0), pixel_output(1, PIXELS, PIXELS * 3)]))
    fppd.start(timeout=90)
    fppd.command("Test Start", "1000", "RGB Single Color", "*", "#000000")
    seen = {}
    with pru.Pruss() as p:
        fppd.wait_for(lambda: not p.halted(1) and p.dram(1, RESPONSE) == 1, timeout=30, what="PRU1 to take frames")
        addrs = set()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and len(addrs) < 2:
            addrs.add(p.dram(1, ADDRESS_DMA))
            time.sleep(0.003)
        assert len(addrs) == 2, f"PRU1 was handed {sorted(map(hex, addrs))}, not two buffers"
        for n, colour in enumerate(("#FFFFFF", "#000000") * CHANGES):
            fppd.command("Test Start", "1000", "RGB Single Color", "*", colour)
            time.sleep(0.4)
            # the frame's start as fppd also copies it into PRU1's data RAM
            # (Device memory, so never held in a cache): what DDR must hold
            sent = p.read(pru.DRAM[1] + FRAME_IN_DRAM, SIZE)
            for a in sorted(addrs):
                seen[(n, colour, a)] = (sent, ddr(a, SIZE))
    fppd.command("Test Stop")
    # one 32-bit word per byte slot, a bit per GPIO lane: both strings' lanes
    # set for white, none for black
    for (n, colour, a), (sent, got) in seen.items():
        lit = sent.count(0) < len(sent)
        assert lit == (colour == "#FFFFFF"), f"PRU1's data RAM held {sent.hex()} for {colour}"
    wrong = {f"{n}:{c}@{hex(a)}": got.hex() for (n, c, a), (sent, got) in seen.items() if got != sent}
    assert not wrong, f"DDR held other than the frame fppd sent in {len(wrong)} of {len(seen)} reads: {wrong}"
