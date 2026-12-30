"""The drive the media folder is on is pulled while a show plays and put
back, or turns read-only, as Linux makes a drive after an error; and a song
or a sequence is deleted before its turn.

The media folder here is a tmpfs of its own. Pulled, its files are gone from
the folder; one fppd already has open can still be read, where a real drive
gives an error (test_fseq_bad_storage.py has reads that fail).
"""

import contextlib
import os
import shutil
import subprocess
import tempfile
import time

import pytest

from audio import write_tone_wav
from ddp import DdpReceiver
from frames import analyze
from fseq import unique_frames, write_fseq
from phpapi import php_api
from show import CHANNELS, install, playlist, sequence_entry, status
from test_playback import assert_faithful, wait_idle


def sh(*cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    assert r.returncode == 0, f"{' '.join(cmd)}: {r.stderr}"


class Drive:
    """A tmpfs holding fppd's media folder, also mounted at `self.at`, which
    stays when the folder's own mount goes."""

    def __init__(self, media):
        self.media = media
        self.work = tempfile.mkdtemp(prefix="drive-")
        self.at, self.ro = os.path.join(self.work, "rw"), os.path.join(self.work, "ro")
        os.mkdir(self.at)
        os.mkdir(self.ro)
        r = subprocess.run(["mount", "-t", "tmpfs", "tmpfs", self.at], capture_output=True, text=True)
        if r.returncode:
            shutil.rmtree(self.work)
            pytest.skip(f"cannot mount a tmpfs: {r.stderr.strip()}")
        sh("cp", "-a", media + "/.", self.at)
        sh("mount", "--bind", self.at, self.ro)
        sh("mount", "-o", "remount,ro,bind", self.ro)
        shutil.copystat(media, self.at)
        for d, _, files in os.walk(media):  # a folder a drive mounts on is bare
            for f in files:
                os.remove(os.path.join(d, f))
        self.put_back()

    def pull(self):
        sh("umount", "-l", self.media)

    def put_back(self):
        sh("mount", "--bind", self.at, self.media)

    def turn_read_only(self):
        """Files already open for writing, the log among them, stay so."""
        sh("mount", "--bind", self.ro, self.media)

    def writable_again(self):
        sh("umount", "-l", self.media)

    def log(self):
        with open(os.path.join(self.at, "logs", "fppd.log"), errors="replace") as f:
            return f.read()

    def close(self):
        while os.path.ismount(self.media):
            sh("umount", "-l", self.media)
        # what the runner keeps (logs, sanitizer reports) goes back under it
        sh("cp", "-a", self.at + "/.", self.media)
        sh("umount", "-l", self.ro)
        sh("umount", "-l", self.at)
        shutil.rmtree(self.work)


@contextlib.contextmanager
def drive(fppd):
    d = Drive(fppd.media)
    try:
        yield d
        fppd.check_alive()
    finally:
        try:
            fppd.stop()
            fppd.exit_expected = True
        finally:
            d.close()


def missing(fppd, name):
    return [w for w in fppd.get("/fppd/warnings") if name in str(w) and "does not exist" in str(w)]


def test_a_show_plays_again_once_its_drive_is_back(fppd):
    """The drive with the media folder is pulled for 4 s while a playlist of
    two 1 s sequences repeats. fppd goes on answering and says a sequence is
    missing; with the drive back the show plays whole again, on its own, and
    the warning goes.

    Coverage, not a red check: no fix is behind it."""
    a, b = unique_frames(20, CHANNELS), unique_frames(40, CHANNELS)[20:]
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, a, seq="A.fseq")
        write_fseq(os.path.join(fppd.media, "sequences", "B.fseq"), b, step_ms=50)
        fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("A.fseq"), sequence_entry("B.fseq")]))
        with drive(fppd) as d:
            fppd.start()
            fppd.command("Start Playlist", "Show", "true", "false")
            fppd.wait_for(lambda: rx.count() > 50, timeout=15, what="the show to play")
            d.pull()
            pulled = time.monotonic()
            slowest, warned = 0, False
            while time.monotonic() - pulled < 4:
                t = time.monotonic()
                warned = bool(missing(fppd, ".fseq")) or warned
                slowest = max(slowest, time.monotonic() - t)
                time.sleep(0.1)
            assert warned, "nothing said a sequence was missing"
            assert slowest < 2, f"fppd took {slowest:.1f} s to answer with its drive gone"
            assert status(fppd)["status_name"] == "playing", "the show was given up"
            d.put_back()
            fppd.wait_for(lambda: not missing(fppd, ".fseq"), timeout=10, what="the warning to go")
            back = time.monotonic()
            time.sleep(5)
            got = [f[1] for f in rx.snapshot(since=back) if any(f[1])]
            assert set(a + b) <= set(got), f"{len(set(a + b) - set(got))} of the show's 40 frames never played"
            lines = len(d.log().splitlines())
            assert lines < 400, f"fppd logged {lines} lines"


