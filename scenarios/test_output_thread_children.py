"""What the channel output thread starts does not run at its priority.

The output thread runs SCHED_FIFO at 10, so that a frame leaves on time under
load. A new thread inherits its creator's scheduling policy, and so does a
child process, through exec, unless the creator asked for the policy with
SCHED_RESET_ON_FORK. The output thread does: what it starts begins at normal
priority, and what needs more (the UDP send threads, at 5) asks for it.

All of these need an output thread that gets its real-time priority (root
with CAP_SYS_NICE, as in run.sh and run-local.sh). Where it doesn't, there is
nothing to inherit and they are skipped.
"""

import os

import pytest

import shims
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, install, playlist, sequence_entry
from test_aes67_wire import scheduling, thread_scheduling
from test_effects import running
from test_output_thread import ethernet_interface, need_realtime_output, wait_realtime_output
from test_playlist_entries import script
from test_plugin_scripts import plugin

# Appends the /proc/PID/stat of the shell that runs it.
RECORD = """#!/bin/bash
cat /proc/$$/stat >> "{out}"
"""


def named(fppd, name):
    """[(policy, rt priority)] of fppd's threads with this name."""
    return [(policy, prio) for n, policy, prio in thread_scheduling(fppd.proc.pid) if n == name]


def recorded(out):
    """[(process or thread name, policy, rt priority)] of each stat line in
    `out` so far."""
    if not os.path.exists(out):
        return []
    with open(out) as f:
        return [scheduling(line) for line in f if line.endswith("\n")]


def normal(seen):
    return all((policy, prio) == (os.SCHED_OTHER, 0) for _, policy, prio in seen)


def preset(fppd, event, command, *args):
    """A command preset fired as the outputs go on or off, and an output."""
    fppd.write("config/commandPresets.json", {"commands": [{
        "name": event, "command": command, "args": list(args), "presetSlot": 0}]})
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")


def test_an_effects_read_ahead_thread_is_not_realtime(fppd):
    """A looping FSEQ effect on a zstd file, with no sequence playing: the
    thread that reads the effect's file ahead is not real-time, while the
    output thread that shows the effect is.

    Regression: eea83889e. The effect's first frame is read on the output
    thread, which creates the read-ahead thread: it ran at SCHED_FIFO 10 for
    as long as the effect did.
    """
    write_fseq(os.path.join(fppd.media, "sequences", "Loop.fseq"), unique_frames(400, CHANNELS),
               step_ms=50, compression="zstd")
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    need_realtime_output(fppd)
    fppd.command("FSEQ Effect Start", "Loop", "true", "false", "false", "false")
    fppd.wait_for(lambda: running(fppd) == ["Loop"], what="the effect to run")
    wait_realtime_output(fppd)
    readers = fppd.wait_for(lambda: named(fppd, "FSEQReadThread"), what="the effect's read-ahead thread")
    fppd.command("Effects Stop")
    assert readers == [(os.SCHED_OTHER, 0)], f"(policy, priority) of the read-ahead thread: {readers}"


@pytest.mark.parametrize("event", ["OUTPUTS_ENABLED", "OUTPUTS_DISABLED"])
def test_a_script_run_by_an_outputs_preset_is_not_realtime(fppd, event):
    """fppd's output thread starts at startup and, with nothing to play,
    stops a few seconds later: a script that an OUTPUTS_ENABLED or an
    OUTPUTS_DISABLED preset runs then is not real-time.

    Regression: eea83889e. The output thread runs these presets, and the
    script it forked was SCHED_FIFO 10 too, with all that it started.
    """
    out = os.path.join(fppd.media, "tmp", "sched.out")
    script(fppd, "sched.sh", RECORD.format(out=out))
    preset(fppd, event, "Run Script", "sched.sh", "", "")
    fppd.start()
    need_realtime_output(fppd)
    seen = fppd.wait_for(lambda: recorded(out), timeout=20, what="the preset to run the script")
    assert normal(seen), f"(name, policy, priority) of the script: {seen}"


def test_a_plugin_command_run_by_an_outputs_preset_is_not_realtime(fppd):
    """As above, for the script of a plugin's command.

    Regression: eea83889e. It was SCHED_FIFO 10, as the output thread that
    ran the preset forked it.
    """
    out = os.path.join(fppd.media, "tmp", "sched.out")
    plugin(fppd, extra={
        "commands/descriptions.json": [{"name": "Test Plugin Sched", "script": "sched.sh", "args": []}],
        "commands/sched.sh": RECORD.format(out=out),
    })
    preset(fppd, "OUTPUTS_DISABLED", "Test Plugin Sched")
    fppd.start()
    need_realtime_output(fppd)
    seen = fppd.wait_for(lambda: recorded(out), timeout=20, what="the preset to run the plugin's command")
    assert normal(seen), f"(name, policy, priority) of the plugin's script: {seen}"


