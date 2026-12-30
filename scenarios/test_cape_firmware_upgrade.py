"""scripts/upgradeCapeFirmware: what a cape's EEPROM holds after an upgrade
that is refused, given a bad file, unable to write, or cut short, and whether
the backup it makes brings the cape back.

The EEPROM is the only copy of what the cape is and of its licence, so an
upgrade that goes wrong has to leave the old one, or say that it didn't. The
script runs as the Cape Info page runs it, in the fppinit sandbox
(fppinit.py), on a virtual EEPROM (config/cape-eeprom.bin) unless it says
otherwise. What the images mean is test_cape_identity.py's.

Coverage, not red checks: no fix is behind any of these.
"""

import errno
import os

import pytest

import cape_eeprom as ee
import shims
from fppinit import fppinit  # noqa: F401 -- the fixture
from test_cape_detect import cape_info

EEPROM = "config/cape-eeprom.bin"
IMAGE = "upload/fpp-tests-image.bin"
HOME = "/home/fpp/media/"
SIGNATURE = ("KEY123", b"S" * 64)


def cape(name, **kw):
    """An image of cape `name`, whose cape-info names it too."""
    return ee.image(ee.cape_info(name=name, id=name), name=name, files={"readme.txt": name * 300}, **kw)


def preload(sb, shim, **env):
    """The start of a command line that runs the rest with `shim`."""
    with open(shims.build(shim), "rb") as f:
        sb.write_bytes("shim.so", f.read())
    return ["/usr/bin/env", "LD_PRELOAD=/home/fpp/media/shim.so",
            "ASAN_OPTIONS=verify_asan_link_order=0:detect_leaks=0", *(f"{k}={v}" for k, v in env.items())]


def upgrade(sb, image, *args, using=()):
    """Upgrade with `image` (bytes, or a path). Returns the EEPROM after it,
    and what the user was told."""
    if isinstance(image, bytes):
        sb.write_bytes(IMAGE, image)
        image = HOME + IMAGE
    r = sb._run([*using, "/opt/fpp/scripts/upgradeCapeFirmware", *args, image], timeout=180, media_home=True)
    return read(sb, EEPROM), r.stdout + r.stderr


def no_detection(sb):
    """The cape detection the script ends with finds nothing, at once: the
    real one looks for an I2C EEPROM for 15 s first, and what the EEPROM
    holds is settled before it."""
    sb.root_file("/opt/fpp/src/fppcapedetect", "#!/bin/sh\nexit 0\n")


def read(sb, rel):
    with open(os.path.join(sb.media, rel), "rb") as f:
        return f.read()


def backups(sb):
    d = os.path.join(sb.media, "upload")
    return sorted(f"upload/{f}" for f in os.listdir(d) if f.startswith("cape-eeprom-Backup-"))


def test_an_image_for_another_cape_is_refused_and_changes_nothing(fppinit):
    """Without force, another cape's image leaves the EEPROM as it was, byte
    for byte, and names both capes in the lines the page asks about
    (ParseCapeFirmwareMismatch() in fpp.js). The control: with force it goes on."""
    no_detection(fppinit)
    old = cape("CapeA", signature=SIGNATURE)
    fppinit.write_bytes(EEPROM, old)
    after, out = upgrade(fppinit, cape("CapeB"))
    assert after == old, out
    lines = [line.strip() for line in out.splitlines() if line.strip()]
    at = lines.index("Cape does not match new firmware.")
    assert lines[at + 1].startswith("Cape: CapeA") and lines[at + 2].startswith("Firmware: CapeB"), out
    assert "Upgrade Complete" not in out, out
    after, out = upgrade(fppinit, cape("CapeB"), "force")
    assert after[6:32].rstrip(b"\0") == b"CapeB" and "Upgrade Complete" in out, out


def test_the_backup_of_a_forced_upgrade_brings_the_old_cape_back(fppinit):
    """Another cape's image forced over a cape by mistake: the backup
    made first is the old EEPROM byte for byte, and restoring it, as the
    page's Restore does, gives the old cape back with its serial."""
    old = cape("CapeA", serial="A-0001", extras={"cs": "0123456789abcdef"})
    fppinit.write_bytes(EEPROM, old)
    _, out = upgrade(fppinit, cape("CapeB", serial="B-SAMPLE"), "force")
    assert cape_info(fppinit)["name"] == "CapeB", f"the mistake was made (precondition)\n{out}"
    made = backups(fppinit)
    assert len(made) == 1 and read(fppinit, made[0]) == old, made
    after, out = upgrade(fppinit, HOME + made[0], "force")
    assert after.startswith(old), f"the EEPROM is not the one backed up:\n{out}"
    info = cape_info(fppinit)
    assert info["name"] == "CapeA" and info["serialNumber"] == "A-0001", info


@pytest.mark.parametrize("blank", [False, True], ids=["a-cape", "a-blank-eeprom"])
def test_an_image_that_is_not_there_changes_nothing(fppinit, blank):
    """The file to flash has gone, or can't be read: the EEPROM is as it was
    and nothing says the upgrade worked."""
    no_detection(fppinit)
    old = b"\xff" * 4096 if blank else cape("CapeA")
    fppinit.write_bytes(EEPROM, old)
    after, out = upgrade(fppinit, HOME + "upload/gone.bin")
    assert after == old, out
    assert "Upgrade Complete" not in out and "Finished" not in out, out


