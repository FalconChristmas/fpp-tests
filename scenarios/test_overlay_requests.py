"""Pixel overlay requests over HTTP have to do what they are asked, or say that
they didn't: raw pixels of any value, a save to a full disk, a text that can't
be drawn, and models with a comma in their name."""

import base64
import json
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request

import pytest

from fppd import API
from test_overlays import CHANNELS, matrix, raw_data, setup
from test_text_effect import start


def request(method, path, body, ctype):
    """(status, answer)"""
    req = urllib.request.Request(API + path, data=body, method=method, headers={"Content-Type": ctype})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


@pytest.mark.parametrize("ctype", ["application/octet-stream", "application/x-www-form-urlencoded"],
                         ids=["octet-stream", "curl's default"])
@pytest.mark.parametrize("first", [(122, 122, 122), (32, 122, 9), (123, 123, 123), (32, 123, 9)],
                         ids=lambda c: "-".join(map(str, c)))
def test_raw_pixels_of_any_value_are_drawn(fppd, first, ctype):
    """A picture of the model's size sent as raw bytes is drawn, whatever
    colour its first pixel is (docs/PixelOverlayBulkData.md: "length first").

    Regression: d7ea83350b. A pixel value of 123 is '{', so the picture was
    taken for JSON and refused."""
    setup(fppd, [matrix()])
    fppd.start()
    picture = bytes(first) + bytes(range(1, CHANNELS - 2))
    assert len(picture) == CHANNELS
    code, answer = request("PUT", "/overlays/model/M/data", picture, ctype)
    assert code == 200, f"{code}: {answer}"
    assert raw_data()[:CHANNELS] == picture


@pytest.mark.parametrize("ctype", ["application/octet-stream", "application/x-www-form-urlencoded", "application/json"])
def test_pixels_in_json_are_drawn_without_a_json_content_type(fppd, ctype):
    """Pixels as base64 in JSON are read as JSON under any content type, and
    also when the JSON is as long as the raw pixels would be.

    A control for d7ea83350b, and a regression check of 4b298a934e: the JSON sent
    as application/octet-stream and as long as the pixels was drawn as pixels."""
    setup(fppd, [matrix()])
    fppd.start()
    pixel = bytes([7, 8, 9])
    body = json.dumps({"X": 0, "Y": 0, "W": 1, "H": 1, "Data": base64.b64encode(pixel).decode()}).encode()
    code, answer = request("PUT", "/overlays/model/M/data", body, ctype)
    assert code == 200, f"{code}: {answer}"
    assert raw_data()[:3] == pixel
    body = body.ljust(CHANNELS)
    assert len(body) == CHANNELS
    request("PUT", "/overlays/model/M/data", bytes(CHANNELS), "application/octet-stream")
    code, answer = request("PUT", "/overlays/model/M/data", body, ctype)
    assert code == 200, f"{code}: {answer}"
    assert raw_data()[:3] == pixel


@pytest.mark.parametrize("first", [122, 123])
def test_a_picture_of_the_wrong_size_is_told_the_right_one(fppd, first):
    """Raw pixels, sent as such, that are too short for the model are refused
    with the number of bytes it needs, whatever the first one is.

    Regression: 4b298a934e. With a first pixel value of 123 the answer was "Could
    not parse the JSON body"."""
    setup(fppd, [matrix()])
    fppd.start()
    code, answer = request("PUT", "/overlays/model/M/data", bytes([first] * (CHANNELS - 1)), "application/octet-stream")
    assert code == 400
    assert f"needs {CHANNELS} " in json.loads(answer)["Message"], answer


