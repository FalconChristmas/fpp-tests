"""Serial outputs sent from a PRU on an AM62x board (util/BBBPruSerial.cpp,
pru/PRUSerial.asm), for a cape whose line driver hangs off a header pin
with no UART transmit on a PocketBeagle 2.

Device only: run with run-local.sh --host-pru on a PocketBeagle 2 with the
device's own fppd stopped. The scenario stands in its own cape for the
device's (an unsigned EEPROM image in run-local.sh's /home/fpp/media
overlay, put back after) and reads what PRU0 drives on the pin from the
GPIO controller's output register; run-local.sh's stub pinctrl leaves the
pad as it is. Skipped elsewhere.
"""

import ctypes
import mmap
import os
import re
import shutil
import time

import pytest

from am335x import _bind_tree_sources
from bbcape import fake_pru, pixel_output, strings_config, write_string_cape
import cape_eeprom as ee
import pru
from pru import real_pru  # noqa: F401 (a fixture)
from test_am62x_string_pins import consumer, gpio_debugfs

VIRTUAL_EEPROM = "/home/fpp/media/config/cape-eeprom.bin"

# P1-10: line 7 of the 601000.gpio controller on a PocketBeagle 2
P1_10 = (0x601000, 7)


@pytest.fixture
def labelled_cape():
    """A cape whose cape-info labels ttyS2 as wired to P1-10, as a
    PocketBeagle cape with its DMX/Renard driver on P1-10 (UART2 TX on a
    PocketBeagle) does."""
    if not os.path.isdir(os.path.dirname(VIRTUAL_EEPROM)):
        pytest.skip("no /home/fpp/media here")
    saved = VIRTUAL_EEPROM + ".fpp-tests"
    had = os.path.exists(VIRTUAL_EEPROM)
    if had:
        shutil.copyfile(VIRTUAL_EEPROM, saved)
    with open(VIRTUAL_EEPROM, "wb") as f:
        f.write(ee.image(ee.cape_info(**{"tty-labels": {"ttyS2": "P1-10"}})))
    try:
        yield
    finally:
        if had:
            os.replace(saved, VIRTUAL_EEPROM)
        else:
            os.remove(VIRTUAL_EEPROM)


class Line:
    """Samples one GPIO output line's driven level as fast as Python can."""

    def __init__(self, base, bit):
        # writable only because ctypes maps its arrays over writable buffers;
        # nothing is written
        fd = os.open("/dev/mem", os.O_RDWR | os.O_SYNC)
        try:
            self.mm = mmap.mmap(fd, 4096, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE, offset=base)
        finally:
            os.close(fd)
        self.bit = bit

    def edges(self, seconds, away_from=None):
        """[(time, level)] at each change of level, from a first sample.

        Each change is timed halfway between the sample that saw it and the
        one before: one held up by an interrupt then costs half its delay,
        and a clock read before the register, as this once did, put a change
        seen after a preemption that much early. Sampling runs on the last
        CPU at real-time priority, with process `away_from` (fppd) moved off
        it: at 9600 baud fppd's waking for each frame, on the same core,
        held samples up by 100-280 us -- up to most of a bit -- just as the
        frame's first edge went out."""
        reg = (ctypes.c_uint32 * 1024).from_buffer(self.mm)
        cpus = os.sched_getaffinity(0)
        mine = {max(cpus)}
        moved = {}
        if away_from and len(cpus) > 1:
            for tid in os.listdir(f"/proc/{away_from}/task"):
                try:
                    moved[int(tid)] = os.sched_getaffinity(int(tid))
                    os.sched_setaffinity(int(tid), cpus - mine)
                except OSError:
                    pass
        policy, param = os.sched_getscheduler(0), os.sched_getparam(0)
        os.sched_setaffinity(0, mine)
        os.sched_setscheduler(0, os.SCHED_FIFO, os.sched_param(50))
        try:
            out = []
            prev = None
            clock = time.perf_counter
            end = clock() + seconds
            last = clock()
            while True:
                v = (reg[5] >> self.bit) & 1  # OUT_DATA at 0x14
                t = clock()
                if t >= end:
                    break
                if v != prev:
                    out.append(((last + t) / 2, v))
                    prev = v
                last = t
            return out
        finally:
            os.sched_setscheduler(0, policy, param)
            os.sched_setaffinity(0, cpus)
            for tid, was in moved.items():
                try:
                    os.sched_setaffinity(tid, was)
                except OSError:
                    pass


