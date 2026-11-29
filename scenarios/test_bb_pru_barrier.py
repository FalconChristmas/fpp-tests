"""The barrier between a PRU output's frame data and the word that hands the
frame to the PRU, in the tree's own BeagleBone build: the instruction is
looked for in the built output plugins' machine code (objdump).

The frame goes into the PRU DDR region, which is mapped write-combined
(Normal memory); the address or command word goes into PRU memory, Device
memory. Nothing orders stores to the two against each other without a
barrier, and the PRU is outside the inner shareable domain, so it has to be
a dmb sy. An empty asm with a "memory" clobber stops only the compiler and
emits nothing; the misordering it leaves open is a race no test can make
happen on demand, so this checks the instruction is there.

Runs on a BeagleBone build of the tree (an arm64 or armhf device), with
objdump; skipped elsewhere.
"""

import os
import re
import shutil
import subprocess

import pytest

TREE = os.environ.get("FPP_TREE", "/opt/fpp")

# (plugin, the function that hands the frame over)
SENDERS = [
    ("libfpp-co-BBBSerial.so", "BBBSerialOutput::RawSendData(unsigned char*)"),
    ("libfpp-co-matrix-LEDscapeMatrix.so", "BBBMatrix::SendData(unsigned char*)"),
    ("libfpp-co-BBShiftString.so", "BBShiftStringOutput::SendData(unsigned char*)"),
    ("libfpp-co-BBB48String.so", "BBB48StringOutput::SendData(unsigned char*)"),
]


def function_code(lib, function):
    path = os.path.join(TREE, "src", lib)
    if not os.path.exists(path):
        pytest.skip(f"{lib} is not built (not a BeagleBone build)")
    if not shutil.which("objdump"):
        pytest.skip("needs objdump")
    out = subprocess.run(["objdump", "-d", "-C", "--no-show-raw-insn", path],
                         capture_output=True, text=True, timeout=300).stdout
    m = re.search(r"^[0-9a-f]+ <" + re.escape(function) + r">:\n(.*?)(?:\n\n|\Z)", out, re.M | re.S)
    assert m, f"{function} not found in {lib}"
    return m.group(1)


@pytest.mark.parametrize("lib,function", SENDERS, ids=[s[0].split("-")[-1][:-3] for s in SENDERS])
def test_the_frame_handover_has_a_full_system_barrier(lib, function):
    """BBBSerial, BBBMatrix, BBShiftString and BBB48String each have a dmb sy
    in the function that writes the word starting the PRU on a frame.

    Regression: f0a399e16. BBBSerial, BBBMatrix and BBShiftString had only
    the empty asm "memory" clobber, which emits no instruction; BBB48String
    (already a dmb sy) is the control.
    """
    code = function_code(lib, function)
    barriers = re.findall(r"\bdmb\s+(\w+)", code)
    assert "sy" in barriers, f"no dmb sy in {function} (barriers: {barriers or 'none'})"
