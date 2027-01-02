"""A display that is unplugged, swapped or switched on while the show runs,
and cards that refuse what fppd asks of them: what is on the display then.

Runs anywhere, Docker included: the display is the fake card of fakedrm.c,
whose framebuffers fakedrm.picture() reads back, and the hotplug events are
real uevents on the test's own network namespace. test_kms_hotplug.py does
the plain unplug and replug on a real Raspberry Pi.
"""

import os
import re
import struct

import pytest

import fakedrm
from test_fbdev import image, raw
from test_video import make_video

W, H = 64, 32
HDMI = fakedrm.CONNECTOR


def fb_model(name="Screen", device=HDMI, **extra):
    return dict({"Name": name, "Type": "FB", "Width": W, "Height": H, "Device": device}, **extra)


def start(fppd, models=None, env=None, **kw):
    """fppd with an FB model on the fake display, whose picture can be read."""
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": models or [fb_model()]})
    fppd.settings(DisableFakeNetworkBridges="1", LogLevel_ChannelOut="info")
    preload, card = env or fakedrm.start_env(fppd, **kw)
    fppd.start(preload=preload, extra_env=fakedrm.with_screen(card))


def send(fppd, img, model="Screen"):
    fppd.request("PUT", f"/overlays/model/{model}/data?autoEnable=true&stopEffect=false", raw(img))


def picture_of(seed):
    """A W x H image like no other seed's, every pixel lit."""
    return [[(r | 4, g | 2, (b + seed * 40) & 0xFF | 1) for r, g, b in row] for row in image(W, H)]


def shows(fppd, img, mode=None, connector=HDMI):
    """Whether `img` fills the display, running `mode` (w, h, Hz) if given."""
    p = fakedrm.picture(fppd, connector)
    return p is not None and (mode is None or p.mode == mode) and p.grid(W, H) == img


def wait_shows(fppd, img, what, mode=None, connector=HDMI, timeout=30):
    try:
        fppd.wait_for(lambda: shows(fppd, img, mode, connector), timeout=timeout, what=what)
    except TimeoutError as e:
        p = fakedrm.picture(fppd, connector)
        raise AssertionError(f"{e}\nmode {p and p.mode}, top row {p and p.grid(W, H)[0][:4]}, wanted {img[0][:4]}\n"
                             f"--- fake card:\n{fakedrm.log(fppd)[-2000:]}\n{fppd.tail()}") from None


def draw(fppd, seed, what, **kw):
    img = picture_of(seed)
    send(fppd, img, kw.pop("model", "Screen"))
    wait_shows(fppd, img, what, **kw)
    return img


def no_display_warnings(fppd):
    return [w["message"] for w in fppd.get("/fppd/status").get("warningInfo", []) if w.get("id") == 71]


def wait_warned(fppd, connector=HDMI, timeout=30):
    fppd.wait_for(lambda: any(connector in m and "no display detected" in m for m in no_display_warnings(fppd)),
                  timeout=timeout, what=f"the warning that nothing is on {connector}")


def wait_not_warned(fppd, timeout=30):
    fppd.wait_for(lambda: not no_display_warnings(fppd), timeout=timeout, what="the warning to come down")


def modesets(fppd):
    """The card's CRTC changes so far, in order ("off", or the mode)."""
    return [m.group(1) for m in re.finditer(r"^crtc (?:\d+ )?(off|\d+x\d+@\d+)", fakedrm.log(fppd), re.M)]


