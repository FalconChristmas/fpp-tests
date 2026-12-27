"""fppoled's status page, the one a box shows by itself: its addresses, and
what fppd says it is doing, on each size of display.

fppd is the real one where a test can bring it to the state it needs, and
otherwise a stand-in for its /fppd/status (oled.fppd_stand_in). These run in
run.sh's container as well as on a device.
"""

import json
import mmap
import os
import socket
import struct
import subprocess

import pytest

import oled
import shims
import show
from fseq import solid_frames
from oled import fppd_stand_in, network, panel, web_stand_in  # noqa: F401 -- fixtures

HOST = "Host: " + socket.gethostname()
SHOW = dict(status="playing", sequence="Show.fseq", song="Carol.mp3", elapsed="00:12",
            remaining="01:48", playlist="Evening")
SHOW_LINES = ["Player: playing", "Show.fseq", "Carol.mp3", "Elapsed: 00:12", "Remaining: 01:48", "PL: Evening"]

STATUS_ROWS = range(17, 64, 8)  # 128x64, one colour: under two lines and the separator


def status_lines(f):
    return [f.text_at(y) for y in STATUS_ROWS]


def test_the_status_page_shows_what_is_playing(panel, fppd):
    """While fppd plays a playlist the page names the mode, the sequence and
    the playlist, and the time played goes up as the time left goes down.
    After a stop it is idle again and those lines are gone."""
    show.install(fppd, solid_frames(600, 150, 1), seq="Carols.fseq", playlist_name="Evening")
    fppd.start()
    panel.boot()
    panel.wait_for(lambda f: status_lines(f) == ["Player: idle", *[""] * 5], what="an idle player")
    fppd.command("Start Playlist", "Evening", "false", "false")

    def times(f):
        got = status_lines(f)
        if got[:3] != ["Player: playing", "Carols.fseq", ""] or got[5] != "PL: Evening":
            return None
        (a, elapsed), (b, left) = (l.split(": ") for l in got[3:5])
        assert (a, b) == ("Elapsed", "Remaining")
        return [int(t.split(":")[0]) * 60 + int(t.split(":")[1]) for t in (elapsed, left)]

    first = times(panel.wait_for(times, what="the show"))
    assert 27 <= sum(first) <= 31, f"a 30 s sequence: {first}"
    later = times(panel.wait_for(lambda f: times(f) and times(f)[0] >= first[0] + 2, what="the time going on"))
    assert later[1] < first[1], (first, later)
    fppd.command("Stop Now")
    panel.wait_until(lambda: status_lines(panel.last()) == ["Player: idle", *[""] * 5], what="an idle player again")


def test_what_the_box_says_reaches_the_journal_at_once(panel):
    """With its display up, fppoled has said on stdout (the journal, on a
    box) which buttons it found.

    Regression: 4613a7ce7. stdout was buffered in blocks, so the line waited, for good
    on a box nobody touched, for 4 KB of others to follow it."""
    panel.boot()
    panel.wait_for(lambda f: f.line(0) and not f.title, what="the status page")
    panel.wait_until(lambda: "Up/Down/Back/Enter all present: yes" in panel.log(), what="the buttons in its output")


@pytest.mark.parametrize("says, lines", [
    (dict(SHOW, mode="remote", playlist=""), ["Remote: playing", *SHOW_LINES[1:5], ""]),
    (dict(SHOW, sequence="A Very Long Sequence Name.fseq", playlist="An Extremely Long Playlist"),
     ["Player: playing", "A Very Long Sequence", *SHOW_LINES[2:5], "PL: An Extremely Long"]),
    (dict(SHOW, status="testing"), ["Player: testing", *[""] * 5]),
    (dict(mode="bridge", sequence="Live.fseq"), ["Bridge", "Live.fseq", *[""] * 4]),
], ids=["remote", "long-names", "testing", "bridge"])
def test_the_status_page_for_each_kind_of_status(panel, fppd_stand_in, says, lines):
    """A remote shows what it was sent and no playlist; a name is cut at the
    display's 21 characters; a test shows no sequence; a bridge has no status
    beside its mode."""
    fppd_stand_in.say(**says)
    panel.boot()
    f = panel.wait_for(lambda f: f.text_at(17) == lines[0], what=lines[0])
    assert status_lines(f) == lines