def test_the_overlay_effects_thread_started_by_an_outputs_preset_is_not_realtime(fppd):
    """An OUTPUTS_DISABLED preset starts the first overlay effect since fppd
    started: the thread that draws the overlay effects from then on is not
    real-time.

    Regression: eea83889e. The output thread, which ran the preset, created
    it: every overlay effect was drawn at SCHED_FIFO 10 until fppd stopped.
    """
    fppd.write("config/model-overlays.json", {"autoCreate": False, "models": [{
        "Name": "Lit", "Type": "Channel", "StartChannel": 1, "ChannelCount": 30,
        "ChannelCountPerNode": 3, "Orientation": "horizontal", "StartCorner": "TL",
        "StringCount": 1, "StrandsPerString": 1}]})
    preset(fppd, "OUTPUTS_DISABLED", "Overlay Model Effect", "Lit", "Enabled", "Color Fade",
           "#FF0000", "1000", "1000")
    fppd.start()
    need_realtime_output(fppd)
    seen = fppd.wait_for(lambda: named(fppd, "FPP-OverlayME"), timeout=20,
                         what="the preset to start the overlay effects thread")
    assert seen == [(os.SCHED_OTHER, 0)], f"(policy, priority) of the overlay effects thread: {seen}"


def test_the_sequence_reader_started_by_an_outputs_preset_is_not_realtime(fppd):
    """An OUTPUTS_ENABLED preset starts a playlist, whose sequence is the
    first one fppd opens: the thread that reads every sequence's frames from
    then on is not real-time.

    Regression: eea83889e. The output thread, which ran the preset, opened the
    sequence and so created the reader, at SCHED_FIFO 10.
    """
    write_fseq(os.path.join(fppd.media, "sequences", "Show.fseq"), unique_frames(400, CHANNELS), step_ms=50)
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("Show.fseq")]))
    preset(fppd, "OUTPUTS_ENABLED", "Start Playlist", "Show", "true", "false")
    fppd.start()
    need_realtime_output(fppd)
    seen = fppd.wait_for(lambda: named(fppd, "FPP-ReadFrames"), timeout=20,
                         what="the preset to start the sequence reader")
    assert seen == [(os.SCHED_OTHER, 0)], f"(policy, priority) of the sequence reader: {seen}"


def test_the_output_threads_own_tc_is_not_realtime(fppd):
    """With pacing on, the output thread itself asks tc about the interface a
    new destination is reached through. That tc is not real-time; the output
    thread that runs it is.

    co_net_popen.so reports the show interface as having fq, which turns
    pacing on; the controller is on lo, whose tc is a real one. Both shims
    replace popen(): co_popensched.so is first, and calls the other.

    Regression: eea83889e. tc was SCHED_FIFO 10, as the output thread forked it.
    """
    log = os.path.join(fppd.media, "tmp", "popensched.log")
    install(fppd, unique_frames(400, CHANNELS))
    with ethernet_interface():
        show = ",".join(n for n in os.listdir("/sys/class/net") if n.startswith(("eth", "en")))
        fppd.start(preload=[shims.build("co_popensched.c"), shims.build("co_net_popen.c")],
                   extra_env={"CO_POPENSCHED_THREAD": "FPP-ChannelOut", "CO_POPENSCHED_LOG": log,
                              "CO_FAKEFQ_IFACES": show})
        need_realtime_output(fppd)
        fppd.command("Start Playlist", "Show", "true", "false")
        seen = fppd.wait_for(lambda: len(recorded(log)) >= 2 and recorded(log), timeout=20,
                             what="the output thread to run tc")
    assert ("FPP-ChannelOut", os.SCHED_FIFO, 10) in seen, seen
    # "sh" is tc's process, recorded just before its shell becomes tc
    tc = [t for t in seen if t[0] != "FPP-ChannelOut"]
    assert tc and normal(tc), f"(name, policy, priority) of tc: {tc}"


def test_the_udp_send_threads_keep_their_own_realtime_priority(fppd):
    """While a sequence plays, the output thread is SCHED_FIFO 10 and the UDP
    send threads it creates are SCHED_FIFO 5: below it, above the rest.

    A guard, not a regression test: it passes before eea83889e too. The send
    threads start at normal priority and ask for theirs.

    It checks the send threads there are when it looks. The one destination
    here needs only one.
    """
    install(fppd, unique_frames(400, CHANNELS))
    fppd.start()
    need_realtime_output(fppd)
    fppd.command("Start Playlist", "Show", "true", "false")
    wait_realtime_output(fppd)
    # a new one has its name before it has its priority
    fppd.wait_for(lambda: set(named(fppd, "FPP-UDPWork")) == {(os.SCHED_FIFO, 5)},
                  what="the UDP send threads, all at SCHED_FIFO 5")
