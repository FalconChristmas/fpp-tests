"""Sound that comes into a desktop computer's mixer from outside -- a
microphone, a stream off the network -- and VBAN (DesktopLiveInput,
DesktopVban), with the tree's own code in simulated time
(tools/desktoplivecheck.cpp).

What it plays is a 997 Hz tone. "impurity" is how much of any 50 ms of it is
anything but that tone: 0.05 is a pitch off by half a part in a thousand,
less than a hundredth of a semitone, and a click is more.
"""

import pytest

from test_desktop_audio_mixer import build, run_tool

pytestmark = pytest.mark.fpp11


def measure(*args):
    return run_tool(build("desktoplivecheck",
                          ["DesktopLiveInput", "DesktopResampler", "DesktopVban", "DesktopPacedDevice"],
                          ["DesktopAudioMixer.h"]), *args)


@pytest.mark.parametrize("args,impurity,delay_ms", [
    ("", 1e-5, 60),
    # Clocks as far apart as sound cards get, either way.
    ("sender 200 device -150", 0.005, 60),
    ("sender -200 device 150", 0.005, 60),
    # Other rates, in the lumps a sound card brings.
    ("rate 44100 sender 100 lump 441 buffer 30", 0.005, 65),
    ("rate 96000 lump 480 buffer 20", 1e-5, 55),
    # A device that is played to far ahead.
    ("lead 80", 1e-5, 130),
    # Over the network, late by up to 12 ms at random, and a slow sender.
    ("sender -300 lump 1280 jitter 12 buffer 60", 0.05, 95),
])
def test_a_sender_with_a_clock_of_its_own_plays_unbroken(args, impurity, delay_ms):
    """A minute of it: no drop-out, no click, no wavering, and heard no later
    at the end than when it began."""
    m = measure("run", *args.split())
    assert m["dropouts"] == 0 and m["longest_silence_ms"] < 1, m
    assert m["impurity"] < impurity and m["largest_step"] < m["sine_step"] * 1.02, m
    assert m["min_delay_ms"] == m["max_delay_ms"] < delay_ms, m


def test_a_sender_that_stops_and_starts_again():
    """A second without a sender is a second of silence: nothing is played
    twice, it is no drop-out, and it goes on as before."""
    m = measure("run", "gapAt", 20, "gap", 1, "seconds", 40)
    assert 990 < m["longest_silence_ms"] < 1050 and m["dropouts"] == 0, m
    assert m["impurity"] < 1e-4 and m["min_delay_ms"] == m["max_delay_ms"], m


def test_running_out_of_sound_makes_it_keep_more_in_hand():
    """A buffer much too small for the network: a few drop-outs at first, and
    then none, as it plays later by just what that takes."""
    m = measure("run", "jitter", 30, "buffer", 5, "seconds", 120)
    assert 1 <= m["dropouts"] <= 6 and 40 < m["max_delay_ms"] < 110, m
    assert m["impurity"] < 0.1, m


def test_packets_in_the_wrong_order_are_put_right():
    """Every other pair of packets is swapped on the way: it plays as sent."""
    m = measure("patch")
    assert m["impurity"] < 1e-5 and m["dropouts"] == 0, m


def test_every_vban_format_there_and_back():
    """The packets are as VBAN describes them and come back as they were; what
    is cut short or isn't VBAN is turned away."""
    m = measure("codec")
    assert m["bad"] == 0 and m["worst_u8"] < 0.012 and m["worst_s16"] < 5e-5 and m["worst_other"] < 3e-7, m


def test_vban_streams_over_the_network():
    """Two senders at one port: a receiver gets the stream it names, to the
    sample, and one that names none gets the other. A port that is taken says
    so."""
    m = measure("network")
    assert m["receiving"] == 1 and m["port_taken"] == 1 and m["lost"] == 0, m
    assert 1.5 < m["named_seconds"] < 2.3 and m["named_error"] < 2e-6, m
    assert m["any_rate"] == 44100 and m["any_error"] < 2e-6, m