@pytest.mark.parametrize("full", [False, True], ids=["room", "full"])
def test_a_save_with_no_room_keeps_the_saved_models(fppd, full):
    """POST /api/models with the disk full answers an error and leaves the
    saved models as they were, on the disk and in use; with room it saves.
    Either way no other file is left behind.

    Regression: 38b1a99e97. The file was emptied first and the result of the
    write not looked at: the answer was OK, the file cut off, and every model
    gone after the next start."""
    config = os.path.join(fppd.media, "config")
    r = subprocess.run(["mount", "-t", "tmpfs", "-o", "size=128k", "tmpfs", config], capture_output=True, text=True)
    if r.returncode:
        pytest.skip(f"can't mount a small disk here: {r.stderr}")

    def loaded():
        return [m["Name"] for m in fppd.get("/overlays/models")]
    try:
        setup(fppd, [matrix("Old", width=4, height=1)])
        fppd.start()
        if full:
            with open(os.path.join(config, "filler"), "wb", buffering=0) as f:
                with pytest.raises(OSError):
                    while True:
                        f.write(bytes(4096))
        new = [matrix(f"New {i}", start=1 + 3 * i, width=1, height=1) for i in range(60)]
        body = json.dumps({"autoCreate": False, "models": new}).encode()
        assert len(body) > 8192
        code, answer = request("POST", "/models", body, "application/json")
        live = loaded()
        with open(os.path.join(config, "model-overlays.json")) as f:
            saved = f.read()
        try:
            names = [m["Name"] for m in json.loads(saved)["models"]]
        except ValueError:
            names = f"not JSON, {len(saved)} of {len(body)} bytes"
        left = [f for f in os.listdir(config) if ".tmp." in f]
        assert fppd.stop() == 0
        fppd.start()
        again = loaded()
        assert fppd.stop() == 0
    finally:
        fppd.exit_expected = True  # stopped above, while its config was there
        fppd.kill()
        subprocess.run(["umount", "-l", config], check=False)
    want = ["Old"] if full else [m["Name"] for m in new]
    assert (code == 500) == full and names == live == again == want and not left, \
        f"answered {code} {answer}; the file is now {names}; models now {live}, after a restart {again}; left: {left}"


def put_text(name, font, **other):
    body = {"Message": "HH", "Color": "#FF0000", "Font": font, "FontSize": 12, "AntiAlias": False,
            "Position": "Right to Left", "PixelsPerSecond": 5, "AutoEnable": True, **other}
    return request("PUT", f"/overlays/model/{urllib.parse.quote(name)}/text", json.dumps(body).encode(),
                   "application/json")


def on(fppd, name):
    m = next(m for m in fppd.get("/overlays/models") if m["Name"] == name)
    return bool(m["isActive"]) and bool(m.get("effectRunning"))


@pytest.mark.parametrize("bad", [False, True], ids=["installed", "no-such-font"])
def test_a_text_that_cannot_be_drawn_is_not_answered_ok(fppd, bad):
    """PUT .../text answers OK when the text is up, and an error that says why
    when its font isn't there.

    Regression: 049360c446. The result of the command behind it was dropped:
    the answer was always OK."""
    font = start(fppd)
    fppd.command("Overlay Model State", "M", "Disabled")
    code, answer = put_text("M", "No-Such-Font" if bad else font)
    if bad:
        assert not on(fppd, "M")
        assert code == 400, f"no text is shown, and the answer is {code} {answer}"
        assert json.loads(answer) == {"Status": "Error", "Message": "Could not find font 'No-Such-Font'"}
    else:
        assert code == 200 and on(fppd, "M"), f"{code} {answer}"


@pytest.fixture
def broken_font():
    """A font that is listed, but whose file is no font."""
    path = "/usr/local/share/fonts/fpp-tests-broken.ttf"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(b"no font" * 100)
    except OSError as e:
        pytest.skip(f"can't install a font here: {e}")
    yield "fpp-tests-broken"
    os.unlink(path)


