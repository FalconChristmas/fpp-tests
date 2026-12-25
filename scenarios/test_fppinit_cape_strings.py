"""A pixel string config whose cape has gone, at the next boot: fppinit
points it at a string definition of the cape that is there now, when one can
carry what is configured, and otherwise leaves it alone (fpp d0e2ad815).

The file holds every string a user has set up, and nothing keeps a copy of
it, so what each scenario compares is the whole file: only the definition's
name and pinout version may change, and a boot that changes nothing leaves
its bytes as they were.

Each board has its own file, driver and way of naming a definition. In
Docker the fppinit that runs is built for the board (fppinit.py).
test_fppinit.py has which of several definitions is taken.
"""

import copy
import json

import pytest

from bbcape import pixel_output
from fppinit import sandbox

# board: (its string config, its string driver)
BOARDS = {"pi": ("co-pixelStrings.json", "DPIPixels"),
          "bb64": ("co-bbbStrings.json", "BBShiftString"),
          "bbb": ("co-bbbStrings.json", "BBB48String")}
NONE_FIT = "none of the cape's fit its configured outputs"


class Box:
    """A player of one kind of board, in the fppinit sandbox."""

    def __init__(self, sb, board):
        self.sb = sb
        self.board = board
        self.file, self.driver = BOARDS[board]
        self.config = "config/" + self.file

    def cape(self, **definitions):
        """What cape detection unpacks for the attached cape."""
        for name, d in definitions.items():
            self.sb.write(f"tmp/strings/{name}.json", d)

    def save(self, *outputs):
        """The config as saved, in a layout fppinit would not write, so a
        rewrite with the same values shows."""
        text = json.dumps({"channelOutputs": list(outputs), "note": "mine"}, indent=7) + "\n\n"
        self.sb.write(self.config, text)
        return text

    def boot(self):
        r = self.sb.run("setupChannelOutputs")
        out = r.stdout + r.stderr
        assert r.returncode == 0 and "terminate called" not in out and "Sanitizer" not in out, out[-3000:]
        return out

    def text(self):
        return self.sb.media_file(self.config)

    def outputs(self):
        return json.loads(self.text())["channelOutputs"]


@pytest.fixture(params=list(BOARDS))
def box(request):
    with sandbox(request.param) as sb:
        yield Box(sb, request.param)


@pytest.fixture
def pi():
    with sandbox("pi") as sb:
        yield Box(sb, "pi")


@pytest.fixture
def bbb():
    with sandbox("bbb") as sb:
        yield Box(sb, "bbb")


def definition(driver, ports, version="2.x", receivers=None):
    """A cape's string definition. receivers: (first port, count) of its
    differential ports, counted from 1 as the capes do."""
    d = {"driver": driver, "outputs": [{"pin": f"P1-{n + 3}"} for n in range(ports)]}
    if version:
        d["pinoutVersion"] = version
    if receivers:
        d["groups"] = [{"type": "led", "start": 1, "count": ports},
                       {"type": "differential", "start": receivers[0], "count": receivers[1]}]
    return d


def port(number, pixels=50, receiver=0):
    """A port with settings of the user's own."""
    p = pixel_output(number, pixels, number * 300)
    p["differentialType"] = receiver
    p["virtualStrings"][0].update(description=f"Roof {number}", colorOrder="GRB", brightness=35,
                                  gamma="2.2", nullNodes=2, zigZag=10, reverse=1)
    return p


def strings(driver, name, *ports, **more):
    """One string output of the config, for the cape definition `name`."""
    return {"type": driver, "subType": name, "enabled": 1, "startChannel": 1, "channelCount": 9000,
            "outputCount": len(ports), "pinoutVersion": "1.x", "outputs": list(ports), **more}


def test_a_config_moved_to_another_cape_keeps_every_string(box):
    """The SD card goes to another cape that can carry the strings: after the
    boot the config names that cape's definition and pinout version, and
    every port, channel number and setting is as the user left it. The
    cape's smaller definition is for another driver, and is not taken. The
    next boot leaves the file alone.

    Regression: d0e2ad815.
    """
    mine = strings(box.driver, "OldCape", port(0), port(1, 120), port(6, 7), port(9, 0))
    box.save(mine)
    other = definition("Another", 8)
    if box.driver != "BBB48String":
        del other["driver"]  # an older definition: for the board's first driver
    box.cape(NewCape=definition(box.driver, 12), Other=other)
    out = box.boot()
    assert "switching it to the cape's 'NewCape'" in out, out[-3000:]
    expect = dict(mine, subType="NewCape", pinoutVersion="2.x")
    assert json.loads(box.text()) == {"channelOutputs": [expect], "note": "mine"}, box.text()

    after = box.text()
    box.boot()
    assert box.text() == after, "the second boot changed the config again"
