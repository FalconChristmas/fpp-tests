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