def test_a_display_unplugged_and_plugged_back_shows_the_same_picture(fppd):
    """The projector's cable is pulled in the middle of a show and put back:
    while it is out, fppd warns and goes on drawing; when it is back, the
    display is switched off and on again so that it locks on to the signal,
    has the picture drawn meanwhile, and the warning is gone."""
    start(fppd)
    draw(fppd, 1, "the first picture")
    fakedrm.plug(fppd, "disconnected")
    fakedrm.uevent(HDMI)
    wait_warned(fppd)
    img = draw(fppd, 2, "the picture sent with nothing plugged in")
    before = len(modesets(fppd))
    fakedrm.plug(fppd)
    fakedrm.uevent(HDMI)
    wait_not_warned(fppd)
    fppd.wait_for(lambda: len(modesets(fppd)) >= before + 2, timeout=30, what="the returning display's modeset")
    assert modesets(fppd)[before:] == ["off", "1920x1080@60"]
    wait_shows(fppd, img, "the picture on the returned display", mode=(1920, 1080, 60))
    draw(fppd, 3, "a new picture on the returned display")


@pytest.mark.parametrize("state, mode", [
    ("modes=1280x800,1280x720", (1280, 800, 60)),
    ("modes=1024x768 nopreferred", (1024, 768, 60)),
    ("modes=1920x1080,1280x720 forced=1280x720", (1280, 720, 60)),
], ids=["its-preferred-mode", "no-preferred-mode", "the-mode-forced-at-boot"])
def test_another_display_plugged_in_gets_the_picture_in_its_own_mode(fppd, state, mode):
    """The 1080p display is swapped for another one, seen as one event (the
    cable was out for less than the second fppd waits for things to settle):
    fppd changes to the mode the new one wants, which is the one forced with
    Force HDMI Resolution if there is one, and the picture fills it."""
    start(fppd)
    img = draw(fppd, 1, "the picture on the first display", mode=(1920, 1080, 60))
    fakedrm.plug(fppd, state)
    fakedrm.uevent(HDMI)
    wait_shows(fppd, img, "the picture on the second display", mode=mode)
    draw(fppd, 2, "a new picture on the second display", mode=mode)
    assert not no_display_warnings(fppd)


@pytest.mark.parametrize("state, stand_in", [
    ("disconnected", (1920, 1080, 60)),
    ("noedid modes=1024x768", (1920, 1080, 60)),
    ("noedid modes=1024x768,1280x720 forced=1280x720", (1280, 720, 60)),
], ids=["nothing-plugged-in", "forced-hotplug", "forced-hotplug-and-mode"])
def test_a_projector_switched_on_after_fppd_started_gets_the_picture(fppd, state, stand_in):
    """The show's player is up before its projector: fppd warns, runs 1080p
    (or the mode forced for the port) in the meantime, and the projector gets
    the picture in its own mode once it is on. With Force HDMI Hotplug the
    kernel sends no event for that, so fppd has to find it by looking."""
    preload, env = fakedrm.start_env(fppd, crtc_off=True)
    fakedrm.plug(fppd, state)
    start(fppd, env=(preload, env))
    wait_warned(fppd)
    img = draw(fppd, 1, "the picture with nothing on the port", mode=stand_in)
    fakedrm.plug(fppd, "modes=1280x800,1280x720")
    if state == "disconnected":
        fakedrm.uevent(HDMI)
    wait_shows(fppd, img, "the picture on the projector", mode=(1280, 800, 60), timeout=45)
    wait_not_warned(fppd)


def test_only_an_event_for_its_own_connector_restarts_a_display(fppd):
    """Two displays on one card. The first one is unplugged: the second is
    not touched, by that event or by one that names no connector, since a
    modeset blacks a display out for a moment. An event naming the second,
    which still looks connected, does restart it: it was away for less time
    than fppd waits."""
    models = [fb_model("One"), fb_model("Two", "HDMI-A-2")]
    start(fppd, models, env=fakedrm.two_display_env(fppd))
    draw(fppd, 1, "the first display's picture", model="One")
    img = draw(fppd, 2, "the second display's picture", model="Two", connector="HDMI-A-2")

    def second():
        return re.findall(r"^crtc 131 (.*?)(?: primary.*)?$", fakedrm.log(fppd), re.M)
    before = second()
    fakedrm.plug(fppd, "disconnected")
    fakedrm.uevent(HDMI)
    wait_warned(fppd)
    fakedrm.plug(fppd)
    fakedrm.uevent()  # names no connector
    wait_not_warned(fppd)
    fppd.wait_for(lambda: "off" in modesets(fppd), timeout=30, what="the first display's restart")
    assert second() == before, "the second display was restarted though nothing happened to it"
    fakedrm.uevent("HDMI-A-2", subsystem="usb")  # not a display's event at all
    fakedrm.uevent("HDMI-A-2")
    fppd.wait_for(lambda: len(second()) >= len(before) + 2, timeout=30, what="the second display's restart")
    assert second()[len(before):] == ["off", "1920x1080@60"]
    wait_shows(fppd, img, "the second display's picture after its restart", connector="HDMI-A-2")


