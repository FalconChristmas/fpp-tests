"""The PocketBeagle 2 identity EEPROM checks and repairs that run before an
image is flashed to eMMC (capes/drivers/bb64): check_pb2_eeprom.sh, and the
fix_pb2*_eeprom.sh merges it calls.

The scripts take their sysfs paths from the environment (PB2_EEPROM,
PB2_EMMC_TYPE, PB2_I2CDEV, PB2_ADCDEV, PB2_MODEL), so each scenario hands
them fixtures shaped like the board's sysfs: an EEPROM file of the
emulated 24c32's 4 KB, the eMMC's device type, the i2c client directories.
No fppd; runs anywhere bash, xxd and python3 are (Docker, a device).
"""

import os
import re
import shutil
import subprocess

import pytest

BB64 = os.path.join(os.environ.get("FPP_TREE", "/opt/fpp"), "capes", "drivers", "bb64")

# A factory-programmed industrial board's first 64 bytes, as fix_pb2i_eeprom.sh
# carries them, with its unit number (50..55) "005692".
PB2I = bytes.fromhex(
    "aa5533ee013700102e00504f434b4554"
    "424541474c3241314930413130303030"
    "49304130413130303031303432365042"
    "3249303035363932110200a812feffff")


def board(tmp_path, eeprom=None, emmc=True, i2c=True, adc=True):
    """Fixtures for one board: returns the scripts' environment."""
    env = dict(os.environ, LC_ALL="C")
    model = tmp_path / "model"
    model.write_bytes(b"BeagleBoard.org PocketBeagle2\0")
    env["PB2_MODEL"] = str(model)
    dev = tmp_path / "0-0050"
    if i2c:
        dev.mkdir()
    env["PB2_I2CDEV"] = str(dev)
    env["PB2_EEPROM"] = str(dev / "eeprom")
    if eeprom is not None:
        (dev / "eeprom").write_bytes(eeprom)
    adcdev = tmp_path / "0-0020"
    adcdev.mkdir()
    if adc:
        (adcdev / "driver").mkdir()
    env["PB2_ADCDEV"] = str(adcdev)
    emmc_type = tmp_path / "mmcblk0-type"
    if emmc:
        emmc_type.write_text("MMC\n")
    env["PB2_EMMC_TYPE"] = str(emmc_type)
    return env


def blank(n=4096):
    return b"\xff" * n


def run(script, env, *args):
    if not shutil.which("xxd"):
        pytest.skip("needs xxd")
    path = os.path.join(BB64, script)
    if not os.path.exists(path):
        pytest.fail(f"{script} is not in the tree")
    with open(path) as f:
        if "PB2_EEPROM" not in f.read():
            # it would write the real /sys/bus/i2c/devices/0-0050/eeprom
            pytest.fail(f"{script} takes no fixture EEPROM (PB2_EEPROM); not run")
    # errors="replace": a refusal can quote raw 0xFF bytes from the EEPROM
    return subprocess.run(["bash", path, *args], env=env, capture_output=True, text=True,
                          errors="replace", timeout=120)


def unit(data):
    return data[50:56].decode("ascii", "replace")


def test_a_blank_industrial_eeprom_gets_the_industrial_identity(tmp_path):
    """fix_pb2i_eeprom.sh on an EEPROM that was never programmed writes the
    industrial board's identity -- the AA55 header, board ID PB2I -- with a
    unit number of its own (six digits, the lead one 2-9, which the factory
    never issues).

    Regression: a711a2cad. There was only the base board's fix script, so
    an industrial board with a blank EEPROM could only be stamped as a
    PB20, which u-boot then brings up on half its RAM.
    """
    env = board(tmp_path, blank())
    r = run("fix_pb2i_eeprom.sh", env)
    assert r.returncode == 0, r.stderr
    data = (tmp_path / "0-0050" / "eeprom").read_bytes()
    assert data[:2] == b"\xaa\x55" and data[46:50] == b"PB2I", data[:64].hex(" ")
    assert re.fullmatch(r"[2-9][0-9]{5}", unit(data)), unit(data)


def test_a_partly_programmed_industrial_eeprom_is_repaired_before_flashing(tmp_path):
    """An industrial board (eMMC fitted) whose EEPROM has its header and
    board ID but a blank unit number: check_pb2_eeprom.sh repairs it with
    the industrial template, re-reads it, and passes the board.

    Regression: 5dea38b2f. The flasher's bb64 preflight checked nothing,
    so such a board was flashed as it was.
    """
    ee = bytearray(blank())
    ee[:64] = PB2I
    ee[50:56] = b"\xff" * 6
    env = board(tmp_path, bytes(ee))
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 0, r.stdout + r.stderr
    data = (tmp_path / "0-0050" / "eeprom").read_bytes()
    assert data[46:50] == b"PB2I" and re.fullmatch(r"[0-9]{6}", unit(data)), data[:64].hex(" ")
    assert "repaired and verified" in r.stdout, r.stdout