def three_entries(fppd, second):
    """Show.json plays A.fseq, `second` and C.fseq, 2 s each; the frames of
    A, B and C, no two alike."""
    frames = unique_frames(120, CHANNELS)
    install(fppd, frames)
    parts = {"A": frames[:40], "B": frames[40:80], "C": frames[80:]}
    for name, part in parts.items():
        write_fseq(os.path.join(fppd.media, "sequences", name + ".fseq"), part, step_ms=50)
    fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("A.fseq"), second, sequence_entry("C.fseq")]))
    return parts


def delete_during_the_first(fppd, name):
    fppd.command("Start Playlist", "Show", "false", "false")
    fppd.wait_for(lambda: status(fppd).get("current_sequence") == "A.fseq", timeout=10, what="the first entry")
    os.remove(os.path.join(fppd.media, name))


@pytest.mark.parametrize("what", ["sequence", "song"])
def test_a_playlist_goes_on_past_a_file_deleted_before_its_turn(fppd, audio, what):
    """The second of three entries loses its sequence, or the song that goes
    with it, while the first plays. The first and third play whole, one
    straight after the other, and the log names the file. (An entry whose
    song can't play is passed over, its lights too, as for a damaged song.)

    Coverage, not a red check: no fix is behind it."""
    second, gone = sequence_entry("B.fseq"), "sequences/B.fseq"
    if what == "song":
        second, gone = {"type": "both", "enabled": 1, "playOnce": 0, "sequenceName": "B.fseq", "mediaName": "B.wav",
                        "videoOut": "--Default--"}, "music/B.wav"
        write_tone_wav(os.path.join(fppd.media, "music", "B.wav"), 2, amplitude=0.5)
    with DdpReceiver(CHANNELS) as rx:
        parts = three_entries(fppd, second)
        fppd.start()
        delete_during_the_first(fppd, gone)
        wait_idle(fppd, timeout=20)
        time.sleep(0.3)
        got = rx.snapshot()
    for name in "AC":
        part = set(parts[name])
        r = analyze(parts[name], [f for f in got if f[1] in part])
        assert r.distinct >= 39 and not r.backwards, f"{name}: {r.summary()}"
    ends = max(t for t, f in got if f in set(parts["A"]))
    begins = min(t for t, f in got if f in set(parts["C"]))
    assert begins - ends < 1.5, f"{begins - ends:.1f} s between the entries either side"
    assert os.path.basename(gone) in fppd.log(), fppd.tail()


@pytest.mark.parametrize("last", [True, pytest.param(False, marks=pytest.mark.xfail(
    strict=True, raises=AssertionError,
    reason="fpp bug: opening any sequence clears the missing-sequence warning, so a player's playlist takes it down "
           "the moment the next entry starts"))])
