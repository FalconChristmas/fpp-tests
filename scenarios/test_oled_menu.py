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


PLAYLISTS = "/api/playlists/playable"


@pytest.mark.parametrize("item, asks", [
    ("Xmas & Eve", "/api/playlist/Xmas%20%26%20Eve/start"),
    ("-Stop Now-", "/api/playlists/stop"),
    ("-Stop Gracefully-", "/api/playlists/stopgracefully"),
    ("Back", None),
], ids=["start", "stop-now", "stop-gracefully", "back"])
def test_the_playlist_menu_starts_and_stops_playlists(panel, web_stand_in, item, asks):
    """Main Menu > Start Playlist lists the two ways to stop, then the
    playlists the web server calls playable. Choosing one posts exactly that
    playlist's start (its name escaped) or that stop, once, and goes back to
    the status page; Back posts nothing."""
    web_stand_in.answers[PLAYLISTS] = ["Halloween", "Xmas & Eve"]
    panel.boot()
    panel.main_menu()
    f = panel.choose("Start Playlist", lambda f: f.title == "Playlist", what="the playlists")
    assert f.menu() == ["-Stop Now-", "-Stop Gracefully-", "Halloween", "Xmas & Eve", "Back"]
    panel.choose(item, lambda f: not f.title and f.line(0), what="the status page")
    assert [r for r in web_stand_in if r[1] != PLAYLISTS] == ([("POST", asks, "")] if asks else [])


@pytest.mark.parametrize("mode, now, other", [("player", "Player", "Remote"), ("remote", "Remote", "Player")])
def test_the_fpp_mode_menu_marks_the_mode_and_sets_the_other(panel, fppd, web_stand_in, mode, now, other):
    """Main Menu > FPP Mode marks the mode fppd is in. Back changes nothing;
    the other mode is written to the fppMode setting and fppd restarted. A
    remote's main menu has no Start Playlist."""
    fppd.settings(fppMode=mode)
    fppd.start()
    panel.boot()
    panel.wait_for(lambda f: f.text_at(17) == f"{now}: idle", what="fppd's status")
    f = panel.main_menu()
    assert ("Start Playlist" in f.menu()) == (mode == "player"), f.menu()
    f = panel.choose("FPP Mode", lambda f: f.title == "FPPD Mode", what="the modes")
    marked = {"Player": "Player", "Remote": "Remote", now: "*" + now}
    assert f.menu()[:3] == [marked["Player"], marked["Remote"], "Back"]
    panel.choose("Back", lambda f: f.title == "Main Menu", what="the main menu")
    assert web_stand_in == []

    panel.choose("FPP Mode", lambda f: f.title == "FPPD Mode", what="the modes")
    panel.choose(other, lambda f: not f.title, what="the status page")
    assert web_stand_in == [("PUT", "/api/settings/fppMode", other.lower()),
                            ("POST", "/api/system/fppd/restart", "")]


@pytest.mark.parametrize("item, value", [("Automatic", "0"), ("On", "1")])
def test_the_tethering_menu_marks_the_setting_and_offers_the_reboot(panel, web_stand_in, power_stubs, item, value):
    """Main Menu > Tethering marks what EnableTethering is now (Off here).
    Choosing Automatic or On writes it, sets the reboot flag, and asks whether
    to reboot now; Cancel leaves the box up."""
    panel.boot(EnableTethering=2)
    panel.main_menu()
    f = panel.choose("Tethering", lambda f: f.title == "Tethering", what="the tethering choices")
    assert f.menu()[:4] == ["Automatic", "On", "*Off", "Back"]
    f = panel.choose(item, lambda f: f.title == "Reboot?", what="the reboot question")
    assert (f.plain(22), f.plain(32)) == ("Reboot Required", "Reboot FPPD?")
    assert web_stand_in == [("PUT", "/api/settings/EnableTethering", value),
                            ("PUT", "/api/settings/rebootFlag", "1")]
    panel.press("Down", lambda f: f.selected([42]) == "Cancel", what="Cancel selected")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert power_stubs() == []


def test_reset_all_ticks_every_area_and_one_can_be_left_out(panel, web_stand_in):
    """Main Menu > Reset > All ticks every area; choosing Sequences again
    unticks it. Perform Reset and Yes then ask the web server to reset every
    area but sequences."""
    panel.boot()
    panel.main_menu()
    panel.choose("Reset", lambda f: f.title == "Reset FPP", what="the Reset page")
    panel.choose("All", lambda f: "* Networking" in f.menu(), what="Networking ticked")
    panel.move_to("* Sequences")
    panel.press("Enter", lambda f: f.selected() == "Sequences", what="Sequences unticked")
    panel.move_to("Perform Reset", button="Up")
    panel.press("Enter", lambda f: f.title == "Reset FPP?", what="the question")
    assert web_stand_in == []
    panel.press("Down", lambda f: f.selected([42]) == "Yes", what="Yes selected")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert web_stand_in == [("POST", "/resetConfig.php?areas=networking,config,channeloutputs,settings,"
                                     "media,playlists,schedule", "")]