def test_a_second_output_on_a_connector_leaves_the_first_ones_picture(fppd):
    """Two models on one HDMI port, a mistake in the setup: the first has
    the display and keeps it, whatever is drawn on the other."""
    start(fppd, [fb_model("One"), fb_model("Two")])
    img = draw(fppd, 1, "the first model's picture", model="One")
    send(fppd, picture_of(2), "Two")
    draw(fppd, 3, "the first model's next picture", model="One")
    send(fppd, picture_of(2), "Two")
    send(fppd, img, "One")
    wait_shows(fppd, img, "the first model's picture again")


def test_a_card_without_24_bit_framebuffers_shows_the_picture_in_32(fppd):
    """A display driver that takes no 24-bit framebuffers: the output uses
    32-bit ones, with every colour in its place."""
    preload, env = fakedrm.start_env(fppd)
    fakedrm.fault(fppd, "no-rgb888")
    start(fppd, env=(preload, env))
    draw(fppd, 1, "the picture")
    draw(fppd, 2, "the next picture")
    assert [p["format"] for p, _ in fakedrm.picture(fppd).layers] == ["XR24"]


@pytest.mark.parametrize("buffers", [0, 1])
def test_a_display_with_no_memory_left_does_not_take_the_next_one_with_it(fppd, buffers):
    """A second display is added while the card has no memory left for its
    pages (none, or only for one of the two): that output fails and gives
    back what it took, and the first display goes on. With memory again,
    saving the models brings the second one up."""
    first = fb_model("Two", "HDMI-A-2")
    start(fppd, [first], env=fakedrm.two_display_env(fppd))
    draw(fppd, 1, "the first display's picture", model="Two", connector="HDMI-A-2")
    fakedrm.fault(fppd, "dumb-limit", 2 + buffers)
    fppd.post("/models", {"autoCreate": False, "models": [first, fb_model()]})
    assert f"ENOMEM, {2 + buffers} exist" in fakedrm.log(fppd), fakedrm.log(fppd)
    assert "Failed to create dumb buffer" in fppd.log()
    send(fppd, picture_of(2))  # to a model with no display: harmless
    draw(fppd, 3, "the first display's next picture", model="Two", connector="HDMI-A-2")
    fakedrm.mend(fppd, "dumb-limit")
    fppd.post("/models", {"autoCreate": False, "models": [first, fb_model("Again")]})
    draw(fppd, 4, "the second display's picture once there is memory", model="Again")
    draw(fppd, 5, "the first display's last picture", model="Two", connector="HDMI-A-2")


def test_a_display_whose_flips_are_refused_still_gets_each_picture(fppd):
    """The driver refuses every page flip for a while: each picture is put
    on the display with a plane commit instead, and flips are used again
    when they work."""
    start(fppd)
    draw(fppd, 1, "the first picture")
    fakedrm.fault(fppd, "refuse-flips")
    for seed in (2, 3, 4):
        draw(fppd, seed, f"picture {seed} with flips refused")
    assert fakedrm.flip_refusals(fppd), "no flip was refused, so this tested nothing"
    fakedrm.mend(fppd, "refuse-flips")
    draw(fppd, 5, "a picture with flips working again")


