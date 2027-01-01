"""Output processors set to work on an overlay model: where they work when the
model moves, is missing, has no channels of its own, or is shorter than their
count."""

import time

import pytest

from ddp import DdpReceiver
from show import CHANNELS
from test_output_processors import (MODEL_PIXELS, MODEL_START, latest, per_channel, proc, run, span_model,
                                    wait_processed, write_processors)
from test_overlay_geometry import grid_submodel
from test_overlay_model_groups_api import group, groups_file
from test_overlay_model_reload import post_models
from test_overlays import submodel

SPAN = MODEL_PIXELS * 3
MARKER = proc("Set Value", start=150, count=1, value=7)


def model(start=MODEL_START):
    return {"Name": "Span", "Type": "Channel", "StartChannel": start,
            "ChannelCount": SPAN, "ChannelCountPerNode": 3, "Orientation": "horizontal",
            "StartCorner": "TL", "StringCount": 1, "StrandsPerString": 1}


def warnings_with(fppd, text):
    return [w for w in fppd.get("/fppd/status").get("warnings", []) if text in w]


def wait_frame(fppd, rx, want, what):
    """Wait for exactly `want`, and say where a Set Value of 200 went if it
    doesn't come."""
    try:
        latest(fppd, rx, lambda f: f == want, what)
    except TimeoutError:
        got = rx.last()
        raise AssertionError(f"{what}: channels at 200 are {[i + 1 for i in range(CHANNELS) if got[i] == 200]}") from None


@pytest.mark.parametrize("save_again", [True, False],
                         ids=["and the processors saved again", "alone"])
def test_a_processor_moves_with_its_model(fppd, save_again):
    """Set Value on model Span (channels 31-54). The model is moved to
    channels 61-84 while the sequence plays: the processor sets 61-84 and
    lets 31-54 go, also when nothing but the model is saved.

    Regression: 4cdff5033e. The model's name was turned into channels only when
    outputprocessors.json was loaded, so the processor went on setting 31-54
    until that file was saved again or fppd restarted."""
    span_model(fppd)
    procs = [proc("Set Value", model="Span", start=1, count=SPAN, value=200)]
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, procs)
        wait_frame(fppd, rx, per_channel(MODEL_START, SPAN, lambda v: 200)(frames[0]), "the processor before the move")
        post_models(fppd, [model(start=61)])
        if save_again:
            time.sleep(1.1)  # the file's time has to change
            write_processors(fppd, procs)
        wait_frame(fppd, rx, per_channel(61, SPAN, lambda v: 200)(frames[0]), "the processor after the move")


def test_a_processor_works_once_its_model_is_added(fppd):
    """A processor whose model does not exist is left out, with a warning. The
    model is then added: the processor works on it and the warning goes. When
    the model is removed again, so is the processor's work.

    Regression: 4cdff5033e. Processors were not loaded again when the models
    changed."""
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": []})
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", model="Span", start=1, count=SPAN, value=200)])
        latest(fppd, rx, what="the sequence")
        fppd.wait_for(lambda: warnings_with(fppd, "'Span'"), what="the warning")
        post_models(fppd, [model()])
        wait_frame(fppd, rx, per_channel(MODEL_START, SPAN, lambda v: 200)(frames[0]), "the added model")
        fppd.wait_for(lambda: not warnings_with(fppd, "'Span'"), what="the warning to go")
        post_models(fppd, [])
        wait_frame(fppd, rx, frames[0], "the sequence, with the model gone")
        fppd.wait_for(lambda: warnings_with(fppd, "'Span'"), what="the warning to come back")


