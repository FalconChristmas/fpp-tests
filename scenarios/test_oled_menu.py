"""fppoled's main menu, worked from the box's buttons on a fake SSD1306: what
each page shows, and what choosing an item does -- the request sent to the
player's web server (a stand-in, oled.web_stand_in) or the command run.

The buttons are an analog cape input served from a file (oled.AdcButtons), so
these run in run.sh's container as well as on a device.
"""

import pytest

from oled import NO_ANSWER, fppd_stand_in, network, panel, power_stubs, web_stand_in  # noqa: F401 -- fixtures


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
    # The first is longer than the 18 characters a menu has room for.
    web_stand_in.answers[PLAYLISTS] = ["Halloween Graveyard", "Xmas & Eve"]
    panel.boot()
    panel.main_menu()
    f = panel.choose("Start Playlist", lambda f: f.title == "Playlist", what="the playlists")
    assert f.menu() == ["-Stop Now-", "-Stop Gracefully-", "Halloween Graveyar", "Xmas & Eve", "Back"]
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


def test_reset_all_ticks_every_area_and_one_can_be_left_out(panel, web_stand_in, power_stubs):
    """Main Menu > Reset > All ticks every area; choosing Sequences again
    unticks it. Perform Reset and Yes then ask the web server to reset every
    area but sequences, set the reboot flag after it (the reset deletes the
    settings file it is in), and ask whether to reboot now, as Tethering does,
    but with Cancel selected: a button pressed again during the reset must not
    reboot the player.

    The names are resetConfig.php's: it skips one it doesn't know, and the
    menu's "networking" (8378421c3) reset nothing.

    Regression: dd0825a10 (the area's name) and 114a0ef21 (the reboot)."""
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
    f = panel.press("Enter", lambda f: f.title == "Reboot?", what="the reboot question")
    assert (f.plain(22), f.plain(32)) == ("Reboot Required", "Reboot FPPD?")
    assert (f.selected([42]), f.plain(42)) == ("Cancel", "OK")
    assert web_stand_in == [("POST", "/resetConfig.php?areas=network,config,channeloutputs,settings,"
                                     "media,playlists,schedule", ""),
                            ("PUT", "/api/settings/rebootFlag", "1")]
    assert any(f.text_at(17) == "Resetting..." for f in panel.frames()), "nothing said it was resetting"
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert power_stubs() == []


def test_a_reset_the_web_server_does_not_answer_asks_for_no_reboot(panel, web_stand_in):
    """Main Menu > Reset > Networking, Perform Reset and Yes with no answer
    from the web server goes back to the main menu: nothing was reset."""
    web_stand_in.answers["/resetConfig.php?areas=network"] = NO_ANSWER
    panel.boot()
    panel.main_menu()
    panel.choose("Reset", lambda f: f.title == "Reset FPP", what="the Reset page")
    panel.choose("Networking", lambda f: "* Networking" in f.menu(), what="Networking ticked")
    panel.move_to("Perform Reset", button="Up")
    panel.press("Enter", lambda f: f.title == "Reset FPP?", what="the question")
    panel.press("Down", lambda f: f.selected([42]) == "Yes", what="Yes selected")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert web_stand_in == [("POST", "/resetConfig.php?areas=network", "")]


def test_a_reset_with_nothing_ticked_asks_for_no_reboot(panel, web_stand_in):
    """Main Menu > Reset > Perform Reset and Yes with no area ticked goes back
    to the main menu: nothing was reset."""
    panel.boot()
    panel.main_menu()
    panel.choose("Reset", lambda f: f.title == "Reset FPP", what="the Reset page")
    panel.choose("Perform Reset", lambda f: f.title == "Reset FPP?", what="the question")
    panel.press("Down", lambda f: f.selected([42]) == "Yes", what="Yes selected")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")
    assert web_stand_in == []


@pytest.mark.parametrize("item, args", [
    ("Red", ["RGB Single Color", "", "#ff0000"]),
    ("Green", ["RGB Single Color", "", "#00ff00"]),
    ("Blue", ["RGB Single Color", "", "#0000ff"]),
    ("R-G-B Cycle", ["RGB Cycle", "", "R-G-B"]),
    ("R-G-B-W Cycle", ["RGB Cycle", "", "R-G-B-All"]),
    ("R-G-B-W-N Cycle", ["RGB Cycle", "", "R-G-B-All-None"]),
    ("R-G-B Chase", ["RGB Chase", "", "R-G-B"]),
    ("R-G-B-W Chase", ["RGB Chase", "", "R-G-B-All"]),
    ("R-G-B-W-N Chase", ["RGB Chase", "", "R-G-B-All-None"]),
])
def test_each_pattern_in_the_testing_menu_starts_that_test(panel, web_stand_in, item, args):
    """Main Menu > Testing: each pattern posts a Test Start of that pattern,
    on every channel, at 500 ms, for this player only."""
    panel.boot()
    panel.main_menu()
    panel.choose("Testing", lambda f: f.title == "Test", what="the Testing menu")
    panel.move_to(item)
    panel.keys.hold("Enter", web_stand_in.commands)
    assert web_stand_in.commands()[:1] == [{"command": "Test Start", "args": ["500", *args],
                                            "multisyncCommand": False, "multisyncHosts": ""}]