def uart_bytes(edges, baud):
    """Decode 8N1 UART bytes from a line's edges (idle high)."""
    bit = 1.0 / baud
    level_at = lambda t: next((v for tt, v in reversed(edges) if tt <= t), 1)  # noqa: E731
    out = []
    i = 0
    while i < len(edges):
        t, v = edges[i]
        if v == 0 and (i == 0 or edges[i - 1][1] == 1):
            value = 0
            for n in range(8):
                value |= level_at(t + (1.5 + n) * bit) << n
            if level_at(t + 9.5 * bit) == 1:
                out.append(value)
            end = t + 9.9 * bit
            while i < len(edges) and edges[i][0] < end:
                i += 1
            continue
        i += 1
    return bytes(out)


def test_a_serial_output_on_a_pin_with_no_uart_transmit_is_sent_from_a_pru(real_pru, labelled_cape, fppd):
    """A GenericSerial output at 9600 baud on ttyS2, which the cape labels
    as its line driver's pin P1-10 -- on a PocketBeagle 2 a pin with only
    UART receive functions: fppd sends it from PRU0, and the line carries
    the frames, header and channel data, as 8N1 bytes.

    Feature: a896ff396. Since 854a9dd8d such an output was refused, and
    before that its data went out of a UART whose pin nothing had muxed.
    """
    fppd.settings(LogLevel_ChannelOut="info")
    fppd.write("config/co-other.json", {"channelOutputs": [{
        "type": "GenericSerial", "enabled": 1, "startChannel": 1, "channelCount": 4,
        "device": "ttyS2", "speed": 9600, "header": "FPP", "footer": ""}]})
    fppd.start(timeout=60)
    assert "sending on P1-10 from PRU0 at 9600 baud" in fppd.log(), fppd.tail()
    fppd.request("PUT", "/overlays/range/1-4", {"Value": 0x41})
    time.sleep(2)
    try:
        line = Line(*P1_10)
    except OSError as e:
        pytest.skip(f"cannot map the GPIO controller: {e}")
    data = uart_bytes(line.edges(1.5, away_from=fppd.proc.pid), 9600)
    assert b"FPPAAAA" in data, data


def test_a_pru_serial_output_builds_its_program_for_the_am62x(fppd):
    """A BBBSerial DMX output (the PRU bit-banged serial of the older
    capes, run on PRU0) on a PocketBeagle 2 assembles its program for the
    AM62x: its delays count the AM62x PRU's 4 ns clock, so the DMX bits
    come out at 250 kbaud.

    Regression: dcec8a4f2. compileSerial.sh always preprocessed and linked
    for the AM335x (5 ns cycles, its link map), so on a PocketBeagle 2 every
    bit came out a fifth short. A check of the program fppd built: the PRUs
    here never answer (see bbcape.py).
    """
    fake_pru(fppd)
    _bind_tree_sources(fppd.tree)  # compileSerial.sh is run from /opt/fpp/src/pru
    write_string_cape("TestSerialPB2", {"serial": [{"pin": "P2-25"}, {"pin": "P2-27"}]})
    fppd.write("config/co-bbbStrings.json", {"channelOutputs": [{
        "type": "BBBSerial", "subType": "DMX", "enabled": 1, "startChannel": 1,
        "channelCount": 1024, "device": "TestSerialPB2", "pinoutVersion": "1.x",
        "outputs": [{"outputNumber": 0, "startChannel": 1, "channelCount": 512},
                    {"outputNumber": 1, "startChannel": 513, "channelCount": 512}]}]})
    fppd.start(timeout=60)
    fppd.wait_for(lambda: os.path.exists("/tmp/FalconSerial.out"), timeout=30,
                  what=f"the serial program to build ({fppd.tail()})")
    with open("/tmp/FalconSerial.asm") as f:
        asm = f.read()
    delays = re.findall(r"\(\(ns(?: / 2)?\) / (\d+)\)", asm)
    assert delays, "no delay macros in the program"
    assert set(delays) == {"4"}, f"delays divide ns by {sorted(set(delays))}, not the AM62x's 4"


