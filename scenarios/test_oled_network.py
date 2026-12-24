"""The wired network's settings changed from the box: fppoled's Network page
(a cape with all four of Up, Down, Back and Enter), on a fake SSD1306 with the
buttons of oled.AdcButtons. What it writes is config/interface.eth0 and
config/dns, which the web UI's Network page and the boot scripts read.

eth0 has a documentation address (oled.Network): the container's own eth0, or
a dummy where there is none.
"""

import os

import pytest

import oled
import shims
from oled import network, panel  # noqa: F401 -- fixtures

STATIC = ("INTERFACE=eth0\nPROTO=static\nADDRESS=192.0.2.40\nNETMASK=255.255.255.0\n"
          "GATEWAY=192.0.2.1\n")
DNS = 'DNS1="192.0.2.53"\nDNS2="203.0.113.53"\n'


def config(name):
    with open(os.path.join(oled.MEDIA, "config", name)) as f:
        return f.read()


def network_page(panel):
    """From boot to the Network page, whose title is the interface."""
    panel.main_menu()
    return panel.choose("Network", lambda f: f.title == "eth0", what="the Network page")


@pytest.fixture
def static(panel, network):
    """A box with a static address, on its Network page."""
    network.add("eth0", "198.51.100.7/24")
    panel.media.put("config/interface.eth0", STATIC)
    panel.media.put("config/dns", DNS)
    panel.boot()
    network_page(panel)
    return panel


def test_the_network_page_shows_the_saved_static_settings(static):
    """With a static address saved, the page shows the saved address, netmask,
    gateway and DNS servers, not the ones in use; Down scrolls to the sixth
    line. Back returns to the main menu, and nothing was written."""
    f = static.last()
    assert f.menu() == ["Type: Static", "IP:192.0.2.40", "NM:255.255.255.0", "GW:192.0.2.1", "D1:192.0.2.53"]
    static.move_to("D2:203.0.113.53")
    static.press("Back", lambda f: f.title == "Main Menu", what="the main menu")
    assert (config("interface.eth0"), config("dns")) == (STATIC, DNS)


def test_choosing_the_type_switches_between_dhcp_and_static(panel, network, tmp_path):
    """On DHCP the page shows the address, netmask, gateway and DNS servers
    in use, and only Type can be chosen. Enter on it switches to Static,
    saving what is in use as the static settings; Enter again goes back to
    DHCP, and the address leaves the file."""
    network.add("eth0", "198.51.100.7/24", gateway="198.51.100.1")
    resolv = tmp_path / "resolv.conf"
    resolv.write_text("# made by the test\nsearch example\nnameserver 192.0.2.53\nnameserver 203.0.113.53\n")
    panel.boot(preload=[shims.build("fakesys.c")], extra_env={"FAKESYS": f"/etc/resolv.conf={resolv}"},
               LogLevel_Command="debug")
    in_use = ["IP:198.51.100.7", "NM:255.255.255.0", "GW:198.51.100.1", "D1:192.0.2.53"]
    assert network_page(panel).menu() == ["Type: DHCP", *in_use]

    # Down does nothing on DHCP: Enter after it still acts on Type
    assert panel.keys.hold("Down", lambda: "OLED button action: Down" in panel.log()), panel.log()
    assert panel.last().selected() == "Type: DHCP"

    f = panel.press("Enter", lambda f: f.selected() == "Type: Static", what="Static")
    assert f.menu() == ["Type: Static", *in_use]
    assert config("interface.eth0") == ("INTERFACE=eth0\nPROTO=static\nADDRESS=198.51.100.7\n"
                                        "NETMASK=255.255.255.0\nGATEWAY=198.51.100.1\n")
    assert config("dns") == DNS

    panel.press("Enter", lambda f: f.selected() == "Type: DHCP", what="DHCP")
    assert config("interface.eth0") == "INTERFACE=eth0\nPROTO=dhcp\n"


