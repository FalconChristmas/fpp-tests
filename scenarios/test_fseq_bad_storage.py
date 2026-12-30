"""Sequences on storage that is failing: a drive with a patch it can't read,
one that is slow, and a disk that is full (seq_badread.c)."""

import os
import resource
import signal
import struct
import subprocess
import time

import pytest

import shims
from ddp import DdpReceiver
from frames import analyze
from fseq import unique_frames, write_fseq_reference
from multisync import sync_packet
from show import CHANNELS, install, status
from test_fseq_robustness import assert_only_frames, block_offsets, noisy_frames
from test_multisync_packets import Sender
from test_playback import assert_faithful, start, wait_idle

STEP_MS = 50
SLOW = "FSEQ Data Block not available - Likely slow storage"


def read(path):
    with open(path, "rb") as f:
        return f.read()


@pytest.mark.parametrize("kind", ["v1", "v2", "sparse", "zstd", "zlib"])
def test_frames_a_drive_cannot_read_are_dark_and_the_rest_play(fppd, kind):
    """The drive fails to read the middle 20 of a sequence's 60 frames (a
    worn SD card or USB stick). The frames either side of them play intact,
    the lights are dark in between, the log says what couldn't be read, and
    the next sequence is unharmed.

    Coverage, not a red check: no fix is behind it."""
    if kind == "zstd":
        pytest.importorskip("zstandard")
    frames = noisy_frames(60)
    good = unique_frames(40, CHANNELS)
    compression = kind if kind in ("zstd", "zlib") else None
    # Every channel, but in two pieces, so a frame is whole and still sparse.
    sparse = [(0, 100), (100, CHANNELS - 100)] if kind == "sparse" else None
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, good, step_ms=STEP_MS)
        path = os.path.join(fppd.media, "sequences", "Worn.fseq")
        write_fseq_reference(path, frames, step_ms=STEP_MS, version=1 if kind == "v1" else 2,
                             compression=compression, blocks=3, sparse=sparse)
        data = read(path)
        if compression:
            bad = block_offsets(data)[1:3]
        else:
            first = struct.unpack_from("<H", data, 4)[0]
            bad = [first + 20 * CHANNELS, first + 40 * CHANNELS]
        fppd.start(preload=[shims.build("seq_badread.c")],
                   extra_env={"BADREAD_NAME": "/Worn.fseq", "BADREAD_FROM": str(bad[0]), "BADREAD_TO": str(bad[1])})
        fppd.command("Start Playlist", "Worn.fseq", "false", "false")
        wait_idle(fppd, timeout=30)
        time.sleep(0.5)
        during = rx.snapshot()
        since = time.monotonic()
        start(fppd)
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        assert_faithful(good, rx.snapshot(since=since))
    r = assert_only_frames(frames, during, [*range(20), *range(40, 60)])
    assert r.interior_black >= 18, f"the frames that couldn't be read were not dark: {r.summary()}"
    assert ("Short read of sequence block 1" if compression else "Failed to read channel data") in fppd.log()


@pytest.mark.parametrize("joins_at", [
    pytest.param(0, marks=pytest.mark.xfail(
        strict=True, raises=AssertionError,
        reason="fpp bug: the slow storage warning is never given for a sequence read from its first block")),
    100], ids=["a player from the start", "a remote joining 5 s in"])
def test_a_drive_that_stalls_is_reported_and_the_sequence_goes_on(fppd, joins_at):
    """The drive takes 5 s over one block of a compressed sequence, longer
    than the player reads ahead. The lights hold the last frame until the
    block arrives; then the sequence goes on to its end, showing none but
    its own frames, in order. And the player warns that the storage is slow.

    A remote that joins its master part way in is the one place the warning
    works: getBlock() gives it only when the first block read was not 0, and
    everything else opens the file at frame 0, a start at a second included.

    Coverage, not a red check: no fix is behind it."""
    pytest.importorskip("zstandard")
    frames = noisy_frames(400)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, unique_frames(20, CHANNELS), step_ms=STEP_MS)
        path = os.path.join(fppd.media, "sequences", "Slow.fseq")
        write_fseq_reference(path, frames, step_ms=STEP_MS, compression="zstd", blocks=40)
        stall = block_offsets(read(path))[joins_at // 10 + 12]
        if joins_at:
            fppd.settings(fppMode="remote")
        fppd.start(preload=[shims.build("seq_badread.c")],
                   extra_env={"BADREAD_NAME": "/Slow.fseq", "SLOWREAD_FROM": str(stall), "SLOWREAD_MS": "5000"})
        master = Sender()
        began = time.monotonic() - joins_at * STEP_MS / 1000
        if not joins_at:
            fppd.command("Start Playlist", "Slow.fseq", "false", "false")
        seen = set()
        while time.monotonic() < began + 45:
            seen.update(status(fppd).get("warnings", []))
            frame = int((time.monotonic() - began) * 1000 / STEP_MS)
            if joins_at and frame < len(frames):
                master(sync_packet("sync", "fseq", frame, frame * STEP_MS / 1000, "Slow.fseq"))
            last = rx.last()
            if last and last[:CHANNELS] == frames[-1]:
                break
            time.sleep(0.2)
        master.close()
        shown = [(t, d) for t, d in rx.snapshot() if any(d)]
    r = analyze(frames, shown)
    changes = [t for (_, a), (t, b) in zip([(0, b"")] + shown, shown) if a != b]
    # RuntimeError, not a failed assertion: the xfail is for the warning only.
    if r.unknown or r.backwards or not r.indices or max(r.indices) < 395:
        raise RuntimeError(f"the sequence did not go on as it should after the stall: {r.summary()}")
    held = max(b - a for a, b in zip(changes, changes[1:]))
    if held < 0.5:
        raise RuntimeError(f"the lights never waited for the drive ({held:.2f} s), so this proves nothing")
    assert SLOW in seen, f"no warning about slow storage: {seen}"


@pytest.mark.parametrize("compression", ["none", "zlib", "zstd"])
@pytest.mark.xfail(strict=True, raises=AssertionError,
                   reason="fpp bug: fsequtils ignores failed writes and exits 0 with a file cut short")
def test_writing_to_a_full_disk_is_an_error(tmp_path, compression):
    """fsequtils converting a sequence onto a disk with no room for it exits
    with an error, so a script doesn't go on to delete the original. The disk
    is full after 64 KB (a file size limit).

    Coverage, not a red check: no fix is behind it."""
    tool = os.path.join(os.environ["FPP_TREE"], "src", "fsequtils")
    src, out = str(tmp_path / "in.fseq"), str(tmp_path / "out.fseq")
    write_fseq_reference(src, noisy_frames(2000), step_ms=STEP_MS)

    def run(limit):
        def full():
            signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
            if limit:
                resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
        r = subprocess.run([tool, "-c", compression, "-o", out, src], capture_output=True, text=True,
                           timeout=60, preexec_fn=full)
        if "Sanitizer" in r.stderr or r.returncode < 0:
            raise RuntimeError(f"exit {r.returncode}\n{r.stderr[-3000:]}")
        return r
    ok = run(None)
    if ok.returncode or os.path.getsize(out) < 200_000:
        raise RuntimeError(f"it can't be written with room either: {ok.stderr[-2000:]}")
    os.unlink(out)
    r = run(65536)
    if os.path.getsize(out) > 65536:
        raise RuntimeError("the size limit didn't take")
    assert r.returncode, f"exit 0 with {os.path.getsize(out)} bytes written of a {os.path.getsize(src)} byte sequence"
