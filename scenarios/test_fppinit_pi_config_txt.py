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

# With the cape overlay's line, as FPP's image has: on a Pi, the boot's cape
# detection (not built in Docker) adds it to a file without one.
PLAIN = ("[pi4]\narm_boost=1\n[all]\ndtparam=audio=on\ndtoverlay=vc4-kms-v3d,cma-128\n"
         "dtoverlay=fpp-cape-overlay\n")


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


@pytest.mark.parametrize("name,becomes", [("PiHat", "PiHat-DPIPixels"), ("rPi-MFC", "rPi-MFC-DPIPixels"),
                                          ("MyHat", "MyHat")])
def test_a_pi_hats_strings_survive_the_move_to_dpi(fppinit, name, becomes):
    """A PiHat, rPi-MFC or third-party hat saved with the removed RPIWS281X
    driver: the boot changes the driver, and the name where FPP ships a DPI
    definition for it, and nothing else of the user's strings. An output of
    another kind in the file is kept, and the next boot leaves the file and
    config.txt alone.

    Regression: e791964f5. (test_fppinit.py has the rPi-28D.)"""
    ports = [pixel_output(0, 150, 30), pixel_output(1, 75, 900)]
    ports[1]["virtualStrings"][0].update(description="Gutter", colorOrder="BRG", brightness=40, reverse=1)
    mine = {"type": "RPIWS281X", "subType": name, "enabled": 1, "startChannel": 1, "channelCount": 1200,
            "outputs": ports}
    other = {"type": "Other", "subType": "", "enabled": 0, "note": "mine"}
    fppinit.write("config/co-pixelStrings.json", {"channelOutputs": [mine, other]})
    config_txt(fppinit, PLAIN)
    assert_clean(fppinit.run("setupChannelOutputs"))
    text = fppinit.media_file("config/co-pixelStrings.json")
    assert json.loads(text) == {"channelOutputs": [dict(mine, type="DPIPixels", subType=becomes), other]}, text
    cfg = config_txt(fppinit)
    assert cfg.startswith(PLAIN) and cfg.count("dtoverlay=vc4-kms-dpi-fpp,") == 1, cfg
    assert reboots(fppinit), fppinit.calls()

    assert_clean(fppinit.run("setupChannelOutputs"))
    assert fppinit.media_file("config/co-pixelStrings.json") == text, "the second boot rewrote the strings"
    assert config_txt(fppinit) == cfg and not reboots(fppinit), config_txt(fppinit)


def test_an_older_fpps_dpi_overlay_line_is_replaced_where_it_is(fppinit):
    """A config.txt whose DPI overlay line an older FPP wrote (another height)
    gets this one's line in the same place, not a second one, with the lines
    around it kept and one reboot."""
    fppinit.write("config/co-pixelStrings.json", {"channelOutputs": [{
        "type": "DPIPixels", "subType": "DPIPixels", "enabled": 1, "outputs": []}]})
    config_txt(fppinit, PLAIN)
    assert_clean(fppinit.run("setupChannelOutputs"))
    line = config_txt(fppinit)[len(PLAIN):]
    assert line.startswith("dtoverlay=vc4-kms-dpi-fpp,") and line.count("\n") == 1, line

    old = "dtoverlay=vc4-kms-dpi-fpp,rgb888,hactive=1920,hfp=0,vactive=162\n"
    config_txt(fppinit, "[all]\n" + old + "gpu_mem=64\n")
    for reboot in (True, False):
        assert_clean(fppinit.run("setupChannelOutputs"))
        assert config_txt(fppinit) == "[all]\n" + line + "gpu_mem=64\n", config_txt(fppinit)
        assert bool(reboots(fppinit)) is reboot, fppinit.calls()


@pytest.mark.parametrize("before,after", [
    ("#dtoverlay=vc4-kms-v3d,cma-256\ndtoverlay=vc4-kms-v3d,cma-320\n",
     "#dtoverlay=vc4-kms-v3d,cma-256\ndtoverlay=vc4-kms-v3d,cma-128\n"),
    ("gpu_mem=64\ndtoverlay=vc4-kms-v3d,cma-256,noaudio", "gpu_mem=64\ndtoverlay=vc4-kms-v3d,cma-128,noaudio"),
    ("dtoverlay=vc4-kms-v3d,cma-64\n", None),
    ("dtoverlay=vc4-kms-v3d,cma-size=402653184\n", None),
    ("dtoverlay=vc4-kms-v3d\n", None),
    ("#dtoverlay=vc4-kms-v3d,cma-256\n", None),
    ("gpu_mem=64\n", None),
], ids=["a-comment-before-it", "last-line-with-options", "smaller", "in-bytes", "none", "commented-out", "no-overlay"])
def test_a_512mb_boards_cma_line_is_capped_and_nothing_else_is(fppinit, before, after):
    """On a board with about 512MB the active vc4-kms-v3d line is cut to
    cma-128, with its other options kept; a comment, a smaller pool, one
    given in bytes and an overlay without one are the user's own and stay,
    with no reboot.

    Regression: 5c834077d."""
    config_txt(fppinit, before)
    fppinit.fake_path("/proc/meminfo", "MemTotal:         427000 kB\nMemFree:          200000 kB\n")
    assert_clean(fppinit.run("setupChannelOutputs"))
    assert config_txt(fppinit) == (after or before), config_txt(fppinit)
    assert bool(reboots(fppinit)) is bool(after), fppinit.calls()


def test_the_onboard_sound_comes_back_when_the_panels_are_off(fppinit):
    """A Pi that ran an RGBMatrix output and no longer does: the boot takes
    the blacklist of the onboard sound driver away again.

    Related: 6274fbf57 (test_fppinit_pi_rgbmatrix.py has the way there)."""
    blacklist = "/etc/modprobe.d/blacklist-bcm2835.conf"
    fppinit.root_file(blacklist, "blacklist snd_bcm2835")
    config_txt(fppinit, PLAIN)
    fppinit.write("config/channeloutputs.json", {"channelOutputs": [
        {"type": "LEDPanelMatrix", "subType": "RGBMatrix", "enabled": 1}]})
    assert_clean(fppinit.run("setupChannelOutputs"))
    assert fppinit.written(blacklist) == "blacklist snd_bcm2835", "the control: it was taken away with panels on"
    fppinit.write("config/channeloutputs.json", {"channelOutputs": [
        {"type": "LEDPanelMatrix", "subType": "RGBMatrix", "enabled": 0}]})
    assert_clean(fppinit.run("setupChannelOutputs"))
    assert fppinit.written(blacklist) is None, "the sound driver is still blacklisted"
