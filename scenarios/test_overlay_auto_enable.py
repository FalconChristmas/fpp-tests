"""Auto Enable of the Text and Image overlay effects when one message follows
another: which of them turns the model off again, and that the show is seen
again after the last."""

import time

import pytest

from ddp import DdpReceiver
from fseq import solid_frames
from show import install
from test_overlay_image_effect import distinct, image_effect, model, wait_frame, write_png
from test_overlays import CHANNELS, effect, matrix, running_effect, setup, stop_effects
from test_text_effect import start, text

SCROLL = "Right to Left"
# Effects that end by themselves, given 3 seconds.
LONGER = {"Bars": {"time": "3000"}, "Color Fade": {"fadeIn": "1500", "fadeOut": "1500"}}


def message_sender(fppd, kind):
    """Start fppd with a disabled model M; returns send(position, duration)
    for a Text or an Image effect, Auto Enable "Enabled"."""
    if kind == "Text":
        font = start(fppd)
        fppd.command("Overlay Model State", "M", "Disabled")
        return lambda position, duration=0: text(fppd, font, position=position, scroll="80",
                                                 duration=str(duration))
    setup(fppd, [matrix()])
    write_png(fppd, "pic.png", distinct(4, 3))
    fppd.start()
    return lambda position, duration=0: image_effect(fppd, "pic.png", position, speed=10, duration=duration)


def messages_over(fppd):
    fppd.wait_for(lambda: running_effect(fppd, "M") is None, timeout=20, interval=0.05,
                  what="the last message to end")
    time.sleep(0.5)


@pytest.mark.parametrize("messages", [
    [(SCROLL, 0)],
    [(SCROLL, 0), (SCROLL, 0)],
    [("Center", 3), (SCROLL, 0)],
    [(SCROLL, 0), ("Center", 1)],
], ids=["one-scroll", "scroll-then-scroll", "centred-then-scroll", "scroll-then-centred"])
@pytest.mark.parametrize("kind", ["Text", "Image"])
def test_a_model_enabled_by_a_message_goes_off_after_the_last(fppd, kind, messages):
    """A message on a disabled model enables it, and disables it again when
    it is over. With a second message sent before that, the model goes off
    after the second.

    Regression: 323669d81f. The second message found the model enabled, so it
    left it that way, and the first one's disabling went with the effect it
    replaced."""
    send = message_sender(fppd, kind)
    assert model(fppd)["isActive"] == 0
    for i, m in enumerate(messages):
        if i:
            time.sleep(0.4)
            assert running_effect(fppd, "M") == kind, "the first message was over too soon to test this"
        send(*m)
        assert model(fppd)["isActive"] == 1
    messages_over(fppd)
    assert model(fppd)["isActive"] == 0, "the messages are over and the model is still on"


@pytest.mark.parametrize("before", ["Bars", "Blink"])
def test_a_model_enabled_by_another_effect_goes_off_after_a_message(fppd, before):
    """The same when what the message replaces is another effect that enabled
    the model: Bars, which would have disabled it when it ended, or Blink,
    which runs until it is stopped.

    Regression: 323669d81f."""
    send = message_sender(fppd, "Image")
    effect(fppd, "M", before)
    assert running_effect(fppd, "M") == before
    send(SCROLL)
    messages_over(fppd)
    assert model(fppd)["isActive"] == 0, "the message is over and the model is still on"


def test_a_scroll_ended_by_a_centred_text_without_a_duration(fppd):
    """A centred Text with Duration 0 ends a Text scroll. If the scroll
    enabled the model, the text is taken down again at once, as it is on a
    disabled model, and the model goes off.

    Regression: 323669d81f. The model stayed on, with nothing left to
    disable it."""
    send = message_sender(fppd, "Text")
    send(SCROLL)
    time.sleep(0.4)
    assert running_effect(fppd, "M") == "Text", "the scroll was over too soon to test this"
    send("Center")
    messages_over(fppd)
    assert model(fppd)["isActive"] == 0, "the messages are over and the model is still on"


@pytest.mark.parametrize("before, mode", [
    ("Blink", "Single"), ("Blink", "Gradient Horizontal"), ("Bars", "Single"), ("Color Fade", "Single"),
    ("Image", "Single"), ("Text", "Single"),
], ids=["Blink", "Blink-gradient-text", "Bars", "Color-Fade", "Image-scroll", "centred-text"])
def test_a_centred_text_without_a_duration_leaves_an_effect_running(fppd, before, mode):
    """A centred Text with Duration 0 ends only a Text scroll or an animated
    text. Any other effect that enabled the model goes on, and so does the
    time of a centred text that had a Duration. The model goes off when that
    is over.

    Regression: abeb5c5cd1. 323669d81f ended them too, and the model
    went off 25 ms after the text."""
    font = start(fppd)
    fppd.command("Overlay Model State", "M", "Disabled")
    if before == "Image":
        write_png(fppd, "pic.png", distinct(4, 3))
        image_effect(fppd, "pic.png", SCROLL, speed=20)
    elif before == "Text":
        text(fppd, font, duration="2")
    else:
        effect(fppd, "M", before, **LONGER.get(before, {}))
    assert running_effect(fppd, "M") == before
    assert model(fppd)["isActive"] == 1
    text(fppd, font, mode=mode, duration="0")
    time.sleep(0.4)
    assert running_effect(fppd, "M") == before, "the text ended the effect"
    assert model(fppd)["isActive"] == 1, "the text disabled the model"
    if before == "Blink":  # it goes on until it is stopped
        stop_effects(fppd, "M")
    messages_over(fppd)
    assert model(fppd)["isActive"] == 0, "the effect is over and the model is still on"


@pytest.mark.parametrize("kind", ["Text", "Image"])
def test_a_model_enabled_by_the_user_stays_on_after_two_messages(fppd, kind):
    """A model the user enabled is left enabled, however the messages follow
    one another."""
    send = message_sender(fppd, kind)
    fppd.command("Overlay Model State", "M", "Enabled")
    send(SCROLL)
    time.sleep(0.4)
    assert running_effect(fppd, "M") == kind, "the first message was over too soon to test this"
    send(SCROLL)
    messages_over(fppd)
    assert model(fppd)["isActive"] == 1, "the messages disabled the user's model"


@pytest.mark.parametrize("messages", [1, 2])
def test_the_show_comes_back_after_the_last_message(fppd, messages):
    """With a sequence playing, its lights are back once the last scrolling
    image is over, whether or not a second one came before the first was
    over.

    Regression: 323669d81f. After two, the enabled and empty model kept them
    black."""
    show = bytes([90]) * CHANNELS
    install(fppd, solid_frames(600, CHANNELS, 90))
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [matrix()]})
    write_png(fppd, "pic.png", distinct(4, 3))
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        fppd.command("Start Playlist", "Show", "true", "false")
        wait_frame(fppd, rx, lambda f: f == show, "the sequence")
        for _ in range(messages):
            image_effect(fppd, "pic.png", SCROLL, speed=10)
            wait_frame(fppd, rx, lambda f: f != show and any(f), "the image")
        messages_over(fppd)
        assert rx.last() == show, "after the last message " + (
            "the lights are black" if not any(rx.last()) else "the lights are not the sequence's")
