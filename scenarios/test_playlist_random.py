"""A random playlist over its passes. "Random" is 1 (shuffled once, when the
playlist starts) or 2 (shuffled again for every pass). Coverage, not a red
check, unless a test says otherwise."""

import os

import pytest

from ddp import DdpReceiver
from fseq import solid_frames, write_fseq
from show import CHANNELS, ddp_output, sequence_entry
from test_playlist_commands import start, wait_idle
from test_playlist_entries import pause, playlist, status, step, trace
from test_playlist_reload import edit

SEQUENCES = 4
PASSES = 6


@pytest.mark.parametrize("mode", [1, 2], ids=["once", "every_pass"])
def test_each_pass_plays_every_sequence_once(fppd, mode):
    """Four sequences, each its own colour, over six passes: every pass plays
    each of them once. Shuffled once, every pass has the same order;
    shuffled every pass, the order changes and no sequence plays twice
    running over the join between two passes.

    The next pass's first entry is prepared while the last one of this pass
    still plays, so its shuffle is drawn early, kept, and must be the one
    that then plays."""
    for n in range(1, SEQUENCES + 1):
        write_fseq(os.path.join(fppd.media, "sequences", f"S{n}.fseq"),
                   solid_frames(16, CHANNELS, n * 40), step_ms=25)
    fppd.write("playlists/P.json", playlist(
        "P", main=[sequence_entry(f"S{n}.fseq") for n in range(1, SEQUENCES + 1)],
        loop_count=PASSES, random=mode))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(DisableFakeNetworkBridges="1")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start(fppd, "P", repeat=True)
        fppd.wait_for(lambda: any(f[1][0] for f in rx.snapshot()), timeout=15, what="the first sequence")
        wait_idle(fppd, timeout=40)
        frames = rx.snapshot()
    played, last = [], 0
    for _, frame in frames:
        # Between two sequences the output may go dark, or not.
        if frame[0] and frame[0] != last:
            played.append(frame[0] // 40)
        last = frame[0] or last
    assert len(played) == SEQUENCES * PASSES, f"{len(played)} sequences played: {played}"
    passes = [tuple(played[i:i + SEQUENCES]) for i in range(0, len(played), SEQUENCES)]
    assert all(sorted(p) == [1, 2, 3, 4] for p in passes), passes
    if mode == 1:
        assert len(set(passes)) == 1, f"shuffled once, but the passes differ: {passes}"
    else:
        # 18 orders may follow each one: all six the same is 1 in 1.9 million.
        assert len(set(passes)) > 1, f"every pass had the same order: {passes}"


def test_an_edited_random_playlist_is_shuffled_again(fppd):
    """A random playlist whose file is edited while it plays runs the new
    entries from the next pass on, each once, and in a random order, not the
    file's."""
    fppd.write("playlists/P.json", playlist("P", main=[pause(3)], loop_count=2, random=1))
    fppd.start()
    start(fppd, "P", repeat=True)
    fppd.wait_for(lambda: (status(fppd).get("current_playlist") or {}).get("type") == "pause",
                  timeout=10, interval=0.05, what="the first pass's pause")
    edit(fppd, "P", playlist("P", main=[step(d) for d in range(1, 9)], random=1))
    wait_idle(fppd, timeout=30)
    ran = trace(fppd)
    assert sorted(ran) == list("12345678"), ran
    # By chance 1 in 35,280: the file's last entry is never shuffled first.
    assert ran != "12345678", "the edited playlist ran in the order of its file"