@pytest.mark.parametrize("name", ["Span", "Gone", "Corner"], ids=["model exists", "model missing", "submodel"])
def test_a_processor_without_a_usable_model_changes_nothing(fppd, name):
    """Set Value for a model sets that model's channels. With no such model,
    or with a submodel, which has no channels of its own, it does nothing,
    and a warning names the model.

    Regression: c32c4d2222. The start channel, which counts from the model's
    first channel, was used as a channel of the whole show: 24 channels of a
    missing model were channels 2-25, and there was no warning."""
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [
        model(), submodel("Corner", "Span", 0, 0, 2, 1)]})
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", model=name, start=1, count=SPAN, value=200), MARKER])
        want = per_channel(150, 1, lambda v: 7)(frames[0])
        if name == "Span":
            want = per_channel(MODEL_START, SPAN, lambda v: 200)(want)
        wait_processed(fppd, rx, frames, want, f"a processor for model {name!r}")
        assert len(warnings_with(fppd, f"'{name}'")) == (0 if name == "Span" else 1), \
            f"warnings: {warnings_with(fppd, '')}"


@pytest.mark.parametrize("type_, start, count", [
    ("Set Value", 1, 30),
    ("Reorder Colors", 1, 8),
    ("Reorder Colors", 4, 8),
    ("Reorder Colors", 1, 24),
    ("Three to Four", 1, 6),
    ("Three to Four", 1, 8),
], ids=["Set Value, 30 channels", "Reorder, 8 nodes", "Reorder, 8 nodes from pixel 2", "Reorder, 24 nodes",
        "Three to Four, 6 nodes", "Three to Four, 8 nodes"])
def test_a_processor_that_counts_nodes_stays_inside_its_model(fppd, type_, start, count):
    """A processor on model Span (channels 31-54, 8 RGB pixels) works on the
    model's last whole node and leaves the channels after the model as the
    sequence has them. Only a Three to Four that has to leave nodes out warns.

    Regression: 4ddbf84ee3. The clamp to the model's end compared the count with
    the model's channels. Reorder Colors and Three to Four count nodes, of 3
    and 4 channels, so they ran on into the next prop."""
    last = MODEL_START + SPAN - 1
    span_model(fppd)
    p = proc(type_, model="Span", start=start, count=count, value=200, algorithm=0,
             colorOrder=1234 if type_ == "Three to Four" else 321)
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [p, MARKER])
        latest(fppd, rx, lambda f: f[149] == 7 and f[:30] == frames[0][:30], "the sequence through the processors")
        time.sleep(0.3)
        got = rx.last()
    assert got[last - 3:last] != frames[0][last - 3:last], "the model's last node was not processed"
    changed = [i + 1 for i in range(last, 149) if got[i] != frames[0][i]]
    assert not changed, (f"channels after the model were changed: {len(changed)} of them, "
                         f"{changed[0]}-{changed[-1]}")
    assert bool(warnings_with(fppd, "has room for 6 of its 8 nodes")) == (type_ == "Three to Four" and count == 8)


@pytest.mark.parametrize("name, start, text", [("Span", 22, "has room for 0 of its 1 nodes"),
                                               ("Gone", 1, "'Gone', which does not exist")],
                         ids=["3 channels left", "model missing"])
def test_a_three_to_four_that_can_do_nothing_says_so(fppd, name, start, text):
    """A Three to Four of one node at the last 3 channels of model Span has
    no room for it: the sequence goes out as it is, and a warning says so. A
    missing model still gets one warning, not two.

    Regression: 37dbd57169. It warned only if at least one node did fit."""
    span_model(fppd)
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Three to Four", model=name, start=start, count=1, algorithm=0, colorOrder=1234),
                            MARKER])
        wait_processed(fppd, rx, frames, per_channel(150, 1, lambda v: 7)(frames[0]), "a Three to Four without room")
        got = warnings_with(fppd, f"'{name}'")
        assert len(got) == 1 and text in got[0], f"warnings: {warnings_with(fppd, '')}"


def test_the_warning_follows_a_missing_model_that_is_added_as_a_submodel(fppd):
    """A processor's model is missing, and is then added as a submodel, which
    has no channels of its own: the warning no longer says that the model
    does not exist.

    Regression: 7cd6c0aa7e. Both were remembered as "no channels", so the
    processors were not loaded again."""
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [model()]})
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [proc("Set Value", model="Corner", start=1, count=6, value=200)])
        latest(fppd, rx, what="the sequence")
        fppd.wait_for(lambda: warnings_with(fppd, "'Corner', which does not exist"), what="the first warning")
        post_models(fppd, [model(), submodel("Corner", "Span", 0, 0, 2, 1)])
        fppd.wait_for(lambda: warnings_with(fppd, "'Corner', which has no channels of its own"), what="the new warning")
        assert not warnings_with(fppd, "does not exist")