def test_a_network_without_a_gateway_shows_none(panel, network):
    """On DHCP with no default route the gateway's line is empty.

    Regression: 69942a995. The gateway was whatever had been on the stack."""
    network.add("eth0", "198.51.100.7/24")
    panel.boot()
    assert network_page(panel).menu()[:4] == ["Type: DHCP", "IP:198.51.100.7", "NM:255.255.255.0", "GW:"]


def digits(f):
    """The address on the edit page, as drawn: "192.000.002.040"."""
    return f.plain(22)


def cursor(f):
    """Which character of it the marks above and below point at."""
    # the mark above is a triangle on rows 15-19, widest at the bottom
    lit = [x for x in range(1, 127) if f.pixel(x, 19)]
    assert lit, "no cursor"
    return (lit[0] - 9) // 6


def enter_address(panel, address):
    """Types `address` ("010.001.002.003") on the edit page: Up or Down,
    whichever is nearer, until each digit is right, and Enter to the next; the
    last Enter is left to the caller."""
    places = [i for i in range(15) if i % 4 != 3]
    for i in places:
        while digits(panel.last())[i] != address[i]:
            was = digits(panel.last())
            up = (int(address[i]) - int(was[i])) % 10 <= 5
            panel.press("Up" if up else "Down", lambda f: digits(f) != was, what="another digit")
        if i != places[-1]:
            panel.press("Enter", lambda f: cursor(f) == places[places.index(i) + 1], what="the next digit")


@pytest.mark.parametrize("line, title, was, file, key", [
    ("IP:192.0.2.40", "IP Address", "192.000.002.040", "interface.eth0", "ADDRESS=192.0.2.40"),
    ("NM:255.255.255.0", "Netmask", "255.255.255.000", "interface.eth0", "NETMASK=255.255.255.0"),
    ("GW:192.0.2.1", "Gateway", "192.000.002.001", "interface.eth0", "GATEWAY=192.0.2.1"),
    ("D1:192.0.2.53", "DNS 1", "192.000.002.053", "dns", 'DNS1="192.0.2.53"'),
    ("D2:203.0.113.53", "DNS 2", "203.000.113.053", "dns", 'DNS2="203.0.113.53"'),
], ids=["address", "netmask", "gateway", "dns1", "dns2"])
def test_an_address_typed_in_on_the_box_is_saved(static, line, title, was, file, key):
    """Choosing a line opens it for editing with three digits a part. Typed
    over with 203.0.112.120, it shows on the page and is saved without the
    leading zeros; every other setting stays as it was."""
    f = static.choose(line, lambda f: f.title == title, what=f"{title} to edit")
    assert digits(f) == was
    enter_address(static, "203.000.112.120")
    static.press("Enter", lambda f: f.title == "eth0", what="the Network page")
    new = line[:3] + "203.0.112.120"
    static.move_to(new)
    before = {"interface.eth0": STATIC, "dns": DNS}
    changed = before[file].replace(key, key.split("=")[0] + "=" + ('"203.0.112.120"' if file == "dns" else "203.0.112.120"))
    assert changed != before[file]
    before[file] = changed
    assert {n: config(n) for n in before} == before


def test_back_steps_out_of_an_address_without_saving_it(static):
    """On the edit page Up goes from 9 to 0 and Down from 0 to 9, Enter and
    Back step over the dots, and Back on the first digit leaves without
    saving."""
    static.choose("IP:192.0.2.40", lambda f: f.title == "IP Address", what="the address to edit")
    static.press("Down", lambda f: digits(f) == "092.000.002.040", what="1 to 0")
    static.press("Down", lambda f: digits(f) == "992.000.002.040", what="0 to 9")
    static.press("Up", lambda f: digits(f) == "092.000.002.040", what="9 to 0")
    for at in (1, 2, 4):
        static.press("Enter", lambda f: cursor(f) == at, what=f"the cursor at {at}")
    for at in (2, 1, 0):
        static.press("Back", lambda f: cursor(f) == at, what=f"the cursor at {at}")
    f = static.press("Back", lambda f: f.title == "eth0", what="the Network page")
    assert "IP:192.0.2.40" in f.menu()
    assert (config("interface.eth0"), config("dns")) == (STATIC, DNS)