def test_enable_multisync_in_the_testing_menu_goes_with_the_next_test(panel, web_stand_in):
    """Main Menu > Testing > Enable Multisync marks itself, and the tests
    started and stopped after it are MultiSync commands. It is still marked
    when the menu is opened again, and choosing it again takes it off."""
    panel.boot()
    panel.main_menu()
    panel.choose("Testing", lambda f: f.title == "Test", what="the Testing menu")
    panel.choose("Enable Multisync", lambda f: f.selected() == "*Enable Multisync", what="it marked")
    panel.choose("Off", lambda f: not f.title, what="the status page")
    assert web_stand_in.commands() == [{"command": "Test Stop", "args": [],
                                        "multisyncCommand": True, "multisyncHosts": ""}]
    panel.main_menu()
    panel.choose("Testing", lambda f: f.selected() == "*Enable Multisync", what="the Testing menu, still marked")
    panel.press("Enter", lambda f: f.selected() == "Enable Multisync", what="it unmarked")
    panel.choose("Off", lambda f: not f.title, what="the status page")
    assert web_stand_in.commands()[1]["multisyncCommand"] is False


def test_bridge_stats_counts_the_packets_of_each_universe(panel, fppd_stand_in):
    """Main Menu > Bridge Stats, which a bridge has in place of Start
    Playlist: the packets and errors of each universe, kept up to date. Enter
    goes back to the menu."""
    def received(n, errors):
        fppd_stand_in.answers["/fppd/e131stats"] = {"universes": [
            {"id": 1, "packetsReceived": str(n), "errors": "0"},
            {"id": 64001, "packetsReceived": str(n * 2), "errors": str(errors)}]}

    fppd_stand_in.say(mode="bridge")
    received(400, 0)
    panel.boot()
    panel.wait_for(lambda f: f.text_at(17) == "Bridge", what="fppd's status")
    assert panel.main_menu().menu()[:2] == ["Bridge Stats", "FPP Mode"]
    panel.press("Enter", lambda f: f.title == "Bridge Stats" and f.menu()[:4] == [
        "Univ    Pckts  Err", "1:      400    0", "64001:  800    0", ""], what="the counts")
    received(1234, 7)
    panel.wait_until(lambda: panel.last().menu()[1:3] == ["1:      1234   0", "64001:  2468   7"],
                     what="the new counts")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")


ITEMS = ["Start Playlist", "FPP Mode", "Network", "Tethering", "Testing", "Reboot", "Shutdown", "Reset", "About", "Back"]


@pytest.mark.parametrize("display, pages, turned, rows", [
    (3, 4, False, range(8, 32, 8)),
    (34, 16, False, range(12, 112, 10)),
    (7, 8, False, range(16, 57, 10)),
    (8, 8, True, range(11, 47, 9)),
], ids=["128x32", "128x128", "two-colour", "two-colour-flipped"])
def test_the_menu_fits_each_display(panel, network, fppd_stand_in, display, pages, turned, rows):
    """The main menu on the other displays: as many items as there is room
    for, Down from the last one showing scrolls, Up from the first goes to
    Back, and Down from Back to the first."""
    if not network.had_eth0:
        network.add("eth0", "198.51.100.7/24")
    panel.boot(display=display)
    count = min(len(rows), len(ITEMS))

    def shown():
        f = panel.shown(pages)
        return f.turned() if turned else f

    def reads(items, selected):
        f = shown()
        return f.menu(rows)[:count] == items and f.selected(rows) == selected

    def press(button, items, selected):
        got = panel.keys.hold(button, lambda: reads(items, selected))
        f = shown()
        assert got, f"{button}: {f.menu(rows)}, on {f.selected(rows)!r}, not {items} on {selected!r}\n{panel.log()}"

    panel.wait_until(lambda: any("Player: idle" == shown().text_at(y) for y in range(30)), what="the status page")
    press("Enter", ITEMS[:count], ITEMS[0])
    if display != 7:  # whose title is in a larger font, in the yellow band
        assert shown().title == "Main Menu"
    for i in range(1, min(count + 1, len(ITEMS))):
        first = max(0, i - count + 1)
        press("Down", ITEMS[first:first + count], ITEMS[i])
    for i in reversed(range(min(count, len(ITEMS) - 1))):
        first = min(1 if count < len(ITEMS) else 0, i)
        press("Up", ITEMS[first:first + count], ITEMS[i])
    press("Up", ITEMS[-count:], "Back")
    press("Down", ITEMS[:count], ITEMS[0])
