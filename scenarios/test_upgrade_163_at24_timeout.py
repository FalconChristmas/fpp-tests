"""Upgrade 163 adds at24.write_timeout=1000 to a Raspberry Pi's kernel
command line, so a cape EEPROM emulated in a microcontroller's flash can
be written: it holds the bus while a flash sector erases, longer than
at24's default 25 ms. Takes effect at the next boot.
"""

import pytest

from fppinit import fppinit  # noqa: F401 -- the fixture
from test_upgrade_steps import boot_write, step

CMDLINE = "console=serial0,115200 console=tty1 root=/dev/mmcblk0p2 rootfstype=ext4 rootwait\n"


def test_upgrade_163_adds_the_at24_write_timeout_once(fppinit):
    """On a Pi the step appends at24.write_timeout=1000 to the one line of
    cmdline.txt (the firmware reads only the first line), keeping what was
    there; a second run leaves it as it is.

    Regression: eb7d55b14 (the step itself). Nothing set the timeout on an
    existing Pi, so writing an emulated cape EEPROM failed.
    """
    fppinit.root_file("/etc/fpp/platform", "Raspberry Pi\n")
    boot_write(fppinit, "cmdline.txt", CMDLINE)
    r, out = step(fppinit, 163)
    assert r.returncode == 0, out[-2000:]
    got = fppinit.boot_file("cmdline.txt")
    assert got == CMDLINE.rstrip("\n") + " at24.write_timeout=1000\n", f"cmdline.txt now:\n{got!r}\n{out[-2000:]}"
    r, out = step(fppinit, 163)
    assert r.returncode == 0, out[-2000:]
    assert fppinit.boot_file("cmdline.txt") == got, "a second run changed cmdline.txt again"


@pytest.mark.parametrize("platform, cmdline", [
    ("Raspberry Pi", CMDLINE.rstrip("\n") + " at24.write_timeout=500\n"),
    ("BeagleBone Black", CMDLINE),
])
def test_upgrade_163_leaves_a_set_timeout_and_other_boards_alone(fppinit, platform, cmdline):
    """A timeout the user set is kept, and a board that is not a Pi (whose
    kernel command line is not cmdline.txt) is not touched."""
    fppinit.root_file("/etc/fpp/platform", platform + "\n")
    boot_write(fppinit, "cmdline.txt", cmdline)
    r, out = step(fppinit, 163)
    assert r.returncode == 0, out[-2000:]
    assert fppinit.boot_file("cmdline.txt") == cmdline, out[-2000:]
