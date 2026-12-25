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


@pytest.mark.parametrize("why", ["too-few-ports", "no-receiver-ports", "another-driver", "no-port-list"])
def test_a_cape_that_cannot_carry_the_strings_leaves_the_config_alone(box, why):
    """The attached cape's definition has no port for one of the strings, no
    differential port where a smart receiver is set up, is for another
    driver, or lists no ports: the config stays byte for byte as it was, so
    the old cape still finds it, and the boot log says why there is no
    output. The strings that would fit are not moved on their own.

    Regression: d0e2ad815.
    """
    new = {"too-few-ports": definition(box.driver, 8),
           "no-receiver-ports": definition(box.driver, 16, receivers=(1, 4)),
           "another-driver": definition("Another", 16),
           "no-port-list": dict(definition(box.driver, 16), outputs={"0": {"pin": "P1-3"}})}[why]
    box.cape(NewCape=new)
    before = box.save(strings(box.driver, "OldCape", port(0),
                              port(8, receiver=1 if why == "no-receiver-ports" else 0)))
    for _ in range(2):
        out = box.boot()
        assert box.text() == before, box.text()
        assert f"No string definition for {box.driver} output 'OldCape'" in out and NONE_FIT in out, out[-3000:]


@pytest.mark.parametrize("number,fits", [(3, False), (4, True), (7, True), (8, False)])
def test_a_smart_receiver_needs_a_differential_port(box, number, fits):
    """On a cape whose ports 5 to 8 are differential, a smart receiver on
    one of those (numbered 4 to 7 in the config) moves to the cape, and one
    on the port before or after does not, with no pixels set on it yet.

    Regression: d0e2ad815.
    """
    box.cape(NewCape=definition(box.driver, 16, receivers=(5, 4)))
    mine = strings(box.driver, "OldCape", port(0), port(number, pixels=0, receiver=2))
    before = box.save(mine)
    box.boot()
    if fits:
        assert box.outputs() == [dict(mine, subType="NewCape", pinoutVersion="2.x")], box.text()
    else:
        assert box.text() == before, box.text()


@pytest.mark.parametrize("name,version,cape,expect", [
    ("F8-B", "2.x", {"F8-B-v2": "2.x"}, None),
    ("F8-B", "3.x", {"F8-B-v3": "3.x"}, None),
    ("F8-B", "1.x", {"F8-B-v2": "2.x"}, ("F8-B", "2.x")),
    ("OldCape", "1.x", {"F16-B-v3": "1.x"}, ("F16-B", "3.x")),
    ("OldCape", "2.x", {"Plain": None}, ("Plain", "1.x")),
    ("OldCape", "3.x", {"Plain": "2.x"}, ("Plain", "2.x")),
], ids=["v2-is-there", "v3-is-there", "only-v2-now", "to-a-v3", "to-one-with-no-version", "to-a-plain-2.x"])
def test_a_beaglebone_definition_is_named_with_its_pinout_version(bbb, name, version, cape, expect):
    """BBB48String finds "F8-B-v2.json" from the name F8-B and pinout version
    2.x. A config that finds its definition so is left alone; one pointed at
    such a file gets the name without the suffix and the version to match,
    or the driver would look for "F8-B-v2-v2" or the version 1 pins.

    Regression: d0e2ad815.
    """
    bbb.cape(**{n: definition("BBB48String", 8, v) for n, v in cape.items()})
    mine = strings("BBB48String", name, port(0), port(3), pinoutVersion=version)
    before = bbb.save(mine)
    bbb.boot()
    if expect is None:
        assert bbb.text() == before, bbb.text()
    else:
        assert bbb.outputs() == [dict(mine, subType=expect[0], pinoutVersion=expect[1])], bbb.text()


@pytest.mark.parametrize("name,cape,expect", [
    ("PiHat", "PiHat-DPIPixels", None),
    ("rPi-MFC", "rPi-MFC-DPIPixels", None),
    ("rPi-28D", "rPi-28D-DPIPixels-4", None),
    ("MyHat", "MyHat-DPIPixels", None),
    ("", "NewCape", None),
    ("DPIPixels", "NewCape", None),
    ("PiHat", "NewCape", "NewCape"),
    ("rPi-28D", "rPi-28D-DPIPixels", "rPi-28D-DPIPixels"),
    ("MyHat", "NewCape", "NewCape"),
])
def test_a_pi_config_finds_its_definition_the_way_the_driver_does(pi, name, cape, expect):
    """DPIPixels reads "<name>-DPIPixels" when there is no definition of the
    plain name ("rPi-28D-DPIPixels-4" for an rPi-28D), and needs none for its
    generic config. A config it would find is left alone; one it would not
    is pointed at what the cape has.

    Regression: d0e2ad815.
    """
    pi.cape(**{cape: definition("DPIPixels", 8)})
    mine = strings("DPIPixels", name, port(0), port(3))
    before = pi.save(mine)
    pi.boot()
    if expect is None:
        assert pi.text() == before, pi.text()
    else:
        assert pi.outputs() == [dict(mine, subType=expect, pinoutVersion="2.x")], pi.text()


