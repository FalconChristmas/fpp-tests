"""GPIO channel outputs in PWM mode on a BeagleBone Black's eHRPWM pins:
fppd exports the channel on the kernel's PWM chip for the pin's eHRPWM
module, sets its period and enables it, and the channel's value reaches
the channel's duty cycle.

The kernel numbers its PWM chips in probe order, eCAPs and eHRPWMs
together (on the 7.1 kernel: 48300200.pwm, ehrpwm0, is pwmchip1, ehrpwm1
pwmchip3, ehrpwm2 pwmchip5), so the receiving end is the sysfs state of
the channel on the chip under /sys/bus/platform/drivers/ehrpwm/<module>.pwm.

Device only: run with run-local.sh on a BeagleBone Black, the device's fppd
stopped. run-local.sh gives fppd a read-only /sys; the PWM chips' sysfs
directories are made writable for this scenario only. The pads are not
muxed (configPin's pinmux state file stays read-only and pinctrl is the
stub), so nothing reaches a pin. The image exports every channel at boot,
disabled with a period of 0; each channel is put back as it was afterwards,
and any channel fppd exported is unexported.
"""

import glob
import os
import re
import subprocess
import time

import pytest

from am335x import _am335x, pocketbeagle

pytestmark = pytest.mark.skipif(not _am335x() or pocketbeagle(),
                                reason="an AM335x BeagleBone Black")

EHRPWM = "/sys/bus/platform/drivers/ehrpwm"
# pin: (eHRPWM module, channel), BBBUtils' setPwm()
PINS = {"P9-14": ("48302200", 0), "P8-19": ("48304200", 0)}
PERIOD = 25500  # GPIO.cpp's setupPWM(25500); duty is 100 * the channel value


def chip_of(module):
    found = glob.glob(f"{EHRPWM}/{module}.pwm/pwm/pwmchip*")
    if len(found) != 1:
        pytest.skip(f"no PWM chip for eHRPWM {module}: {found}")
    return os.path.realpath(found[0])


def read(path):
    with open(path) as f:
        return f.read().strip()


def write(path, value):
    with open(path, "w") as f:
        f.write(str(value))


def channels():
    """{channel directory: (enable, period, duty_cycle)} of every exported
    PWM channel of every chip."""
    out = {}
    for c in glob.glob("/sys/class/pwm/pwmchip*"):
        d = os.path.realpath(c)
        for p in os.listdir(d):
            if re.fullmatch(r"pwm\d+", p):
                q = os.path.join(d, p)
                out[q] = (read(q + "/enable"), read(q + "/period"), read(q + "/duty_cycle"))
    return out


@pytest.fixture
def pwm_chips():
    """Every PWM chip's sysfs directory writable for fppd; after fppd has
    stopped, each channel is put back as it was and those fppd exported are
    unexported."""
    before = channels()
    if any(v[0] != "0" for v in before.values()):
        pytest.skip(f"a PWM channel is in use here: {before}")
    chips = sorted({os.path.realpath(c) for c in glob.glob("/sys/class/pwm/pwmchip*")})
    made = []
    for d in chips:
        r = subprocess.run(f"mount --bind {d} {d} && mount -o remount,bind,rw {d}",
                           shell=True, capture_output=True, text=True)
        if r.returncode:
            for m in made:
                subprocess.run(["umount", m])
            pytest.skip("cannot make the PWM chips writable here: " + r.stderr.strip())
        made.append(d)
    try:
        yield before
    finally:
        for q in channels():
            write(q + "/enable", 0)
            if q in before:
                _, period, duty = before[q]
                write(q + "/duty_cycle", 0)
                write(q + "/period", period)
                write(q + "/duty_cycle", duty)
            else:
                write(os.path.dirname(q) + "/unexport", q.rsplit("pwm", 1)[1])
        for d in made:
            subprocess.run(["umount", d])
        assert channels() == before


def changed(before):
    """The channels whose state is not what it was before (or that are new)."""
    return {q: v for q, v in channels().items() if before.get(q) != v}


def test_pwm_outputs_drive_their_ehrpwm_channels(pwm_chips, fppd):
    """Two PWM outputs, P9-14 (ehrpwm1A) on channel 1 and P8-19 (ehrpwm2A)
    on channel 2, set to 0x80 by a test fill: each is exported on its own
    module's chip, period 25500 ns, enabled, duty cycle 12800 ns; no other
    PWM channel of any chip is changed.

    Regression: f7155d729 (#1197). fppd wrote to the old platform device
    paths (/sys/devices/platform/ocp/48302000.epwmss/.../pwmchipN, channel
    directory pwm-N:M), which this kernel does not have: nothing was
    set up.

    Regression: 24fa847d0. The chip numbers were fixed at 1, 4 and 7, which
    is not this kernel's order: P9-14's channel went to pwmchip4 (the eCAP
    at 48304100) and P8-19's to a pwmchip7 there is none of.
    """
    before = pwm_chips
    want = {chip_of(module): ch for module, ch in PINS.values()}
    outputs = [{"enabled": 1, "type": "GPIO", "startChannel": n + 1, "channelCount": 1,
                "pin": pin, "pwm": 1, "invert": 0} for n, pin in enumerate(PINS)]
    fppd.write("config/co-other.json", {"channelOutputs": outputs})
    fppd.settings(LogLevel_ChannelOut="debug")
    fppd.start()
    fppd.command("Test Start", "1000", "RGB Single Color", "1-2", "#808080")
    try:
        for d, ch in want.items():
            pwm = os.path.join(d, f"pwm{ch}")
            fppd.wait_for(lambda: os.path.exists(pwm), timeout=10,
                          what=f"{pwm} to exist")
            fppd.wait_for(lambda: channels().get(pwm) == ("1", str(PERIOD), "12800"), timeout=10,
                          what=f"{pwm} enabled, period {PERIOD}, duty 12800 (it is "
                               f"{channels().get(pwm)}; changed: {changed(before)})")
        time.sleep(1)
        mine = {os.path.join(d, f"pwm{ch}") for d, ch in want.items()}
        others = {q: v for q, v in changed(before).items() if q not in mine}
        assert not others, f"other PWM channels changed: {others}"
    finally:
        fppd.command("Test Stop")