def test_a_sequence_missing_from_a_playlist_is_warned_about(fppd, last):
    """A warning names the sequence a playlist couldn't find, for long
    enough to be seen: it is there while the next entry plays (or, with no
    next entry, after the playlist ends)."""
    three_entries(fppd, sequence_entry("B.fseq"))
    if last:
        fppd.write("playlists/Show.json", playlist("Show", [sequence_entry("A.fseq"), sequence_entry("B.fseq")]))
    fppd.start()
    delete_during_the_first(fppd, "sequences/B.fseq")
    if last:
        wait_idle(fppd, timeout=20)
    else:
        fppd.wait_for(lambda: status(fppd).get("current_sequence") == "C.fseq", timeout=10, what="the third entry")
    assert "B.fseq does not exist" in fppd.log(), "it was found (precondition)"
    time.sleep(0.5)
    assert missing(fppd, "B.fseq"), fppd.get("/fppd/warnings")


SAVES = {
    "setting": ("PUT", "/settings/HostDescription", "after", "settings"),
    "plugin setting": ("PUT", "/plugin/fpp-Show/settings/Key", "after", "config/plugin.fpp-Show"),
    "schedule": ("POST", "/schedule", [], "config/schedule.json"),
    "outputs": ("POST", "/channel/output/universeOutputs", {"channelOutputs": []}, "config/co-universes.json"),
    "output processors": ("POST", "/channel/output/processors", {"outputProcessors": []},
                          "config/outputprocessors.json"),
    "playlist": ("POST", "/playlist/Show", playlist("Show", []), "playlists/Show.json"),
}


def test_the_show_goes_on_when_the_drive_turns_read_only(fppd):
    """The drive turns read-only in the middle of a sequence. Every frame is
    played, fppd saving a variable neither stops nor harms it, and with the
    drive writable again the next save is kept.

    Coverage, not a red check: no fix is behind it."""
    frames = unique_frames(120, CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        install(fppd, frames)
        with drive(fppd) as d:
            fppd.start()
            fppd.command("Start Playlist", "Show", "false", "false")
            fppd.wait_for(lambda: rx.count() > 20, timeout=10, what="the show to play")
            d.turn_read_only()
            fppd.command("Set Variable", "Wins", "number", "1", "0", "0", "100", "", "true")
            time.sleep(1.5)
            wait_idle(fppd, timeout=20)
            time.sleep(0.3)
            assert_faithful(frames, rx.snapshot())
            path = os.path.join(d.at, "config", "variables.json")
            assert not os.path.exists(path), "it was not read-only (precondition)"
            d.writable_again()
            fppd.command("Set Variable", "Wins", "number", "2", "0", "0", "100", "", "true")
            fppd.wait_for(lambda: os.path.exists(path), timeout=10, what="the variable to be saved")


@pytest.mark.parametrize("what", [
    pytest.param(w, marks=pytest.mark.xfail(
        strict=True, raises=AssertionError,
        reason="fpp bug: channel.php ignores WriteFileAtomic()'s answer, so the page says it was saved"))
    if w.startswith("output") else w for w in SAVES])
def test_a_save_that_a_read_only_drive_refuses_is_reported(fppd, what):
    """Saving from the web UI with the drive read-only fails, rather than
    answering as if it had been kept."""
    method, path, body, name = SAVES[what]
    install(fppd, unique_frames(10, CHANNELS))
    fppd.write("config/schedule.json", [{"enabled": 0, "playlist": "Show"}])
    fppd.write("config/outputprocessors.json", {"outputProcessors": [{"type": "Brightness", "active": 0}]})
    fppd.write("config/plugin.fpp-Show", 'Key = "before"\n')
    fppd.settings(HostDescription="before")
    with drive(fppd) as d, php_api(fppd) as api:
        target = os.path.join(d.at, name)
        with open(target) as f:
            before = f.read()
        d.turn_read_only()
        try:
            answer = api.request(method, path, body)
        except AssertionError as e:
            answer = None
            assert ": 500 " in str(e) or ": 403 " in str(e), str(e)
        with open(target) as f:
            assert f.read() == before, "it was saved, so this proves nothing"
        assert answer is None, f"{method} /api{path} answered 200: {answer[:300]}"
        assert not api.died()
        d.writable_again()
        api.request(method, path, body)
        with open(target) as f:
            assert f.read() != before, "the save after the drive was writable again was not kept"