def test_each_string_output_of_a_config_is_judged_on_its_own(box):
    """A config with several outputs, booted on another cape: the one the
    cape can carry moves, and the ones that are switched off, need more
    ports, have their definition, or are for a driver with no definitions
    stay exactly as they were, in their order.

    Regression: d0e2ad815.
    """
    box.cape(NewCape=definition(box.driver, 8), Kept=definition(box.driver, 4))
    outputs = [strings(box.driver, "OldCape", port(0), enabled=0),
               strings(box.driver, "OldCape", port(12)),
               strings(box.driver, "Kept", port(1), pinoutVersion="1.x"),
               strings(box.driver, "OldCape", port(5), port(6)),
               strings("BBBSerial", "OldCape", port(0)),
               {"type": "Other", "enabled": 1, "mine": [1, 2, {"a": None}]}]
    expect = copy.deepcopy(outputs)
    expect[3].update(subType="NewCape", pinoutVersion="2.x")
    box.save(*outputs)
    box.boot()
    assert box.outputs() == expect, box.text()


@pytest.mark.parametrize("cape", ["no-cape", "no-definitions", "damaged-definitions"])
def test_with_no_cape_to_go_by_the_config_is_left_alone(box, cape):
    """Booted with the cape off, with one that has no string definitions (a
    panel cape), or with definitions that can't be read: the config is not
    touched, and is there when the cape is back.

    Regression: d0e2ad815.
    """
    if cape == "no-definitions":
        box.sb.write("tmp/strings/README.txt", "nothing here")
        box.sb.write("tmp/strings/nested.json/file", "a directory")
    elif cape == "damaged-definitions":
        box.cape(Empty="", Cut=json.dumps(definition(box.driver, 16))[:40], List=[definition(box.driver, 16)])
    before = box.save(strings(box.driver, "OldCape", port(0), port(5)))
    box.boot()
    assert box.text() == before, box.text()


def test_one_damaged_definition_does_not_hide_the_cape_s_good_one(box):
    """A cape with an unreadable string definition, and an unreadable default
    config, beside a good definition: the good one is taken.

    Regression: d0e2ad815.
    """
    box.cape(Bad='{"driver": "', NewCape=definition(box.driver, 8))
    box.sb.write(f"tmp/defaults/config/{box.file}", '{"channelOutputs": [{')
    mine = strings(box.driver, "OldCape", port(0), port(5))
    box.save(mine)
    box.boot()
    assert box.outputs() == [dict(mine, subType="NewCape", pinoutVersion="2.x")], box.text()


@pytest.mark.parametrize("content", [
    "", '{"channelOutputs": [{"type": "', "[]", "{}", '{"channelOutputs": {"a": 1}}',
    '{"channelOutputs": [5, "x", null, [], {}, {"type": 7, "enabled": 1}, {"type": "%s", "enabled": "yes"}]}',
], ids=["empty", "cut-short", "a-list", "no-outputs", "outputs-not-a-list", "entries-of-the-wrong-type"])
def test_a_damaged_string_config_is_not_rewritten(box, content):
    """An empty, cut short or wrongly shaped string config, booted with a
    cape attached: fppinit goes on with the boot and leaves the file as it
    found it, for the user to restore or repair.

    Regression: d0e2ad815.
    """
    box.cape(NewCape=definition(box.driver, 16))
    content = content.replace("%s", box.driver)
    box.sb.write(box.config, content)
    box.boot()
    assert box.text() == content, box.text()


def test_damaged_port_entries_are_kept_when_the_config_moves(box):
    """Entries in the port list that make no sense (not an object, no string
    list, a pixel count that is text) don't stop the rest from moving to the
    new cape, and are still in the file afterwards.

    Regression: d0e2ad815.
    """
    odd = [5, {"portNumber": "x", "virtualStrings": [{"pixelCount": 9}]},
           {"portNumber": 40, "virtualStrings": {"a": 1}},
           {"portNumber": 41, "virtualStrings": [3, {"pixelCount": "many"}], "differentialType": "x"}]
    box.cape(NewCape=dict(definition(box.driver, 8), groups=[4, {"type": 5}, {"type": "differential", "start": "x"}]))
    mine = strings(box.driver, "OldCape", port(2), *odd)
    box.save(mine)
    box.boot()
    assert box.outputs() == [dict(mine, subType="NewCape", pinoutVersion="2.x")], box.text()


def test_a_definition_that_fpp_ships_needs_no_cape_of_that_name(box):
    """A config for a definition in FPP's own folder for the board
    (/opt/fpp/capes/<board>/strings) keeps it, whatever the attached cape
    has; without that file it moves to the cape's.

    Regression: d0e2ad815.
    """
    box.cape(NewCape=definition(box.driver, 16))
    mine = strings(box.driver, "Shipped", port(0), port(5))
    before = box.save(mine)
    box.sb.tree_dir("/opt/fpp/capes", {f"{box.board}/strings/Shipped.json": definition(box.driver, 8)})
    box.boot()
    assert box.text() == before, box.text()
    box.sb.tree_dir("/opt/fpp/capes", {f"{box.board}/strings/Another.json": definition(box.driver, 8)})
    box.boot()
    assert box.outputs() == [dict(mine, subType="NewCape", pinoutVersion="2.x")], box.text()
