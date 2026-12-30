"""The bit timing each pixel protocol is sent with, against what the Pixel
Strings page says of it. The page offers only protocols of one timing group
together, as all ports of a controller share one timing; fppd has a table of
its own (PixelString::protocolTiming()). Where the two differ, the page lets
a user pick a mix that fppd then sends wrong to some of the ports.

The BeagleBone's shift string output is what uses the timing: bbsim.py.

Coverage, not a red check: no fix is behind it.
"""

import os
import re

import pytest

from bbsim import beagle, string_cape  # noqa: F401 -- beagle is a fixture
from test_bbshiftstring_frames import light_values, port, ports, start, timing

GROUPS = ["ucs1903", "tm1803", "gw6205", "tm1804", "sk6822", "ucs1912", "ge8822", "ws281x"]


def page(tree):
    """{group: ((t0, t1, period), [protocol, ...])} from the page's source."""
    with open(os.path.join(tree, "www", "co-pixelStrings.php")) as f:
        code = f.read()
    cells = {m[0]: tuple(int(n) for n in m[1:]) for m in re.findall(
        r"\{ id: '(\w+)',\s*label: '[^']*',\s*t0: (\d+),\s*t1: (\d+),\s*period: (\d+) \}", code)}
    names = dict(re.findall(r"^ {8}'(\w+)':\s*'([\w ,]+)'", code.split("var PIXEL_TIMING_PROTOCOLS = {")[1].split("};")[0],
                            re.M))
    names["ws281x"] = ",".join(re.findall(r"'([\w,]+)'", re.sub(
        r"//.*", "", code.split("var PIXEL_PROTOCOLS_WS281X = [")[1].split("].join")[0])))
    # and the ones that share its timing but not its polarity or width
    names["ws281x"] += re.search(r"return PIXEL_PROTOCOLS_WS281X \+ '([\w,]+)'", code)[1]
    return {g: (cell, names[g].split(",")) for g, cell in cells.items()}


def test_the_groups_here_are_the_ones_on_the_page(fppd):
    """So that a group added to the page is not left out below."""
    assert sorted(page(fppd.tree)) == sorted(GROUPS)


@pytest.mark.parametrize("group", GROUPS)
def test_the_protocols_of_a_timing_group_are_sent_with_its_timing(beagle, group):
    """A controller with a port for every protocol in the group: the ports
    all agree, so no warning, and the PRU is given the group's three times,
    each cut down to the PRU's 4 ns steps."""
    cell, protocols = page(beagle.fppd.tree)[group]
    count = -(-len(protocols) // 8) * 8
    start(beagle, ports(count, {n: port(n, p) for n, p in enumerate(protocols)}), cape=string_cape(count))
    light_values(beagle.fppd)
    _, _, dram = beagle.string_frame()
    assert timing(dram) == [ns // 4 * 4 for ns in cell], protocols
    assert not [w for w in beagle.warnings() if "timing" in w], beagle.warnings()

