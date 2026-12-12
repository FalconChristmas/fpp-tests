"""xLights model groups over the API: GET /api/models?groups=true lists them,
GET /api/models/{name}/channels gives the channels a channel model or group
lights (what the Display Testing page tests for a group), and a group works
on a show that has no xlights-submodels.json.

The groups are channel-grid entries in config/xlights-modelgroups.json, as
scripts/genXlightsModelGroups.php writes them: each cell a '&' list of
1-based start channels (docs/PixelOverlaySubModels.md)."""

import urllib.error

import pytest

from ddp import DdpReceiver
from test_overlays import CHANNELS, fill, matrix, setup, wait_output


def group(name, grid, members, display=None, **extra):
    """A channel-grid group entry; `grid` rows are ';', columns ','."""
    rows = grid.split(";")
    g = {"Name": name, "DisplayName": display or name, "Type": "Sub",
         "SubType": "channelgrid", "IsGroup": True, "ChannelCountPerNode": 3,
         "Width": max(len(r.split(",")) for r in rows), "Height": len(rows),
         "Orientation": "horizontal", "StartCorner": "TL", "StringCount": len(rows),
         "StrandsPerString": 1, "MemberCount": members, "Grid": grid}
    g.update(extra)
    return g


def groups_file(fppd, groups):
    fppd.write("config/xlights-modelgroups.json",
               {"source": "xlights", "version": 1, "modelgroups": list(groups)})


# Members: A is RGB on 1-12 (4 nodes), W is RGBW on 13-28 (4 nodes), S is
# single colour on 31-34. D is a framebuffer model, which has no output
# channels (StartChannel 0) and must not be taken for the member at 1.
MODELS = [matrix("A", start=1, width=4, height=1),
          matrix("W", start=13, width=4, height=1, cpn=4),
          matrix("S", start=31, width=4, height=1, cpn=1),
          {"Name": "D", "Type": "FB", "Width": 20, "Height": 10, "Device": "fb9"}]
# A's nodes 1 and 2, W's nodes 1-3, S's channels 31 and 32.
MIXED = group("Mixed", "1&4,13&17;21,31&32,,", 3)
# A's nodes 2-4, out of order and with node 2 twice.
PLAIN = group("Plain", "7;4&10;4", 1)
SLASHED = group("Yard/Front", "1", 1)
POLAR = group("Wreath Polar", "1&4", 1, BufferStyle="polar")


def get_error(fppd, path):
    """The status and body fppd answers `path` with, when it is an error."""
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.get(path)
    return e.value.code, e.value.body


def test_a_group_works_without_a_submodels_file(fppd):
    """On a show with xlights-modelgroups.json and no xlights-submodels.json,
    a group is a model: GET /api/models/<group> answers it, and filling it
    lights its members' channels.

    Regression: a73822d21 (fpp, overlays). loadSubModelIndex() returned when
    the submodels file was missing, before it read the groups file, so every
    group name was unknown: effects and commands on a group did nothing."""
    setup(fppd, MODELS)
    groups_file(fppd, [PLAIN])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        assert fppd.get("/models/Plain")["Name"] == "Plain"
        fill(fppd, "Plain", [200, 100, 50])
        wait_output(fppd, rx, lambda f: any(f), "the group's fill on the wire")
        frame = rx.last()
        assert frame[3:12] == bytes([200, 100, 50]) * 3, frame[:15].hex(" ")
        assert not any(frame[:3]) and not any(frame[12:]), \
            f"lit outside channels 4-12: {[i + 1 for i, b in enumerate(frame) if b]}"