BAD = {
    # a download that stopped part way through the cape's files
    "cut-short": lambda new: new[:-200],
    "not-an-image": lambda new: b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 8,
}


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: upgradeCapeFirmware never looks whether the new file is a whole EEPROM image")
@pytest.mark.parametrize("bad", BAD)
def test_a_damaged_image_is_not_flashed(fppinit, bad):
    """An image cut short, or a file that is no image at all, chosen by
    mistake and confirmed: the cape's EEPROM is left as it was. The control:
    the whole image goes on.

    The page flashes a download of 72 bytes or more even when wget failed."""
    no_detection(fppinit)
    old, new = cape("CapeA", signature=SIGNATURE), cape("CapeA", location="2")
    fppinit.write_bytes(EEPROM, old)
    after, out = upgrade(fppinit, new, "force")
    if after == old or "Upgrade Complete" not in out:
        pytest.fail(f"the whole image was not flashed (precondition)\n{out}")
    fppinit.write_bytes(EEPROM, old)
    after, out = upgrade(fppinit, BAD[bad](new), "force")
    assert after == old, f"it was flashed, and the user told:\n{out[:1500]}"


WRITES = {
    # nothing gets written: a jumper on the cape
    "write-protected": (errno.ETIMEDOUT, 0),
    # the virtual EEPROM's disk fills part way
    "disk-full": (errno.ENOSPC, 100),
}


@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: upgradeCapeFirmware ignores fwrite()'s answer when it upgrades in place")
@pytest.mark.parametrize("why", WRITES)
def test_an_upgrade_that_cannot_write_does_not_say_it_is_complete(fppinit, why):
    """The EEPROM can't be written, or not all of it: the user isn't told
    that the upgrade is complete. The control: a blank EEPROM that can't be
    written says so."""
    no_detection(fppinit)
    code, after_bytes = WRITES[why]
    env = {"EEPROMWP_FILE": HOME + EEPROM, "EEPROMWP_ERRNO": code}
    fppinit.write_bytes(EEPROM, b"\xff" * 8192)
    _, out = upgrade(fppinit, cape("CapeA"), using=preload(fppinit, "eepromwp.c", **env))
    if "ERROR: could not write" not in out:
        pytest.fail(f"the blank one doesn't say so (precondition)\n{out}")
    old, new = cape("CapeA"), cape("CapeA", location="2")
    fppinit.write_bytes(EEPROM, old)
    after, out = upgrade(fppinit, new, using=preload(fppinit, "eepromwp.c", EEPROMWP_AFTER=after_bytes, **env))
    if "Found Cape" not in out:
        pytest.fail(f"it did not get as far as writing (precondition)\n{out}")
    assert "Upgrade Complete" not in out, out


def test_an_upgrade_cut_short_is_put_right_by_its_backup(fppinit):
    """The power goes at any moment of an upgrade: a backup of the old
    EEPROM is there, whole, and restoring it brings the cape and its
    signature back.

    cutsave.c ends the script after each write in turn."""
    no_detection(fppinit)
    old = cape("CapeA", serial="A-0001", signature=SIGNATURE, extras={"cs": "0123456789abcdef"})
    new = cape("CapeB")

    def once(at):
        for f in backups(fppinit) if os.path.isdir(os.path.join(fppinit.media, "upload")) else []:
            os.unlink(os.path.join(fppinit.media, f))
        fppinit.write_bytes(EEPROM, old)
        fppinit.write("cutsave.log", "")
        return upgrade(fppinit, new, "force", using=preload(
            fppinit, "cutsave.c", CUTSAVE_FILE=HOME + EEPROM, CUTSAVE_LOG=HOME + "cutsave.log", CUTSAVE_AT=at))

    _, out = once(0)
    steps = fppinit.media_file("cutsave.log").splitlines()
    assert len(steps) > 6 and "Upgrade Complete" in out, f"the upgrade's writes were seen (precondition): {steps}\n{out}"
    broke = 0
    for at in range(1, len(steps) + 1):
        cut, out = once(at)
        assert "Upgrade Complete" not in out, f"cut after step {at} (precondition)\n{out}"
        broke += cut != old
        made = backups(fppinit)
        assert len(made) == 1 and read(fppinit, made[0]) == old, f"cut after step {at} of {len(steps)}: {made}"
        after, out = upgrade(fppinit, HOME + made[0], "force")
        assert after.startswith(old), f"cut after step {at} of {len(steps)} ({steps[at - 1]}), then restored:\n{out}"
    assert broke, "a cut left the EEPROM part way (precondition)"


def test_a_board_with_no_eeprom_gets_a_virtual_one_only_from_fpps_own_images(fppinit):
    """A Pi with no cape: one of FPP's images becomes its virtual EEPROM,
    whole, and the cape is detected from it. A file from anywhere else is
    refused, and leaves no EEPROM behind."""
    fppinit.write_bytes(IMAGE, cape("CapeA"))
    r = fppinit._run(["/opt/fpp/scripts/upgradeCapeFirmware", HOME + IMAGE], timeout=180, media_home=True)
    assert "Could not find EEPROM" in r.stdout and not fppinit.media_exists(EEPROM), r.stdout + r.stderr
    shipped = "capes/pi/PiHat-eeprom.bin"
    after, out = upgrade(fppinit, "/opt/fpp/" + shipped)
    with open(os.path.join(fppinit.tree, shipped), "rb") as f:
        assert after == f.read(), out
    assert "Finished, please reboot" in out, out
    assert cape_info(fppinit)["name"], out
