"""Overlay models reload without a restart: POST /api/models and a write of
model-overlays.json, xlights-submodels.json or xlights-modelgroups.json
bring the running fppd's models in line with the files. A model whose
definition is unchanged keeps running; a changed one is rebuilt, a removed
one goes, and a file fppd can't read leaves the models as they were.

Feature: 94bf94c61 (fpp, overlays)."""

import urllib.error

import pytest

from ddp import DdpReceiver
from test_overlay_geometry import grid_submodel
from test_overlay_model_groups_api import group, groups_file
from test_overlays import CHANNELS, effect, fill, matrix, setup, wait_output


def names(fppd):
    return sorted(m["Name"] for m in fppd.get("/overlays/models"))


def post_models(fppd, models, auto_create=False):
    return fppd.post("/models", {"autoCreate": auto_create, "models": list(models)})


def model_status(fppd, name):
    m = [x for x in fppd.get("/overlays/models") if x.get("Name") == name]
    return m[0] if m else None


def test_posted_models_are_live_when_the_post_answers(fppd):
    """A model added by POST /api/models can be filled as soon as the POST
    has answered, a model left as it was keeps its state and its data, and
    one moved to other channels lights the new ones."""
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        assert names(fppd) == ["A"]
        fill(fppd, "A", [10, 20, 30])
        wait_output(fppd, rx, lambda f: f[:12] == bytes([10, 20, 30]) * 4, "A's fill")

        post_models(fppd, [matrix("A", start=1, width=4, height=1),
                           matrix("B", start=31, width=2, height=1)])
        assert names(fppd) == ["A", "B"]
        assert fppd.get("/models/B")["StartChannel"] == 31
        fill(fppd, "B", [1, 2, 3])
        wait_output(fppd, rx, lambda f: f[30:36] == bytes([1, 2, 3]) * 2, "B's fill")
        # A was not rebuilt: still enabled, still holding its fill
        assert model_status(fppd, "A")["isActive"] == 1
        assert rx.last()[:12] == bytes([10, 20, 30]) * 4, rx.last()[:12].hex(" ")

        # B moves. The new definition is what lights.
        post_models(fppd, [matrix("A", start=1, width=4, height=1),
                           matrix("B", start=61, width=2, height=1)])
        assert fppd.get("/models/B")["StartChannel"] == 61
        fill(fppd, "B", [4, 5, 6])
        wait_output(fppd, rx, lambda f: f[60:66] == bytes([4, 5, 6]) * 2, "the moved B's fill")
        wait_output(fppd, rx, lambda f: not any(f[30:36]), "the old B's channels released")


def test_a_removed_model_goes_even_with_an_effect_running(fppd):
    """A model taken out of the file is gone when the POST answers, even
    while an effect is running on it; its channels are released."""
    setup(fppd, [matrix("A", start=1, width=4, height=1),
                 matrix("B", start=31, width=4, height=1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        # Long fades: with none, Color Fade ends a frame or two after it
        # starts, and a slow (TSan) build is not polled before then.
        effect(fppd, "B", "Color Fade", fadeIn="10000", fadeOut="10000")
        fppd.wait_for(lambda: (model_status(fppd, "B") or {}).get("effectRunning"),
                      what="B's effect to start")
        post_models(fppd, [matrix("A", start=1, width=4, height=1)])
        assert names(fppd) == ["A"]
        with pytest.raises(urllib.error.HTTPError):
            fppd.get("/models/B")
        wait_output(fppd, rx, lambda f: not any(f[30:42]), "B's channels released")
        fill(fppd, "A", [7, 7, 7])
        wait_output(fppd, rx, lambda f: f[:12] == bytes([7]) * 12, "A's fill")


def test_an_unreadable_file_keeps_the_models(fppd):
    """model-overlays.json written with something fppd can't use leaves the
    loaded models alone; a good file written after it is loaded."""
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    fppd.start()
    fppd.write("config/model-overlays.json",
               {"autoCreate": False, "models": [matrix("A", start=1, width=4, height=1),
                                                matrix("C", start=91, width=1, height=1)]})
    fppd.wait_for(lambda: names(fppd) == ["A", "C"], what="C to be loaded from the file")
    for bad in ("{ not json", '{"models": 5}'):
        seen = fppd.log().count("keeping the models already loaded")
        fppd.write("config/model-overlays.json", bad)
        fppd.wait_for(lambda: fppd.log().count("keeping the models already loaded") > seen,
                      what=f"fppd to turn away {bad!r}")
        assert names(fppd) == ["A", "C"]


def test_written_group_and_submodel_files_are_loaded(fppd):
    """xlights-modelgroups.json and xlights-submodels.json written while
    fppd runs (as xLights uploads them) are picked up: a new group is listed
    and lights its channels, a group that went is gone."""
    setup(fppd, [matrix("A", start=1, width=4, height=1)])
    groups_file(fppd, [group("First", "1", 1)])
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        assert [g["Name"] for g in fppd.get("/models?groups=true")] == ["First"]
        fppd.get("/models/First")  # built on first use, from the old file

        groups_file(fppd, [group("Second", "4&7", 1)])
        fppd.wait_for(lambda: [g["Name"] for g in fppd.get("/models?groups=true")] == ["Second"],
                      what="the new groups file to be loaded")
        with pytest.raises(urllib.error.HTTPError):
            fppd.get("/models/First")
        fill(fppd, "Second", [9, 8, 7])
        wait_output(fppd, rx, lambda f: f[3:9] == bytes([9, 8, 7]) * 2, "the new group's fill")

        assert not _exists(fppd, "A_Ends")
        fppd.write("config/xlights-submodels.json",
                   {"source": "xlights", "version": 1, "submodels": [
                       grid_submodel("A_Ends", "1,4", 2, 1, parent="A", parent_start=1)]})
        fppd.wait_for(lambda: _exists(fppd, "A_Ends"), what="the new submodel to be loaded")
        fill(fppd, "A_Ends", [5, 6, 7])
        wait_output(fppd, rx, lambda f: f[0:3] == bytes([5, 6, 7]) and f[9:12] == bytes([5, 6, 7]),
                    "the new submodel's fill")


def _exists(fppd, name):
    try:
        fppd.get("/models/" + name)
        return True
    except urllib.error.HTTPError:
        return False
