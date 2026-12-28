"""What fppd does with an upload from xLights while it runs: the submodels and
groups it lists, and the layout (config/virtualdisplaymap) that the Radial and
Angular buffer mappings are made from."""

import threading
import time

import pytest

from test_api_etags import get
from test_overlay_geometry import grid_submodel
from test_overlay_model_groups_api import group, groups_file
from test_overlays import fill, matrix, raw_data, setup


def picker(fppd):
    """What the model picker of a command or playlist entry offers."""
    return fppd.get("/models?simple=true&submodels=true")


@pytest.mark.parametrize("used", [False, True], ids=["unused", "used-before"])
@pytest.mark.parametrize("kind", ["group", "submodel"])
def test_the_picker_lists_everything_after_an_upload(fppd, kind, used):
    """First and Second are in the picker before and after an upload that adds
    Third, whether or not First had been used.

    Regression: 4bb03dbb76. The model a reload drops leaves an empty entry
    behind, and that hid the name: First was gone from the list until
    something used it by name."""
    def upload(*names):
        if kind == "group":
            groups_file(fppd, [group(n, "1", 1) for n in names])
        else:
            fppd.write("config/xlights-submodels.json", {"source": "xlights", "version": 1, "submodels": [
                grid_submodel(n, "1,4", 2, 1, parent="A", parent_start=1) for n in names]})
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    upload("First", "Second")
    fppd.start()
    assert sorted(picker(fppd)) == ["A", "First", "Second"]
    if used:
        fill(fppd, "First", [1, 2, 3])
        assert sorted(picker(fppd)) == ["A", "First", "Second"]
    upload("First", "Second", "Third")
    fppd.wait_for(lambda: "Third" in picker(fppd), what="the new file to be loaded")
    assert sorted(picker(fppd)) == ["A", "First", "Second", "Third"]


@pytest.mark.parametrize("used", [True, False], ids=["used-before", "unused"])
@pytest.mark.parametrize("path", ["/models?groups=true", "/models?simple=true&submodels=true"],
                         ids=["groups", "picker"])
def test_a_new_upload_ends_the_old_lists_etag(fppd, path, used):
    """A browser holding the list from before an upload asks with its ETag,
    and gets the new list, whether or not a group had been used.

    Regression: 157f691c55. Only a model added or dropped changed the tag,
    and a group nobody has used is neither: the answer was 304."""
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    groups_file(fppd, [group("First", "1", 1)])
    fppd.start()
    if used:
        fppd.get("/models/First")
    code, tag, body = get(path)
    assert code == 200 and tag and b'"First"' in body
    groups_file(fppd, [group("Second", "4&7", 1)])
    fppd.wait_for(lambda: b'"Second"' in get(path)[2], what="the new file to be loaded")
    code, _, body = get(path, tag)
    assert code == 200, f"{code} to the tag of a list that held First, not Second"
    assert b'"Second"' in body
    code, tag, _ = get(path)
    assert get(path, tag)[0] == 304, "nothing changed since, and the whole list is sent again"


def test_a_group_with_another_member_count_ends_the_old_lists_etag(fppd):
    """An upload that changes only the number of members a group says it has
    is a new list too.

    Regression: 157f691c55, as above."""
    path = "/models?groups=true"
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    groups_file(fppd, [group("First", "1", 1)])
    fppd.start()
    _, tag, _ = get(path)
    groups_file(fppd, [group("First", "1", 2)])
    fppd.wait_for(lambda: fppd.get(path)[0]["MemberCount"] == 2, what="the new file to be loaded")
    assert get(path, tag)[0] == 200


MODELS, NODES = 100, 1000  # 100,000 pixels, each once in the layout


def start_effect(fppd, model, mapping, **given):
    """WLED - Percent on `model`; how long the command took."""
    desc = fppd.get("/overlays/effects/WLED%20-%20Percent")
    given["BufferMapping"] = mapping
    args = [given.get(a["name"], a.get("default", "")) for a in desc["args"]]
    t = time.monotonic()
    fppd.command("Overlay Model Effect", model, "Enabled", "WLED - Percent", *args, timeout=300)
    return time.monotonic() - t