@pytest.mark.parametrize("adc", [True, False], ids=["mspm0-running", "mspm0-silent"])
def test_an_eeprom_that_is_not_there_stops_the_flash(tmp_path, adc):
    """The i2c client at 0x50 exists but nothing bound to it (the MSPM0
    that emulates the EEPROM is not serving it): the check fails the flash,
    saying whether the MSPM0 is running (its emulated ADC bound) or not.

    Regression: 5dea38b2f. An EEPROM that could not be repaired was warned
    about and the flash carried on.
    """
    env = board(tmp_path, eeprom=None, adc=adc)
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 1, r.stdout + r.stderr
    want = "is not serving 0x50" if adc else "MSPM0 itself is not running"
    assert want in r.stderr, r.stderr


def test_a_base_board_id_on_a_board_with_emmc_stops_the_flash(tmp_path):
    """A fully programmed EEPROM that says PB20 (base board) on hardware
    with eMMC, which only the industrial has: the merge-based fix cannot
    rewrite programmed bytes, so the check refuses rather than run it.

    Regression: 5dea38b2f.
    """
    ee = bytearray(blank())
    ee[:64] = PB2I
    ee[46:50] = b"PB20"
    env = board(tmp_path, bytes(ee))
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 1, r.stdout + r.stderr
    assert "board ID reads PB20" in r.stderr, r.stderr


def test_an_eeprom_that_reads_short_is_not_taken_for_a_blank_one(tmp_path):
    """An EEPROM file that returns nothing (a read failing with EIO looks
    like this): the check fails on the short read instead of treating the
    empty header as blank and trying to repair it.

    Regression: 5dea38b2f.
    """
    env = board(tmp_path, eeprom=b"")
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 1, r.stdout + r.stderr
    assert "64-byte read returned 0 bytes" in r.stderr, r.stderr


@pytest.mark.parametrize("emmc,board_id", [(True, b"PB2I"), (False, b"PB20")],
                         ids=["industrial", "base"])
def test_an_eeprom_whose_template_write_stopped_part_way_is_repaired(tmp_path, emmc, board_id):
    """A board whose factory template write stopped at offset 0x10: a valid
    AA55 header and the first bytes of the board name, then 0xFF from there
    on, board ID and unit number included. The check takes the blank board
    ID as no evidence, lets the eMMC decide the variant, repairs the EEPROM
    with that variant's template and passes the board.

    Regression: 0576ef889. With the header valid, the check read the board
    ID at offset 46 as FF FF FF FF and refused the board ("unrecognised
    board ID"), though the merge-based fix repairs it.
    """
    ee = bytearray(blank())
    ee[:0x10] = PB2I[:0x10]
    env = board(tmp_path, bytes(ee), emmc=emmc)
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 0, r.stdout + r.stderr
    data = (tmp_path / "0-0050" / "eeprom").read_bytes()
    assert data[:2] == b"\xaa\x55" and data[46:50] == board_id, data[:64].hex(" ")
    assert re.fullmatch(r"[2-9][0-9]{5}", unit(data)), unit(data)
    assert "repaired and verified" in r.stdout, r.stdout


@pytest.mark.parametrize("start,end", [(0x10, 50), (56, 62)], ids=["board-id-and-date", "ddr-record"])
def test_an_identity_with_a_serial_but_an_unwritten_field_is_repaired(tmp_path, start, end):
    """The serial-number write succeeded after the template write stopped
    part way: a valid header and the factory unit number (005692), but the
    board name, board ID and date -- or the DDR record -- still 0xFF. The
    check calls part of the identity unwritten, repairs it with the
    industrial template (the board has eMMC), keeps the factory unit number,
    and leaves no 0xFF in bytes 0-61, the blob u-boot parses.

    Regression: 3262f783b. The check looked only at the magic and the unit
    number, called the board valid and left it as it was, so it booted with
    no board ID and gave get_uuid no board serial.
    """
    ee = bytearray(blank())
    ee[:64] = PB2I
    ee[start:end] = b"\xff" * (end - start)
    env = board(tmp_path, bytes(ee))
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 0, r.stdout + r.stderr
    data = (tmp_path / "0-0050" / "eeprom").read_bytes()
    assert b"\xff" not in data[:62], f"bytes 0-61 still unwritten after the check: {data[:64].hex(' ')}\n{r.stdout}"
    assert data[:62] == PB2I[:62], data[:64].hex(" ")
    assert unit(data) == "005692", unit(data)


def test_a_complete_identity_is_left_alone(tmp_path):
    """The control for the two above: a fully programmed industrial EEPROM
    (no 0xFF in bytes 0-61) is called valid and nothing is written."""
    ee = bytearray(blank())
    ee[:64] = PB2I
    env = board(tmp_path, bytes(ee))
    r = run("check_pb2_eeprom.sh", env)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "EEPROM: valid (PB2I" in r.stdout, r.stdout
    assert (tmp_path / "0-0050" / "eeprom").read_bytes() == bytes(ee)
