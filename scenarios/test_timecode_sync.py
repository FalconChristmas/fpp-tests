"""A show that follows a timecode: MultiSync::SyncPlaylistToMS() and
SyncStopAll(), which nothing in fppd calls but the SMPTE and ArtNet timecode
plugins do for every frame they hear (tools/timecodeplugin.cpp stands in for
them)."""

import os
import time

import pytest

import throw_plugin
from ddp import DdpReceiver
from fseq import unique_frames, write_fseq
from show import CHANNELS, ddp_output, playlist, sequence_entry

SECS = 10
STEP_MS = 50


def timecode_show(fppd):
    """Playlist TC of three 10 s sequences, all frames distinct, whose items
    carry the time codes 1, 2 and 3 minutes; returns the frames of each."""
    throw_plugin.install(fppd, source="timecodeplugin.cpp", name="fpp-timecode")
    n = SECS * 1000 // STEP_MS
    shows = [unique_frames(n, CHANNELS, first=1 + i * n) for i in range(3)]
    entries = []
    for i, frames in enumerate(shows):
        write_fseq(os.path.join(fppd.media, "sequences", f"S{i}.fseq"), frames, step_ms=STEP_MS)
        entries.append(dict(sequence_entry(f"S{i}.fseq"), timecode=f"00:0{i + 1}:00"))
    fppd.write("playlists/TC.json", playlist("TC", entries))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    return shows


def follow(fppd, start_ms, pos, seconds=2.0):
    """Timecode from start_ms on, ten a second, as a plugin passes it on."""
    t0 = time.monotonic()
    while (at := time.monotonic() - t0) < seconds:
        assert fppd.get(f"/timecode?ms={start_ms + int(at * 1000)}&pos={pos}&pl=TC") == "ok"
        time.sleep(0.1)
    return start_ms + int((time.monotonic() - t0) * 1000)


def shown(rx, shows):
    """(sequence, ms into it) of the last frame that went out."""
    last = rx.last()
    for i, frames in enumerate(shows):
        if last in frames:
            return i, frames.index(last) * STEP_MS
    return None


@pytest.mark.parametrize("start_ms,pos,plays,into", [
    (14000, -1, 1, 4000),    # 14 s into the playlist: 4 s into its second item
    (185000, -2, 2, 5000),   # 03:05: 5 s into the item whose time code is 03:00
    (3000, 1, 1, 3000),      # the timecode names the item itself
], ids=["running-time", "item-time-codes", "item"])
def test_the_show_goes_where_the_timecode_says(fppd, start_ms, pos, plays, into):
    """The item the timecode falls in plays, from the place in it that it
    names, and keeps up as the timecode runs on.

    Coverage, not a red check: no fix is behind it."""
    shows = timecode_show(fppd)
    with DdpReceiver(CHANNELS) as rx:
        now = follow(fppd, start_ms, pos)
        got = shown(rx, shows)
    want = into + now - start_ms
    assert got and got[0] == plays, f"played {got}, not item {plays}"
    assert abs(got[1] - want) <= 400, f"at {got[1]} ms of the item, the timecode at {want}"


def test_a_timecode_jump_moves_the_show_and_a_stop_ends_it(fppd):
    """A timecode that jumps, forward or back to another item or forward
    within one, takes the show there at once, and the stop the plugins send
    when the timecode says stop leaves no sequence playing.

    Coverage, not a red check: no fix is behind it."""
    shows = timecode_show(fppd)
    with DdpReceiver(CHANNELS) as rx:
        for start_ms, plays, into in ((1000, 0, 1000), (22000, 2, 2000), (11000, 1, 1000), (16000, 1, 6000)):
            now = follow(fppd, start_ms, -1)
            got = shown(rx, shows)
            want = into + now - start_ms
            assert got and got[0] == plays and abs(got[1] - want) <= 400, f"{got}, not {(plays, want)}"
        assert fppd.get("/timecode?stop=1") == "ok"
        time.sleep(1)
        before = shown(rx, shows)
        time.sleep(1)
        assert shown(rx, shows) == before, "the sequence plays on after the stop"
    assert not fppd.get("/fppd/status").get("current_sequence")


def test_a_timecode_that_steps_back_within_a_sequence_is_met_by_slowing(fppd):
    """A timecode that steps back 2 s within the sequence playing: the lights
    never go back, they slow down until the timecode has caught up with them,
    and then keep step again.

    Coverage, not a red check: no fix is behind it."""
    shows = timecode_show(fppd)
    with DdpReceiver(CHANNELS) as rx:
        follow(fppd, 1000, -1, seconds=3)
        ahead = shown(rx, shows)
        now = follow(fppd, 2000, -1, seconds=6)
        got = shown(rx, shows)
        order = [shows[0].index(d) for _, d in rx.snapshot() if d in shows[0]]
    assert ahead and ahead[0] == 0 and ahead[1] >= 3600, ahead
    assert got and got[0] == 0 and abs(got[1] - now) <= 400, f"{got}, the timecode at {now}"
    assert order == sorted(order), "the lights went back"