def test_every_address_takes_its_turn(panel, network, fppd_stand_in):
    """The two lines at the top go round the host name and each interface's
    address, a step every three seconds. An interface name that leaves no
    room is dropped before its address, and a usb interface (a tethered
    BeagleBone's, on every one the same address) isn't listed."""
    network.add("eth7", "198.51.100.7/24")
    network.add("longname0", "203.0.113.200/24")
    network.add("usb0", "192.0.2.77/24")
    panel.boot()
    ring = [HOST[:21], "eth7:198.51.100.7", "203.0.113.200"]
    want = {(ring[i], ring[(i + 1) % 3]) for i in range(3)}

    def pairs():
        return {(f.line(0), f.line(1)) for f in panel.frames() if f.text_at(17) == "Player: idle"}

    panel.wait_until(lambda: want <= pairs(), timeout=20, what=f"{want}")
    assert pairs() == want


@pytest.mark.parametrize("dbm, bars", [(-30, 7), (-75, 3), (-88, 2), (-97, 1), (-100, 0), (None, 0)],
                         ids=["strong", "middling", "weak", "faint", "none", "wired"])
def test_a_wifi_address_has_its_signal_beside_it(panel, network, fppd_stand_in, dbm, bars):
    """An interface with a Wi-Fi signal has a wedge of up to seven rows at the
    right of its line, one more for each 15% of signal from 5% up; a wired
    one, or no signal at all, has none.

    7bb639e16: read over nl80211, not the wireless extensions Wi-Fi 7 drivers
    don't have."""
    network.add("wlan7", "198.51.100.7/24")
    env = {"FAKEWIFI": f"wlan7={dbm}"} if dbm else {}
    panel.boot(preload=[shims.build("fakewifi.c", libs=("-ldl", "-I/usr/include/libnl3"))], extra_env=env)
    f = panel.wait_for(lambda f: "wlan7:198.51.100.7" in f.line(1), what="the address")
    lit = [y for y in range(8, 16) if f.pixel(127, y)]
    assert lit == list(range(16 - bars, 16)), f"signal rows {lit}"
    assert not any(f.pixel(127, y) for y in range(8)), "a signal beside the host name"


def test_a_box_whose_fppd_never_starts_says_so(panel):
    """With no fppd and no address: "FPP Booting..." and "Booting." with a dot
    more each second, over the cape's logo. After a minute the first says "No
    Network", and after 75 s the second says fppd is not running."""
    panel.media.put("tmp/cape-image.xbm", "#define c_width 16\n#define c_height 8\nstatic char c_bits[] = {\n"
                    + "0x00, 0xff, " * 8 + "};\n")
    preload, env = oled.fast_clock(20)
    panel.boot(preload=preload, extra_env=env)

    def below(f, left=9):
        # the logo's top row is this line's last: read right of the logo's lit half
        return f.text_at(17, left=left)

    f = panel.wait_for(lambda f: (f.line(0), below(f)) == ("FPP Booting...", "Booting..."),
                       what="the boot notice")
    logo = [[f.pixel(x, y) for x in range(17)] for y in range(24, 32)]
    assert logo == [[1] * 8 + [0] * 9] * 8, f"the cape's logo: {logo}"
    panel.wait_for(lambda f: (f.line(0), below(f, 12)) == ("No Network", "PD is not running.."),
                   what='"FPPD is not running.."')
    seen = [(f.line(0), below(f)) for f in panel.frames() if f.line(0) in ("FPP Booting...", "No Network")]
    assert {b for a, b in seen if a == "FPP Booting..."} == {"Booting" + "." * n for n in range(1, 9)}
    # the page's count is a second a redraw: a minute, then 15 more seconds
    booting = [b for a, b in seen if a == "FPP Booting..."]
    between = [b for a, b in seen if a == "No Network" and b.startswith("Booting")]
    assert 55 <= len(booting) <= 62 and 13 <= len(between) <= 17, (len(booting), len(between))