@pytest.mark.parametrize("position", ["Center", "Right to Left"])
@pytest.mark.parametrize("why", ["installed", "unreadable font", "too long"])
def test_a_text_that_fails_while_it_is_drawn_is_not_answered_ok(fppd, broken_font, why, position):
    """PUT .../text answers an error, too, when the text fails only after its
    font was found: a font file that can't be read, or a scrolling text of
    tens of millions of pixels. Centred, that one is cut off at the model's
    edges and is drawn. The command answers the same, and a model that was
    enabled for the text is disabled again.

    Regression: 6100e3150d, too long. The effect logged that and reported that
    it had started. And 9925e03569, unreadable font: fppd crashed."""
    font = start(fppd)
    assert broken_font in fppd.get("/overlays/fonts")
    fppd.command("Overlay Model State", "M", "Disabled")
    text = {"unreadable font": {"font": broken_font},
            "too long": {"font": font, "Message": "W" * 3000, "FontSize": 100}}.get(why, {"font": font})
    code, answer = put_text("M", Position=position, **text)
    if why == "installed" or (why, position) == ("too long", "Center"):
        assert code == 200, answer
        return
    assert not on(fppd, "M")
    assert code == 400, f"no text is shown, and the answer is {code} {answer}"
    assert json.loads(answer) == {"Status": "Error", "Message": "Could not start effect: Text"}
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command("Overlay Model Text", "M", "#FF0000", text["font"], str(text.get("FontSize", 12)), "false",
                     position, "5", "true", text.get("Message", "HH"))
    assert "Could not start effect" in e.value.body


@pytest.mark.parametrize("name", ["Tree left", "Tree, left"])
def test_a_model_with_a_comma_in_its_name_takes_overlay_requests(fppd, name):
    """PUT .../text and the overlay commands reach the model they name, a comma
    in its name or not; a list of models still reaches each of them.

    Regression: 049360c446. The name was always split at its commas."""
    font = start(fppd)
    fppd.post("/models", {"autoCreate": False, "models": [
        matrix(name, width=64, height=24), matrix("Other", start=1 + 64 * 24 * 3, width=2, height=1)]})
    code, answer = put_text(name, font)
    assert on(fppd, name), f"no text is on {name!r}, and the answer is {code} {answer}"

    def state(model):
        return next(m["isActive"] for m in fppd.get("/overlays/models") if m["Name"] == model)
    fppd.command("Overlay Model Effect", name, "Enabled", "Stop Effects")
    quoted = urllib.parse.quote(name)
    fppd.command("Overlay Model State", name, "Transparent")
    assert state(name) == 2
    fppd.command("Overlay Model Fill", name, "Enabled", "#0A141E")
    assert raw_data(quoted)[:3] == bytes([10, 20, 30])
    fppd.command("Overlay Model Clear", name)
    assert not any(raw_data(quoted))
    fppd.command("Overlay Model State", "Tree left,Other" if "," not in name else "Other", "TransparentRGB")
    assert state("Other") == 3


def test_a_list_of_models_stays_a_list(fppd):
    """A command for the list "A,B" reaches the models A and B, also when
    there is a third one named "A,B", and doesn't read the xLights submodels,
    which can be a large file, to find that out. That one is read when a name
    in the list is no loaded model.

    Regression: 5b1050f83d. The whole of the list was looked up as one name
    first."""
    setup(fppd, [matrix(n, start=1 + 3 * i, width=1, height=1) for i, n in enumerate(["A", "B", "A,B"])])
    # an entry with no name: reading the file raises a warning
    fppd.write("config/xlights-submodels.json", {"source": "xlights", "version": 1, "submodels": [{}]})
    fppd.start()

    def states():
        return {m["Name"]: m["isActive"] for m in fppd.get("/overlays/models")}

    def read():
        return any("xlights-submodels.json" in w for w in fppd.get("/fppd/warnings"))
    fppd.command("Overlay Model State", "A,B", "Transparent")
    assert states() == {"A": 2, "B": 2, "A,B": 0}
    assert not read(), "the submodels were read for a list of ordinary models"
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.command("Overlay Model State", "A,C", "Transparent")
    assert "No model found: C" in e.value.body
    assert read()
