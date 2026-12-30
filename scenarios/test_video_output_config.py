"""The video outputs' configuration going wrong, and a display that isn't
there yet: the outputs that can work do, and the rest follow once they can."""

import os

import pytest

import fakedrm
from test_command_socket import send
from test_video import (MODEL, SOURCE, fake_kms_env, hdmi_consumer, kms_events, make_video, overlay_consumer, setup,
                        shows_bars, source, wait_for_bars)
from show import status


@pytest.mark.parametrize("config, said", [
    ('[{"id": 1, "type": "overl', "JSON parse error"),
    ('{"id": 1}', "Config is not an array"),
    ('[{"name": "Nothing else"}, 7]', "Skipping consumer with missing type or node name"),
], ids=["cut-short", "not-a-list", "incomplete"])
def test_outputs_reloaded_from_a_damaged_file_come_back_in_the_same_video(fppd, audio, config, said):
    """While a video plays to an overlay model, the video outputs are
    reloaded from a file that is cut short, isn't a list, or lacks what an
    output needs. fppd says what is wrong and the video plays on; with the
    file good again a reload brings the model's picture back, in the same
    video.

    Coverage, not a red check: no fix is behind it."""
    make_video(os.path.join(fppd.media, "videos", "Long.mkv"), seconds=40)
    good = [overlay_consumer()]
    setup(fppd, good)
    fppd.start()
    fppd.command("Play Media", "Long.mkv", "1", "0", "1", "HDMI-A-1")
    wait_for_bars(fppd)
    with open(os.path.join(fppd.media, "config", "pipewire-video-consumers.json"), "w") as f:
        f.write(config)
    send("reloadVideoOutputs")
    fppd.wait_for(lambda: said in fppd.log(), what=f"the log to say: {said}")
    fppd.command("Overlay Model Clear", MODEL)
    with pytest.raises(TimeoutError):  # the control: the output is gone
        fppd.wait_for(lambda: shows_bars(fppd), timeout=2, what="no picture")
    assert status(fppd).get("status_name") != "idle", "the video stopped with its output"
    fppd.write("config/pipewire-video-consumers.json", good)
    send("reloadVideoOutputs")
    wait_for_bars(fppd)
    assert status(fppd).get("status_name") != "idle", "the video had ended, so this proves nothing"


def test_members_that_cannot_work_do_not_take_the_others_with_them(fppd, audio):
    """A live source shown by a group with members of an unknown type, with
    no display chosen, on a display that isn't connected, with nothing but a
    name, and one whose scaling and crop make no sense: the overlay member
    beside them shows the picture, and so does the display with the bad
    scaling and crop, whole.

    Coverage, not a red check: no fix is behind it."""
    odd = hdmi_consumer(1, connector_id=77, card="/dev/dri/card9", group=3)
    odd.update(scaling="sideways", crop={"x": 0.5, "y": 0, "width": 2, "height": 1})
    unknown = dict(overlay_consumer(SOURCE), type="hologram", pipeWireNodeName="fpp_video_group_1_test_m2")
    unplaced = hdmi_consumer(2, connector_id=-1, card="", group=3)
    gone = dict(hdmi_consumer(3, connector_id=78, card="/dev/dri/card9", group=3), connector="HDMI-A-9")
    setup(fppd, [{"name": "Nameless"}, unknown, unplaced, gone, odd, overlay_consumer(SOURCE)],
          [source("videotestsrc", pattern="smpte")])
    fppd.start(extra_env=fake_kms_env(fppd))
    wait_for_bars(fppd)
    fppd.wait_for(lambda: any(e == "frame" and c == 77 for e, _, c, _ in kms_events(fppd)), timeout=15,
                  what="the display with the odd settings to show the source")
    assert not {c for _, _, c, _ in kms_events(fppd)} - {77}, "a display that isn't there was opened"
    out = fppd.log()
    for said in ("unknown scaling mode 'sideways'", "out-of-range crop region", "Unknown consumer type 'hologram'"):
        assert said in out, said


def test_a_live_source_shows_on_a_display_switched_on_later(fppd, audio):
    """A camera's group has a display that is off when the player starts and
    an overlay model: the model shows the camera at once, and the display
    shows it soon after it is switched on, with nothing applied again.

    Coverage, not a red check: no fix is behind it."""
    member = dict(hdmi_consumer(1, connector_id=35, card="/dev/dri/card0", group=3), connector=fakedrm.CONNECTOR)
    setup(fppd, [member, overlay_consumer(SOURCE)], [source("videotestsrc", pattern="smpte")])
    preload, env = fakedrm.start_env(fppd)
    env["FAKEDRM_LOAD_TRACKER"] = "0"
    fakedrm.plug(fppd, "disconnected")
    fppd.start(preload=preload, extra_env=env)
    wait_for_bars(fppd)
    fppd.wait_for(lambda: "is not connected" in fppd.log(), timeout=10, what="the display to be passed over")
    assert not kms_events(fppd), "a display that is off was opened"
    fakedrm.plug(fppd)
    fppd.wait_for(lambda: any(e == "frame" and c == 35 for e, _, c, _ in kms_events(fppd)), timeout=30,
                  what="the camera on the display once it is on")
