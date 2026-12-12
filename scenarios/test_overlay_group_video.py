"""A video played to an xLights model group that nothing has used yet.

A group is built from config/xlights-modelgroups.json the first time it is
looked up by name. A playlist's Video Out sends the video to a pixel overlay
model, and it registers its model listener before it looks the model up."""

import os

from show import playlist
from test_overlay_model_groups_api import MODELS, group, groups_file
from test_overlays import setup
from test_video import make_video

# A's four nodes, left to right: every column of the bars lands on one.
ROW = group("Row", "1,4,7,10", 1)


def test_a_video_to_a_group_not_built_yet_plays_on_it(fppd, audio):
    """A playlist video whose Video Out is a group: the group is built and
    shows the video while it plays.

    Regression: b914eb47a (fpp, overlays). getModelLocked() took the place-holder entry
    addModelListener() leaves for a name with no model yet as the model
    itself, and returned null without building the group: GStreamer logged
    "PixelOverlay model 'Row' not found, skipping video" and the lights
    stayed dark. A group (or xLights submodel) only worked as a Video Out
    if something else had used it since fppd started."""
    make_video(os.path.join(fppd.media, "videos", "Bars.mkv"), seconds=6)
    setup(fppd, MODELS)
    groups_file(fppd, [ROW])
    fppd.write("playlists/Bars.json", playlist("Bars", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Bars.mkv", "videoOut": "Row"}]))
    fppd.settings(LogLevel_MediaOut="debug")
    fppd.start()
    # The control: nothing has built the group yet.
    assert "Row" not in fppd.get("/models?simple=true")
    fppd.command("Start Playlist", "Bars", "false", "false")
    # Before the fix the group was never built: its data answered null.
    fppd.wait_for(lambda: any((fppd.get("/overlays/model/Row/data") or {}).get("data", [])),
                  timeout=20, interval=0.25, what="the group to show the video")
    assert "not found, skipping video" not in fppd.log()