def test_the_group_list(fppd):
    """GET /api/models?groups=true lists each group's Name (the name the
    API takes, '/' made '_'), DisplayName and MemberCount; a polar entry is
    a view of one model, not a group, and is left out. A show with no groups
    file lists none.

    Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    groups_file(fppd, [MIXED, PLAIN, SLASHED, POLAR])
    fppd.start()
    got = sorted(fppd.get("/models?groups=true"), key=lambda g: g["Name"])
    assert got == [
        {"Name": "Mixed", "DisplayName": "Mixed", "MemberCount": 3},
        {"Name": "Plain", "DisplayName": "Plain", "MemberCount": 1},
        {"Name": "Yard_Front", "DisplayName": "Yard/Front", "MemberCount": 1},
    ], got
    assert fppd.get("/models/Yard_Front/channels")["Ranges"] == [[1, 3]]


def test_no_groups_file_lists_no_groups(fppd):
    """Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    fppd.start()
    assert fppd.get("/models?groups=true") == []


def test_a_groups_channels(fppd):
    """A group's channels are its cells' start channels, each as wide as the
    member model holding it, at most 3, merged into 1-based ranges in channel
    order: an RGBW member's white channel is left out (RGBW true), a single
    colour member gets its one channel (SingleColor true). A framebuffer
    model on the show does not change any member's width. PixelCount is the
    number of distinct start channels.

    Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    groups_file(fppd, [MIXED, PLAIN])
    fppd.start()
    assert fppd.get("/models/Mixed/channels") == {
        "Name": "Mixed", "PixelCount": 7, "ChannelCount": 17,
        "Ranges": [[1, 6], [13, 15], [17, 19], [21, 23], [31, 32]],
        "SingleColor": True, "RGBW": True}
    assert fppd.get("/models/Plain/channels") == {
        "Name": "Plain", "PixelCount": 3, "ChannelCount": 9, "Ranges": [[4, 12]],
        "SingleColor": False, "RGBW": False}


def test_a_channel_models_channels(fppd):
    """A channel model's channels are its whole range, white included.

    Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    fppd.start()
    assert fppd.get("/models/A/channels") == {
        "Name": "A", "PixelCount": 4, "ChannelCount": 12, "Ranges": [[1, 12]],
        "SingleColor": False, "RGBW": False}
    w = fppd.get("/models/W/channels")
    assert (w["Ranges"], w["PixelCount"], w["RGBW"], w["SingleColor"]) == ([[13, 28]], 4, True, False), w
    s = fppd.get("/models/S/channels")
    assert (s["Ranges"], s["PixelCount"], s["RGBW"], s["SingleColor"]) == ([[31, 34]], 4, False, True), s


def test_names_with_no_channels_to_give(fppd):
    """A framebuffer model and a submodel on a parent's grid are 400 (they
    have no channel list of their own to give), and a name that is neither a
    model nor a group 404.

    Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    fppd.write("config/xlights-submodels.json", {"source": "xlights", "version": 1, "submodels": [
        {"Name": "A_Left", "DisplayName": "A/Left", "Type": "Sub", "SubType": "grid",
         "Parent": "A", "ParentStartChannel": 1, "ChannelCountPerNode": 3,
         "Width": 2, "Height": 1, "Grid": "1,2"}]})
    groups_file(fppd, [PLAIN])
    fppd.start()
    code, body = get_error(fppd, "/models/D/channels")
    assert code == 400, (code, body)
    code, body = get_error(fppd, "/models/A_Left/channels")
    assert code == 400, (code, body)
    code, body = get_error(fppd, "/models/Nope/channels")
    assert (code, body) == (404, "Model not found: Nope")


def test_reading_a_groups_channels_does_not_build_it(fppd):
    """Listing the groups and reading a group's channels work from the index:
    the group is not built as a model (it would then be listed with the
    models and hold its pixel buffers), and HEAD answers as GET does.

    Feature: 4cf114eca (fpp, overlays)."""
    setup(fppd, MODELS)
    groups_file(fppd, [MIXED, PLAIN])
    fppd.start()
    fppd.get("/models?groups=true")
    fppd.get("/models/Mixed/channels")
    fppd.request("HEAD", "/models/Mixed/channels")
    assert "Mixed" not in fppd.get("/models?simple=true")
    # The control: the index has it.
    assert "Mixed" in fppd.get("/models?submodels=true&simple=true")

