"""Sequences and effects with a comma in the name, which an upload keeps:
fppd's command socket and Effect Stop both split at commas."""

import os

import pytest

from ddp import DdpReceiver
from eseq import solid, write_eseq
from fseq import unique_frames, write_fseq
from show import CHANNELS, install, playlist, sequence_entry, status
from test_command_socket import send
from test_effects import SIZE, START, effect_start, outputs_only, running
from test_sequence_api import api


def playing(fppd):
    return status(fppd).get("current_sequence")


def write_sequence(fppd, name):
    """20 s of `name`; returns its frames."""
    frames = unique_frames(400, CHANNELS)
    write_fseq(os.path.join(fppd.media, "sequences", name), frames, step_ms=50)
    return frames


@pytest.mark.parametrize("name", ["Bells TSO.fseq", "Bells, TSO.fseq", "Bells, Carol, TSO.fseq"])
def test_the_sequence_api_starts_a_name(fppd, name):
    """/api/sequence/<name>/start/<second> plays the sequence from that
    second. "Bells TSO.fseq" is the control.

    Regression: fppd read the name in "StartSequence,<name>,<second>" up to
    its first comma. Nothing played, though the API answered OK. Fixed by
    8471a789b5.
    """
    frames = write_sequence(fppd, name)
    outputs_only(fppd)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        api(fppd, f"/sequence/{name}/start/10")  # fails unless the answer is OK
        fppd.wait_for(lambda: playing(fppd) == name, timeout=8, what=f"{name} to play")
        fppd.wait_for(lambda: any(rx.last() or b""), what="its first frames")
        first = next(f for _, f in rx.snapshot() if any(f))
    # 20 frames a second
    assert frames.index(first) >= 200, f"it started at frame {frames.index(first)}"


def test_a_playlist_plays_a_sequence_with_a_comma(fppd):
    """A control: the name is a valid one, a playlist plays it."""
    install(fppd, unique_frames(20, CHANNELS), step_ms=50)
    write_sequence(fppd, "Bells, TSO.fseq")
    fppd.write("playlists/Comma.json", playlist("Comma", [sequence_entry("Bells, TSO.fseq")]))
    fppd.start()
    fppd.command("Start Playlist", "Comma", "false", "false")
    fppd.wait_for(lambda: playing(fppd) == "Bells, TSO.fseq", timeout=8, what="the sequence to play")


@pytest.mark.parametrize("sent", ["StartSequence,Bells.fseq,0", "StartSequence,Bells.fseq,0,",
                                  "StartSequence,Bells.fseq,0,,", "StartSequence,Bells.fseq,0,\n",
                                  "StartSequence,Bells.fseq,,0"])
def test_the_command_socket_starts_a_sequence(fppd, sent):
    """Commas at the end are ignored, also in front of a line end, and so are
    more than one before the second. None and one at the end are the controls;
    all pass on master.

    Regression: with two, nothing played after 8471a789b5. Fixed by
    a088ed4d9d. With a line end after the comma, or two before the second,
    nothing played until 5228d4dd54.
    """
    write_sequence(fppd, "Bells.fseq")
    fppd.start()
    send(sent)
    fppd.wait_for(lambda: playing(fppd) == "Bells.fseq", timeout=8, what="the sequence to play")


@pytest.mark.parametrize("command", ["Effect Stop", "FSEQ Effect Stop"])
@pytest.mark.parametrize("name, stopped, left", [
    ("Red Green", "Red Green", ["Blue", "Red"]),
    ("Red, Green", "Red, Green", ["Blue", "Red"]),
    ("Red, Green", "Red,Blue", ["Red, Green"]),
], ids=["no comma", "comma", "a list of two"])
def test_effect_stop_by_exact_name(fppd, command, name, stopped, left):
    """Effect Stop with a running effect's exact name stops that one and no
    other. "no comma" and "a list of two" are the controls.

    Regression: "Red, Green" was only ever taken as a list, so it stopped
    "Red" and left "Red, Green" running. Fixed by abffb08586.
    """
    outputs_only(fppd)
    for n in ("Red", "Blue", name):
        write_eseq(fppd, n, solid(20, SIZE, 0x44), START)
    fppd.start()
    for n in ("Red", "Blue", name):
        effect_start(fppd, n)
    assert running(fppd) == sorted(["Red", "Blue", name])
    fppd.command(command, stopped)
    assert running(fppd) == left


def test_a_list_that_is_also_a_files_name_is_that_file_and_the_log_says_so(fppd):
    """With a file "Red,Blue", Effect Stop "Red,Blue" means that one effect,
    which isn't running, and leaves Red and Blue. At debug level the log says
    why nothing stopped.

    Regression: 955befd7a. The log didn't say."""
    outputs_only(fppd)
    for n in ("Red", "Blue", "Red,Blue"):
        write_eseq(fppd, n, solid(20, SIZE, 0x44), START)
    fppd.settings(LogLevel_Effect="debug")
    fppd.start()
    for n in ("Red", "Blue"):
        effect_start(fppd, n)
    fppd.command("Effect Stop", "Red,Blue")
    assert running(fppd) == ["Blue", "Red"]
    assert 'There is a file "Red,Blue", so that is one effect and not a list' in fppd.log()


@pytest.mark.parametrize("kind", ["effect", "sequence"])
def test_stopping_an_effect_that_has_ended_stops_no_other(fppd, kind):
    """Effect Stop "Red, Green" while only Red runs, but there is an effect
    (or a sequence, which can run as one) with that name: Red goes on.

    Regression: only a running effect's name was taken as a whole, so this was
    a list and stopped Red. Fixed by d38e506963.
    """
    outputs_only(fppd)
    write_eseq(fppd, "Red", solid(20, SIZE, 0x44), START)
    if kind == "effect":
        write_eseq(fppd, "Red, Green", solid(20, SIZE, 0x44), START)
    else:
        write_sequence(fppd, "Red, Green.fseq")
    fppd.start()
    effect_start(fppd, "Red")
    assert running(fppd) == ["Red"]
    fppd.command("Effect Stop" if kind == "effect" else "FSEQ Effect Stop", "Red, Green")
    assert running(fppd) == ["Red"]
    fppd.command("Effect Stop", "Red")
    assert running(fppd) == []