STRING_PINS = ["P2-25", "P2-10"]  # as test_am62x_bbb48string.py
RING, RING_ENTRIES, TAIL = 0x100, 1024, 0x0C  # util/BBBPruSerial.cpp, in PRU0's data RAM


def not_a_ring_entry(word):
    """Anything but an 8N1 character: 10 bits, the count in bits 16-23
    (BBBPruSerial::frame()) and nothing above. Zero is not one either: the
    ring is zero only where it has not been written yet."""
    return (word >> 16) != 10


def test_a_pru_serial_output_keeps_its_ring_while_strings_run_on_the_other_pru(real_pru, labelled_cape, fppd):
    """A GenericSerial output sent from PRU0 (as the test above), alongside
    a BBB48String output on PRU1 with a chase that changes its frame all
    the time: once the serial ring in PRU0's data RAM has gone all the way
    round, every word of it is an 8N1 character.

    Regression: efd1245b8. BBB48String put the part of its frame past PRU1's data
    RAM (from byte 7624; every frame of four byte lanes or more has one, the
    frame being at least 2400 bytes a lane) into PRU0's data RAM from
    0x200, over the ring: each changed frame overwrote characters still
    queued there, which the PRU then skipped (an entry of zeros) or sent as
    pixel data, and the entries showed as stray pixels (GH #3289). The
    strings here are 10 pixels (the test cape is unlicensed, which caps them
    at 50), so what landed in the ring was 1976 bytes of zeros. The line
    itself is not decoded: sampled from Python it misreads a few packets in
    80 with no string output at all.
    """
    held = [p for p in STRING_PINS if consumer(gpio_debugfs(), p)]
    if held:
        pytest.skip(f"{held} are held on this board")
    _bind_tree_sources(fppd.tree)
    fppd.settings(LogLevel_ChannelOut="info")
    write_string_cape("TestWS2", {"outputs": [{"pin": p} for p in STRING_PINS]})
    fppd.write("config/co-bbbStrings.json",
               strings_config("BBB48String", "TestWS2", [pixel_output(0, 10, 0), pixel_output(1, 10, 30)]))
    fppd.write("config/co-other.json", {"channelOutputs": [{
        "type": "GenericSerial", "enabled": 1, "startChannel": 5001, "channelCount": 16,
        "device": "ttyS2", "speed": 9600, "header": "FPP", "footer": ""}]})
    fppd.start(timeout=90)
    assert "sending on P1-10 from PRU0 at 9600 baud" in fppd.log(), fppd.tail()
    fppd.command("Test Start", "25", "RGB Chase", "1-60", "FF0000-00FF00-0000FF")
    fppd.request("PUT", "/overlays/range/5001-5016", {"Value": 0x41})
    with pru.Pruss() as p:
        # the ring wraps every ~3 s here (19 characters a frame, 20 frames
        # a second); from then on no word of it should be zero
        prev, laps, scans = p.dram(0, TAIL), 0, 0
        bad = {}
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and scans < 40:
            tail = p.dram(0, TAIL)
            laps += tail < prev
            prev = tail
            if laps:
                scans += 1
                for n in range(RING_ENTRIES):
                    w = p.dram(0, RING + 4 * n)
                    if not_a_ring_entry(w):
                        bad.setdefault(RING + 4 * n, w)
            time.sleep(0.05)
        running = not p.halted(1)
    fppd.command("Test Stop")
    assert running, "the string program is not running on PRU1"
    assert scans, f"the serial ring did not go round in 15 s (tail {prev})"
    assert not bad, (f"{len(bad)} words of PRU0's ring are not ring entries, e.g. "
                     + ", ".join(f"{a:#x}: {w:#010x}" for a, w in sorted(bad.items())[:6]))
