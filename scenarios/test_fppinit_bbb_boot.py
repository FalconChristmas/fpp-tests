"""A 32-bit BeagleBone's own boot steps (PLATFORM_BBB) in the fppinit
sandbox: the bootloader on a BeagleBone Black's eMMC and the power LED. In
Docker with a BeagleBone build of fppinit (fppinit.py).

The eMMC is a plain file in the sandbox's own /dev and the installer a stub
that records it was run: no device is read or written.
"""

import os

import pytest

from fppinit import fppinit  # noqa: F401 -- the fixture
from test_fppinit import assert_clean

pytestmark = pytest.mark.fppinit_board("bbb")

INSTALLER = "/opt/fpp/bin.bbb/bootloader/install.sh"
SEEK = 384 * 1024  # where install.sh writes u-boot-dtb.img


def beaglebone(sb, emmc=None):
    """i2cset recorded, the installer a recorder, and, with `emmc`, a
    BeagleBone Black whose eMMC holds that (a PocketBeagle has none)."""
    sb.stub_if_missing("/usr/sbin/i2cset")
    sb.root_file(INSTALLER, "#!/bin/sh\necho installer >> /fppinit-calls.log\n")
    if emmc is not None:
        sb.write_bytes("tmp/emmc", emmc)
        sb.device_file("mmcblk1", os.path.join(sb.media, "tmp", "emmc"))


@pytest.mark.parametrize("old", [False, True], ids=["fpps", "older"])
def test_a_beaglebone_gets_fpps_bootloader_once(fppinit, old):
    """A BeagleBone Black with another U-Boot on its eMMC has FPP's installed
    and is flagged for a reboot. With the image FPP ships where the installer
    puts it, the boot installs nothing and asks for nothing: a check that
    did not know its own image would write the bootloader at every boot,
    and one power cut there leaves a board that doesn't start."""
    with open(os.path.join(fppinit.tree, "bin.bbb/bootloader/u-boot-dtb.img"), "rb") as f:
        image = f.read()
    if old:
        image = image.replace(b"U-Boot 2022.04-", b"U-Boot 2019.04-")
    beaglebone(fppinit, emmc=b"\0" * SEEK + image)
    fppinit.write("settings", 'volume = "63"\n')
    assert_clean(fppinit.run("configureBBB"))
    assert ("installer" in fppinit.calls()) is old, fppinit.calls()
    assert ('rebootFlag = "1"' in fppinit.media_file("settings")) is old, fppinit.media_file("settings")
    assert 'volume = "63"' in fppinit.media_file("settings")
