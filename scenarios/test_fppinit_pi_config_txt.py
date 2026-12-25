"""What a Raspberry Pi's boot does to config.txt and the pixel string config
(PLATFORM_PI code), in the fppinit sandbox: on a Pi with the tree's own
fppinit, in Docker with a Pi build of it (fppinit.py).

A config.txt that boot gets wrong is a Pi that doesn't start, or one that
finds the file changed at every boot and reboots for ever. So each scenario
checks the whole file, and that the next boot neither changes it nor asks for
another reboot. test_fppinit_pi.py has the same settings with a cape's
overlay block in the file.
"""

import json

import pytest

from bbcape import pixel_output
from fppinit import fppinit  # noqa: F401 -- the fixture
from test_fppinit import assert_clean
from test_fppinit_boot_config import start
from test_fppinit_pi import config_txt, is_pi5, reboots

pytestmark = pytest.mark.fppinit_board("pi")

PLAIN = "[pi4]\narm_boost=1\n[all]\ndtparam=audio=on\ndtoverlay=vc4-kms-v3d,cma-128\n"


@pytest.mark.parametrize("setting,block", [
    ("DisablePiRTC", "# FPP Pi RTC - BEGIN (managed by fppinit, do not edit)\n[pi5]\ndtparam=rtc=off\n"
                     "[all]\n# FPP Pi RTC - END\n"),
    ("DisableHDMICECInit", "# FPP HDMI CEC - BEGIN (managed by fppinit, do not edit)\n[all]\n"
                           "hdmi_ignore_cec_init=1\n[all]\n# FPP HDMI CEC - END\n"),
], ids=["rtc", "hdmi-cec"])
def test_a_config_txt_setting_restored_before_boot_reboots_the_pi_once(fppinit, setting, block):
    """A Pi that boots with DisablePiRTC or DisableHDMICECInit already set (a
    restored backup, a new SD card) and no block for it in config.txt gets
    the block at the end, every line of its own kept, and reboots to load it.
    The boot after that changes nothing and does not reboot. Taking the
    setting away removes the block, with one more reboot.

    Related: 02485a93b, e984f69e6."""
    if setting == "DisableHDMICECInit" and is_pi5():
        pytest.skip("a Pi 5 has no firmware HDMI path, and never gets the CEC block")
    config_txt(fppinit, PLAIN + "\n\n\n")
    fppinit.write("settings", f'{setting} = "1"\n')
    start(fppinit)
    cfg = config_txt(fppinit)
    assert cfg == PLAIN + "\n" + block, cfg
    assert reboots(fppinit), fppinit.calls()

    start(fppinit)
    assert config_txt(fppinit) == cfg, "the second boot changed config.txt"
    assert not reboots(fppinit), "the second boot rebooted again"

    fppinit.write("settings", f'{setting} = "0"\n')
    start(fppinit)
    assert config_txt(fppinit).rstrip("\n") + "\n" == PLAIN, config_txt(fppinit)
    assert reboots(fppinit), fppinit.calls()