@pytest.mark.parametrize("mapping", ["Horizontal", "Radial Out"])
def test_an_effect_on_all_models_reads_the_layout_once(fppd, mapping):
    """An effect started on 100 models doesn't take much longer than on one,
    in a mapping made from the layout as in one that isn't, and the model list
    is answered meanwhile.

    Regression: 4460c5079d. The whole layout file was read and parsed for each
    model: about 5 s here against 0.05 s, with the list waiting as long."""
    setup(fppd, [matrix(f"M{i}", start=1 + 3 * NODES * i, width=50, height=20) for i in range(MODELS)]
          + [matrix("One", start=1 + 3 * NODES * MODELS, width=50, height=20)], channels=150)
    lines = ["400,400"] + [f"{(i % NODES) % 50},{(i % NODES) // 50},0,{3 * i},3,RGB"
                           for i in range((MODELS + 1) * NODES)]
    fppd.write("config/virtualdisplaymap", "\n".join(lines) + "\n")
    fppd.start()
    one = start_effect(fppd, "One", mapping)
    waits, stop = [0.0], threading.Event()

    def poll():
        while not stop.is_set():
            t = time.monotonic()
            fppd.get("/models?simple=true", timeout=300)
            waits.append(time.monotonic() - t)
            time.sleep(0.02)
    poller = threading.Thread(target=poll)
    poller.start()
    try:
        time.sleep(0.2)
        every = start_effect(fppd, "--All Models--", mapping)
    finally:
        stop.set()
        poller.join()
    # Ten times one model's start is room for the models' own work.
    assert every < 10 * one + 1, \
        (f"{mapping}: {one:.2f} s on one model, {every:.2f} s on {MODELS + 1}; "
         f"the model list waited up to {max(waits):.2f} s")


def test_a_new_layout_is_used_by_the_next_effect(fppd):
    """Two models of 20 pixels in a row. The first half of a Radial Out effect
    is the 10 pixels nearest the middle: 5 to 14. The next upload has the even
    pixels in the middle and the odd ones outside, and an effect started after
    it lights the even ones, on a model that ran one before and on one that
    didn't.

    A control for 4460c5079d, which keeps the positions it read: it passes
    before that too."""
    def upload(places):
        fppd.write("config/virtualdisplaymap", "\n".join(
            ["100,100"] + [f"{x},5,0,{3 * (20 * m + i)},3,RGB" for m in range(2) for i, x in enumerate(places)]) + "\n")

    def lights(model):
        start_effect(fppd, model, "Radial Out", **{"% of fill": "50", "color2": "#000000"})

        def lit():
            data = raw_data(model)
            return {i for i in range(20) if any(data[3 * i:3 * i + 3])}
        fppd.wait_for(lambda: len(lit()) == 10, what=f"half of {model} lit")
        return lit()

    setup(fppd, [matrix("A", start=1, width=20, height=1), matrix("B", start=61, width=20, height=1)])
    upload(range(20))
    fppd.start()
    assert lights("A") == set(range(5, 15))
    time.sleep(1.1)  # a model's own map goes by the second the layout was written in
    upload([5 + i // 2 if i % 2 == 0 else (i // 2 if i < 10 else 10 + i // 2) for i in range(20)])
    fppd.command("Overlay Model Effect", "A", "Enabled", "Stop Effects")
    assert lights("B") == set(range(0, 20, 2))
    assert lights("A") == set(range(0, 20, 2))


def test_a_plugin_reads_the_layout_the_way_it_could_before(fppd):
    """LoadVirtualDisplayPositions(), called with a vector to fill as plugins
    could since FPP 10.2, still gives the layout's positions, and false when
    there is none.

    Regression: 2015dbf8f5. 4460c5079d replaced it with one that returns shared
    positions: a plugin built against the old one didn't load any more."""
    from native_plugin import install
    install(fppd, features=["NATIVE_LAYOUT"])
    fppd.start()
    assert fppd.command("Native Test Layout") == "none"
    fppd.write("config/virtualdisplaymap", "100,100\n1,5,0,0,3,RGB\n2,6,0,3,3,RGB\n")
    assert fppd.command("Native Test Layout") == "0 1 5, 3 2 6"
