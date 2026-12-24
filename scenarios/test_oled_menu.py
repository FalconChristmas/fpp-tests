"""fppoled's main menu, worked from the box's buttons on a fake SSD1306: what
each page shows, and what choosing an item does -- the request sent to the
player's web server (a stand-in, oled.web_stand_in) or the command run.

The buttons are an analog cape input served from a file (oled.AdcButtons), so
these run in run.sh's container as well as on a device.
"""

import pytest

from oled import fppd_stand_in, network, panel, power_stubs, web_stand_in  # noqa: F401 -- fixtures


@pytest.mark.parametrize("item, prompt, doing, command", [
    ("Reboot", "Reboot FPPD?", "Rebooting...", "reboot"),
    ("Shutdown", "Shutdown FPPD?", "Shutdown...", "shutdown -h now"),
], ids=["reboot", "shutdown"])
def test_reboot_and_shutdown_ask_first_and_cancel_does_nothing(panel, power_stubs, item, prompt, doing, command):
    """Main Menu > Reboot (or Shutdown) asks first. Cancel goes back to the
    main menu with nothing run; OK says what it is doing and runs
    /sbin/reboot (or /sbin/shutdown -h now), once."""
    panel.boot()
    panel.main_menu()
    f = panel.choose(item, lambda f: f.plain(22) == prompt, what="the question")
    assert (f.title, f.selected([42]), f.plain(42)) == (f"{item}?", "OK", "Cancel")

    panel.press("Down", lambda f: f.selected([42]) == "Cancel", what="Cancel selected")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert power_stubs() == []

    panel.choose(item, lambda f: f.selected([42]) == "OK", what="the question again")
    panel.press("Enter", lambda f: f.text_at(17) == doing, what=doing)
    panel.wait_until(power_stubs, what=f"/sbin/{command} run")
    assert power_stubs() == [command]


def test_about_shows_the_version_and_the_branch(panel):
    """Main Menu > About shows the version and branch the tree was built
    with (its fppversion.c), and Back leaves it."""
    import os
    import re
    src = open(os.path.join(panel.tree, "src", "fppversion.c")).read()

    def built(fn):
        return re.search(fn + r"\(void\)\s*\{\s*return\s+\"?([^\";]*)", src).group(1)

    panel.boot()
    panel.main_menu()
    f = panel.choose("About", lambda f: f.title == "About FPP", what="the About page")
    want = [f"Version: {built('getFPPMajorVersion')}.{built('getFPPMinorVersion')}",
            f"Branch: {built('getFPPBranch')}"]
    assert f.menu()[:2] == [w[:18].strip() for w in want]
    panel.press("Back", lambda f: f.title == "Main Menu", what="the main menu")
