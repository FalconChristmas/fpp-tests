"""The BeagleBone 64 / PocketBeagle2 eMMC auto-flasher (SD/BB64-AutoFlash.sh,
booted as init= by extlinux's flashEMMC entry) and what it checks before it
touches the board.

The flasher itself is never run: it remounts the root filesystem, installs a
bootloader and partitions the eMMC. The test runs only the part of it between
its fail() handler and the identity-EEPROM check -- the steps every board must
pass before anything is written -- with fail() a stub that reports and exits,
/proc/meminfo a fixture file and dmesg a stub. Reaching the end of that part
means the board would have gone on to the EEPROM repair and the flash.

Runs anywhere sh is (Docker, a device); no root.
"""

import os
import re
import subprocess

import pytest

TREE = os.environ.get("FPP_TREE", "/opt/fpp")
FLASHER = os.path.join(TREE, "SD", "BB64-AutoFlash.sh")
EXTLINUX = os.path.join(TREE, "capes", "drivers", "bb64", "extlinux", "extlinux.conf")

REACHED = "REACHED THE EEPROM CHECK"

# Anything that could write a disk, the EEPROM or a mount: never run it.
DANGEROUS = re.compile(r"mmcblk|flash_storage|install-emmc|\bdd\b|\bmount\b|\bmkfs|\bsfdisk|\bparted|eeprom",
                       re.IGNORECASE)


def preflight():
    """The flasher's lines after fail() up to the EEPROM check."""
    if not os.path.exists(FLASHER):
        pytest.skip("no SD/BB64-AutoFlash.sh in the tree")
    lines = open(FLASHER).read().split("\n")
    start = next(i for i, l in enumerate(lines) if l.startswith("fail() {"))
    start = next(i for i in range(start, len(lines)) if lines[i] == "}") + 1
    end = next(i for i in range(start, len(lines)) if "check_pb2_eeprom.sh" in lines[i]
               and not lines[i].lstrip().startswith("#"))
    body = [l for l in lines[start:end] if not l.lstrip().startswith("#")]
    for l in body:
        assert not DANGEROUS.search(l), f"the flasher's pre-EEPROM step now does {l.strip()!r}; not run"
    return "\n".join(body)


def run_preflight(tmp_path, meminfo):
    (tmp_path / "meminfo").write_text(meminfo)
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (bindir / "dmesg").write_text("#!/bin/sh\n"
                                  "echo '[    0.000000] early_memtest: # of tests: 17'\n"
                                  "echo '[    0.000000]   0x0000000082000000 - 0x0000000082000400 pattern 0 bad mem addr'\n")
    os.chmod(bindir / "dmesg", 0o755)
    script = ('fail() { echo "FAIL: $1"; exit 3; }\n'
              + preflight().replace("/proc/meminfo", str(tmp_path / "meminfo"))
              + f'\necho "{REACHED}"\n')
    env = dict(os.environ, PATH=f"{bindir}:/usr/bin:/bin")
    return subprocess.run(["sh", "-c", script], env=env, capture_output=True, text=True, timeout=30)


MEMINFO = "MemTotal:         969416 kB\nMemFree:          301234 kB\n{}HugePages_Total:       8\n"


@pytest.mark.parametrize("line,why", [
    ("EarlyMemtestBad:     128 kB\n", "found 128 kB of bad memory"),
    ("", "RAM test did not run"),
], ids=["bad-ram", "no-test"])
def test_a_board_whose_ram_test_failed_or_did_not_run_is_not_flashed(tmp_path, line, why):
    """The kernel's early memtest found bad memory (EarlyMemtestBad above 0
    in /proc/meminfo), or it never ran (no EarlyMemtestBad line at all): the
    flasher fails the board before the EEPROM repair, saying which.

    Regression: 240f6aaa2. The flasher did not look at the RAM: the kernel
    reserves a bad range and boots on, so a board with bad RAM was repaired,
    flashed and looked finished.
    """
    r = run_preflight(tmp_path, MEMINFO.format(line))
    assert REACHED not in r.stdout, f"a board with {'bad' if line else 'untested'} RAM went on to be flashed:\n{r.stdout}"
    assert r.returncode == 3 and why in r.stdout, r.stdout + r.stderr


def test_a_board_whose_ram_test_passed_goes_on_to_the_eeprom_check(tmp_path):
    """The control: EarlyMemtestBad 0 kB, and the flasher carries on to the
    EEPROM check (as it did before 240f6aaa2 for every board)."""
    r = run_preflight(tmp_path, MEMINFO.format("EarlyMemtestBad:       0 kB\n"))
    assert r.returncode == 0 and REACHED in r.stdout, r.stdout + r.stderr


def test_the_flash_entry_boots_with_the_ram_test():
    """extlinux's flashEMMC entry, which boots the flasher, puts memtest= on
    the kernel command line, so the kernel runs the test the flasher reads.

    Regression: 240f6aaa2.
    """
    text = open(EXTLINUX).read()
    stanza = text.split("label flashEMMC", 1)[1].split("\nlabel ", 1)[0]
    append = next(l for l in stanza.split("\n") if l.strip().startswith("append"))
    assert "init=/opt/fpp/SD/BB64-AutoFlash.sh" in append, append
    assert re.search(r"\bmemtest=\d+", append), f"flashEMMC boots without memtest=: {append}"