def test_a_display_whose_flip_events_stop_coming_still_gets_each_picture(fppd):
    """The driver's flip events stop coming (a display that lost its
    signal): fppd gives up waiting for each and draws on, and stops when
    asked to."""
    start(fppd)
    draw(fppd, 1, "the first picture")
    fakedrm.fault(fppd, "lose-events")
    for seed in (2, 3, 4):
        draw(fppd, seed, f"picture {seed} with no flip events")
    fakedrm.mend(fppd, "lose-events")
    draw(fppd, 5, "a picture with the events back")


def play_video(fppd):
    """A video over the model on the HDMI port, until stopped."""
    fppd.command("Play Media", "Clip.mkv", "1", "0", "1", HDMI)
    fppd.wait_for(lambda: (p := fakedrm.picture(fppd)) and p.at(p.mode[0] // 2, p.mode[1] // 2) == "video",
                  timeout=30, what="the video on the display")


def video_setup(fppd, **env_more):
    make_video(os.path.join(fppd.media, "videos", "Clip.mkv"), seconds=60, audio=False)
    preload, env = fakedrm.start_env(fppd)
    env.update(FAKEDRM_LOAD_TRACKER="0", **env_more)
    return preload, env


def test_a_card_that_keeps_its_plane_goes_black_under_a_video(fppd, audio):
    """A driver that won't take the plane off a lit display: the model's
    picture is blacked out under a video instead, so it is not seen round
    the video's edges, and is back when the video ends. Twice, since the
    black page is made once and kept."""
    start(fppd, env=video_setup(fppd))
    fakedrm.fault(fppd, "keep-planes")
    for run in (1, 2):
        img = draw(fppd, run, f"run {run}: the model's picture")
        play_video(fppd)
        plane, page = fakedrm.picture(fppd).layers[0]
        assert plane["crtc"] == [0, 0, 1920, 1080] and page is not None, plane
        assert not any(page), f"run {run}: the model's picture is still up under the video"
        fppd.command("Stop All Media")
        wait_shows(fppd, img, f"run {run}: the model's picture after the video")


def test_a_display_plugged_back_during_a_video_is_left_to_the_video(fppd, audio):
    """The display goes and comes back while a video plays on it: fppd takes
    its warning down and leaves the display to the video, with no modeset
    under it, and the model's picture is back after it."""
    start(fppd, env=video_setup(fppd))
    img = draw(fppd, 1, "the model's picture")
    play_video(fppd)
    before = modesets(fppd)
    fakedrm.plug(fppd, "disconnected")
    fakedrm.uevent(HDMI)
    wait_warned(fppd)
    fakedrm.plug(fppd)
    fakedrm.uevent(HDMI)
    wait_not_warned(fppd)
    fppd.wait_for(lambda: "media owns the connector" in fppd.log(), timeout=30, what="fppd to stand aside")
    assert modesets(fppd) == before, "the display was restarted under the video"
    assert fakedrm.picture(fppd).at(960, 540) == "video"
    fppd.command("Stop All Media")
    wait_shows(fppd, img, "the model's picture after the video")


def test_the_fake_display_reads_a_16_bit_page(tmp_path):
    """The harness itself: fppd lights a display with a blank RGB565 page
    during a modeset, too briefly for a scenario to be sure of reading it."""
    (tmp_path / "dumb-1").write_bytes(struct.pack("<4H", 0, 0xF800, 0x07E0, 0x001F))
    plane = {"handle": 1, "format": "RG16", "pitch": 8, "crtc": [0, 0, 4, 1], "src": [0, 0, 4, 1]}
    assert fakedrm.Picture(tmp_path, (4, 1, 60), [plane]).grid(4, 1) == [
        [(0, 0, 0), (255, 0, 0), (0, 255, 0), (0, 0, 255)]]