SENSORS = [{"label": "CPU: ", "valueType": "Temperature", "formatted": "50.0", "value": 50.0},
           {"label": "Rail", "valueType": "Voltage", "formatted": "5.1", "value": 5.1},
           {"label": "Fan", "valueType": "FanSpeed", "formatted": "1200", "value": 1200}]


def test_enter_shows_the_sensors_before_the_menu(panel, fppd_stand_in):
    """On a box with sensors Enter shows them, a temperature in both units;
    Down brings the next to the top and the first round to the end, Up goes
    back, and Enter again opens the main menu."""
    fppd_stand_in.say(sensors=SENSORS)
    panel.boot()
    panel.wait_for(lambda f: f.text_at(17) == "Player: idle", what="fppd's status")
    lines = ["CPU: 50.0C (122.0F)", "Rail 5.1", "Fan 1200"]

    def shows(*want):
        return lambda f: status_lines(f)[:3] == list(want)

    panel.press("Enter", shows(*lines), what="the sensors")
    panel.press("Down", shows(*lines[1:], lines[0]), what="the second sensor on top")
    panel.press("Up", shows(*lines), what="the first on top again")
    panel.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")


@pytest.mark.parametrize("ssid, key, size, scale", [
    ("FPP", "Christmas", 50, 2),
    ("A Christmas Light Show On A Hill", "jingle bells jingle all the way 2026", 55, 1),
], ids=["doubled", "single"])
def test_a_tethering_box_shows_the_hotspots_qr_code(panel, network, fppd_stand_in, ssid, key, size, scale):
    """While the box is a Wi-Fi hot spot (fppinit writes its QR code to
    media/tmp) the page gives way to the code every other 15 seconds: each
    module two pixels wide if it fits, and otherwise the version with more
    error correction, a pixel each. The code is the file's, module for
    module."""
    network.add("eth7", "198.51.100.7/24")
    files = {}
    # as FPPINIT_Network.cpp makes them
    for level, margin in (("L", "0"), ("H", "3")):
        files[level] = subprocess.run(
            ["qrencode", "-t", "ASCII", "-m", margin, "-s", "6", "-l", level, "-o", "-",
             f"WIFI:T:WPA;S:{ssid};P:{key};;"], check=True, capture_output=True, text=True).stdout
        panel.media.put(f"tmp/wifi-{level}.ascii", files[level])
    rows = [l[::2] for l in files["L" if scale == 2 else "H"].splitlines()]
    assert len(rows) * scale == size
    preload, env = oled.fast_clock(8)
    panel.boot(preload=preload, extra_env=env)
    f = panel.wait_for(lambda f: "WiFi" in f.text_at((64 - size) // 2 + 12, left=12 + size), what="the QR code")
    top = (64 - size) // 2
    got = ["".join("#" if f.pixel(2 + x, top + y) else " " for x in range(0, size, scale))
           for y in range(0, size, scale)]
    assert got == [r.ljust(len(rows)) for r in rows]
    seen = len(panel.frames())
    panel.wait_until(lambda: any(g.text_at(17) == "Player: idle" for g in panel.frames()[seen:]),
                     what="the status again")


@pytest.mark.parametrize("display, pages, turned, top, rows", [
    (3, 4, False, 0, (9, 17)),
    (34, 16, False, 0, range(23, 80, 10)),
    (7, 8, False, 0, range(16, 64, 8)),
    (8, 8, True, 48, range(0, 48, 8)),
], ids=["128x32", "128x128", "two-colour", "two-colour-flipped"])
def test_the_status_page_fits_each_display(panel, network, fppd_stand_in, display, pages, turned, top, rows):
    """The same status on the other displays. 128x32 has room for one address
    and two lines of status, which go round; 128x128 spaces the lines out; a
    two-colour one keeps the addresses in its yellow band, which is at the
    bottom when it is mounted the other way up."""
    network.add("eth7", "198.51.100.7/24")
    fppd_stand_in.say(**SHOW)
    panel.boot(display=display)
    small = pages == 4
    want = {tuple(SHOW_LINES)}
    if small:
        want = {(SHOW_LINES[i], SHOW_LINES[(i + 1) % 6]) for i in range(6)}
    tops, seen = set(), set()

    def all_seen():
        f = panel.shown(pages)
        f = f.turned() if turned else f
        got = tuple(f.text_at(y) for y in rows)
        if got in want:
            seen.add(got)
            if small:
                tops.add(f.text_at(0))
            else:
                tops.update((f.text_at(top), f.text_at(top + (10 if pages == 16 else 8))))
        return seen == want and {HOST[:21], "eth7:198.51.100.7"} <= tops
    try:
        panel.wait_until(all_seen, timeout=25)
    except AssertionError as e:
        f = panel.shown(pages)
        raise AssertionError(f"{seen}\n{tops}\nlast:\n" + (f.turned() if turned else f).text()) from e


def test_the_test_button_steps_through_the_patterns(panel, web_stand_in):
    """A cape's Test button starts a pattern, and each press after it the
    next, until Off; Up and Down halve and double its speed, to no less than
    100 ms a step. Test Multisync does the same on every player.

    8087a460b, which added the chases and the speed."""
    panel.boot(buttons=("Test", "Up", "Down", "Test Multisync"))
    panel.wait_for(lambda f: f.line(0), what="the status page")

    def press(button):
        n = len(web_stand_in.commands())
        panel.keys.hold(button, lambda: len(web_stand_in.commands()) > n)
        got = web_stand_in.commands()[n:]
        assert len(got) == 1, f"{button}: {got}\n{panel.log()}"
        c = got[0]
        return (c["command"], *c["args"], c["multisyncCommand"])

    cycle = ("Test Start", "500", "RGB Cycle", "", "R-G-B", False)
    assert press("Test") == cycle
    assert press("Up") == (cycle[0], "1000", *cycle[2:])
    assert [press("Down")[1] for _ in range(5)] == ["500", "250", "125", "100", "100"]
    assert press("Test") == ("Test Start", "500", "RGB Cycle", "", "R-G-B-All-None", False)
    assert press("Test") == ("Test Start", "500", "RGB Chase", "", "R-G-B", False)
    assert press("Test Multisync") == ("Test Start", "500", "RGB Chase", "", "R-G-B-All-None", True)
    assert press("Test") == ("Test Stop", False)


def test_the_display_sleeps_after_three_minutes_and_wakes(panel, network, fppd_stand_in):
    """Untouched for three minutes, in a menu here, the display goes blank. A
    button only wakes it, to the status page; so does a sequence starting."""
    network.add("eth7", "198.51.100.7/24")
    preload, env = oled.fast_clock(20)
    panel.boot(preload=preload, extra_env=env)
    panel.wait_for(lambda f: f.text_at(17) == "Player: idle", what="fppd's status")

    def asleep():
        return not any(panel.last().data)

    def awake():
        return any(panel.last().data)

    panel.keys.hold("Enter", lambda: panel.last().title == "Main Menu")
    awake_at = panel.last().ms
    panel.wait_until(asleep, timeout=20, what="the display off")
    # 180 s at 20 times the speed
    assert panel.last().ms - awake_at > 7000, panel.last().ms - awake_at
    assert panel.keys.hold("Down", awake), panel.log()
    assert not panel.last().title, "woken in the menu"
    panel.wait_until(asleep, timeout=20, what="the display off again")
    fppd_stand_in.say(**SHOW)
    panel.wait_until(awake, what="the display on for the show")
    panel.wait_until(lambda: status_lines(panel.last()) == SHOW_LINES, what="the show")


def test_the_display_goes_off_while_its_i2c_pins_are_something_else(panel, network, fppd_stand_in, web_stand_in):
    """fppd takes the display's I2C pins for something else by asking fppoled
    for the display off (PinCapabilities::enableOledScreen, in the shared
    memory "fppoled") and waiting for it to say it is. The display is blanked,
    the cape's I2C enable pin released, and nothing more sent to the display,
    though the Test button still works. Asked for it back, fppoled sets the
    pin and draws the status again."""
    if not oled.in_container():
        pytest.skip("the I2C enable pin is a file only in the container")
    network.add("eth7", "198.51.100.7/24")
    panel.media.put("tmp/cape-info.json", '{"controls": {"I2CEnable": "TF-5"}}')
    pin = "/tmp/GPIO-TF-5"
    panel.boot(buttons=("Test", "Enter"))
    panel.wait_for(lambda f: f.text_at(17) == "Player: idle", what="fppd's status")
    assert os.path.exists(pin), "the I2C bus was not enabled"
    with open("/dev/shm/fppoled", "r+b") as f, mmap.mmap(f.fileno(), 1024) as m:
        def word(i):
            return struct.unpack_from("I", m, 4 * i)[0]
        assert word(1) == 1, "the display is not said to be on"
        struct.pack_into("I", m, 8, 1)
        panel.wait_until(lambda: word(1) == 0, what="the display said to be off")
        assert not any(panel.last().data), "the display was left on"
        assert not os.path.exists(pin), "the I2C bus is still enabled"
        sent = len(panel.stream())
        assert panel.keys.hold("Test", web_stand_in.commands), panel.log()
        assert web_stand_in.commands()[0]["command"] == "Test Start"
        assert len(panel.stream()) == sent, "sent to the display while it was off"
        struct.pack_into("I", m, 8, 0)
        panel.wait_until(lambda: word(1) == 1, what="the display said to be on")
        panel.wait_until(lambda: panel.last().text_at(17) == "Player: idle", what="the status drawn again")
        assert os.path.exists(pin), "the I2C bus was not enabled again"


def test_fppoled_waits_for_the_displays_i2c_bus_to_appear(panel):
    """fppoled starts before udev has made the I2C device nodes: it waits for
    the display's, and then draws.

    Regression: 4b8087bc7. The first open failed at every boot, and the
    display stayed dark until fppoled tried again after cape detection --
    or for good, with the display type unchanged."""
    if not oled.in_container():
        pytest.skip("takes away /dev/i2c-0: only in run.sh's container")
    os.remove("/dev/i2c-0")
    try:
        panel.boot()
        log = os.path.join(oled.MEDIA, "logs", "fppd.log")
        panel.wait_until(lambda: os.path.exists(log) and "Waiting for /dev/i2c-0 to appear" in open(log).read(),
                         what="fppoled to wait for the bus")
        assert panel.last() is None
    finally:
        os.symlink("/dev/null", "/dev/i2c-0")
    panel.wait_for(lambda f: f.line(0) == "FPP Booting...", what="the status page")


def test_a_button_from_the_gpio_page_works_beside_one_whose_pin_is_missing(panel):
    """A button that gpio.json gives an OLED Navigation command, in the form
    FPP 9 saved it and with no mode, opens the menu, though another entry's
    pin never appears (an expander that isn't there): fppoled waits 15 s for
    it, says which, and leaves it out."""
    if not oled.in_container():
        pytest.skip("pins that are files (TF-1): only in run.sh's container")

    def nav(action):
        return {"command": "OLED Navigation", "args": [action]}
    panel.media.put("config/gpio.json", json.dumps([
        {"pin": "TF-1", "enabled": True, "rising": nav("Enter")},
        {"pin": "pca9675-3", "enabled": True, "mode": "gpio", "rising": [nav("Down")], "falling": []},
        {"pin": "TF-2", "enabled": False, "mode": "gpio", "rising": [], "falling": [nav("Up")]}]))
    preload, env = oled.fast_clock(4)
    panel.boot(buttons=(), preload=preload, extra_env=env)
    panel.wait_for(lambda f: f.line(0) == "FPP Booting...", what="the status page")
    assert "waiting for 1 input pin(s) to appear: pca9675-3" in panel.log()
    with open("/tmp/GPIO-TF-1", "w"):
        pass
    try:
        panel.wait_for(lambda f: f.title == "Main Menu", what="the main menu")
    finally:
        os.remove("/tmp/GPIO-TF-1")
