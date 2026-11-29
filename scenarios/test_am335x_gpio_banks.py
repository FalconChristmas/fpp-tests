"""Which gpiod chip and line fppd gives each header pin of an AM335x
BeagleBone, checked against the board's own device tree: the kernel names
each line after its header pin (gpio-line-names, "P8_7", "P9_15B"), so for
every pin fppd lists, the line at its gpioChip/gpioLine must carry that
pin's name.

The kernel numbers the four GPIO banks' chips in probe order, not bank
order (a BeagleBone Black on the 7.1 kernel: bank 0, 44e07000.gpio, is
gpiochip3), there is no /sys/class/gpio, and the chip labels are generic
("gpio-0-31"), so the only thing that ties a chip to its bank is the
/sys/bus/gpio/devices link or the line names. nolinenames.c takes the line
names away from fppd (not from the test), as on a SanCloud BBE.

Device only: run with run-local.sh on a BeagleBone Black (P8/P9 headers)
with the device's fppd stopped. Nothing is driven: the test reads the pin
list from GET /api/gpio and gpioinfo, and requests no line.
"""

import re
import subprocess

import pytest

import shims
from am335x import _am335x, pocketbeagle

pytestmark = pytest.mark.skipif(not _am335x() or pocketbeagle(),
                                reason="an AM335x BeagleBone Black")


def dt_line_names():
    """{(header, pin): (chip, line)} from the kernel's line names. A pin
    wired to two pads ("P9_41A", "P9_41B") is left out: fppd lists one."""
    out = subprocess.run(["gpioinfo"], capture_output=True, text=True, check=True).stdout
    names = {}
    chip = None
    for row in out.splitlines():
        m = re.match(r"^gpiochip(\d+) - \d+ lines:", row)
        if m:
            chip = int(m.group(1))
            continue
        m = re.match(r'^\s*line\s+(\d+):\s+"P([89])_(\d+)\b', row)
        if m and chip is not None:
            names[(int(m.group(2)), int(m.group(3)))] = (chip, int(m.group(1)))
    return names


def fppd_pins(fppd):
    pins = {}
    for p in fppd.get("/gpio"):
        m = re.fullmatch(r"P([89])-(\d+)", p["pin"])
        if m:
            pins[(int(m.group(1)), int(m.group(2)))] = (p["gpioChip"], p["gpioLine"])
    return pins


def mismatches(fppd):
    names = dt_line_names()
    if len(names) < 40:
        pytest.skip(f"the device tree names only {len(names)} header lines")
    pins = fppd_pins(fppd)
    both = sorted(set(pins) & set(names))
    assert len(both) >= 40, (len(pins), len(names))
    return [f"P{h}-{n:02d}: fppd {pins[(h, n)]}, kernel {names[(h, n)]}"
            for h, n in both if pins[(h, n)] != names[(h, n)]]


def test_header_pins_map_to_the_kernels_lines(fppd):
    """Control: with the line names fppd maps every bank to its chip by
    name, and every header pin is on the line the kernel names after it."""
    fppd.start()
    bad = mismatches(fppd)
    assert not bad, "\n".join(bad)


def test_header_pins_map_to_the_kernels_lines_without_line_names(fppd):
    """The same with every line unnamed for fppd (nolinenames.c): the banks
    are found from the /sys/bus/gpio/devices links (44e07000.gpio is bank
    0, ...), and every header pin is still on its own line.

    Regression: 542fa1daa (#3189). With no /sys/class/gpio, generic chip
    labels and no line names nothing matched, bbGPIOMap stayed {0,0,0,0},
    and every pin of banks 0, 2 and 3 was put on gpiochip0 (bank 1 on this
    kernel): P8-07 (bank 2, line 2) on gpiochip0 line 2, mmc1_dat2.
    """
    fppd.start(preload=[shims.build("nolinenames.c")])
    bad = mismatches(fppd)
    assert not bad, f"{len(bad)} pins on the wrong line:\n" + "\n".join(bad)