def test_a_three_to_four_past_the_last_channel_gets_one_warning(fppd):
    """A Three to Four with a start channel instead of a model, and far too
    many nodes: one warning, that its channels are out of range. None speaks
    of a model.

    Regression: c874e8c9db. The second one said that "on model ''" there is
    room for 8388609 of its nodes."""
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [proc("Three to Four", model="<Use Start Channel>", start=1, count=9999999, algorithm=0,
                        colorOrder=1234), MARKER])
        latest(fppd, rx, lambda f: f[149] == 7, "the sequence through the processor after it")
        assert len(warnings_with(fppd, "outside 1-8388608")) == 1, f"warnings: {warnings_with(fppd, '')}"
        assert not warnings_with(fppd, "Three to Four")


def add_submodels_file(fppd):
    fppd.write("config/xlights-submodels.json", {"source": "xlights", "version": 1, "submodels": [
        grid_submodel("Late", "1,4", 2, 1, parent="Span", parent_start=MODEL_START)]})


def add_groups_file(fppd):
    groups_file(fppd, [group("Late", "31&34", 1)])


@pytest.mark.parametrize("add, gone", [(add_submodels_file, "xlights-submodels.json"),
                                       (add_groups_file, "xlights-modelgroups.json")],
                         ids=["submodel", "group"])
def test_the_warning_follows_an_xlights_file(fppd, add, gone):
    """A processor's model is missing, and then comes as an xLights submodel or
    group, whose file is written while fppd runs: the warning no longer says
    that it does not exist, but that it has no channels of its own. With an
    empty file it is missing again. The sequence goes out as it is all along.

    Regression: c874e8c9db. Only a change to model-overlays.json made the
    processors look their models up again."""
    span_model(fppd)
    missing, no_channels = "'Late', which does not exist", "'Late', which has no channels of its own"
    with DdpReceiver(CHANNELS) as rx:
        frames = run(fppd, [proc("Set Value", model="Late", start=1, count=6, value=200)])
        latest(fppd, rx, what="the sequence")
        fppd.wait_for(lambda: warnings_with(fppd, missing), what="the first warning")
        time.sleep(1.1)
        add(fppd)
        fppd.wait_for(lambda: warnings_with(fppd, no_channels), what="the new warning")
        assert not warnings_with(fppd, missing)
        time.sleep(1.1)
        fppd.write(f"config/{gone}", {"submodels": [], "modelgroups": []})
        fppd.wait_for(lambda: warnings_with(fppd, missing), what="the first warning again")
        assert not warnings_with(fppd, no_channels)
        assert rx.last() == frames[0]


@pytest.mark.parametrize("subtype", ["VirtualDisplay", "VirtualMatrix"])
def test_the_warning_follows_a_framebuffer_that_an_output_adds(fppd, subtype):
    """A processor's model is missing, and an output that is saved then creates
    it, as a framebuffer: the warning now says that it has no channels of its
    own.

    Regression: c874e8c9db. These two outputs did not say that they added a
    model."""
    span_model(fppd)
    fppd.write("config/virtualdisplaymap", "20,10\n2,2,0,3,RGB\n")  # a Virtual Display needs one
    with DdpReceiver(CHANNELS) as rx:
        run(fppd, [proc("Set Value", model="FB - fb9", start=1, count=6, value=200)])
        latest(fppd, rx, what="the sequence")
        fppd.wait_for(lambda: warnings_with(fppd, "'FB - fb9', which does not exist"), what="the first warning")
        fppd.write("config/co-other.json", {"channelOutputs": [
            {"enabled": 1, "type": subtype, "startChannel": 1, "channelCount": 600, "device": "fb9",
             "width": 20, "height": 10}]})
        fppd.wait_for(lambda: warnings_with(fppd, "'FB - fb9', which has no channels of its own"),
                      what="the new warning")
        assert not warnings_with(fppd, "'FB - fb9', which does not exist")
