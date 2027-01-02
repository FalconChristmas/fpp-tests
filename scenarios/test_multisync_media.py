"""What a MultiSync master tells its remotes about the media it plays: which
file the media syncs name, and how soon a stop goes out. fppd plays into
the audio fixture's null sink; its packets to a remote address are seen off
the loopback interface (capture.py)."""

import os
import time

from audio import write_tone_wav
from capture import UdpCapture
from multisync import PORT, parse_sync
from show import playlist, status
from test_media_commands import slot_status

REMOTE = "127.0.0.2"


def media_syncs(packets):
    return [s for s in (parse_sync(t, p) for t, _, _, p in packets)
            if s and s.file_type == "media"]


def test_companion_media_is_not_synced_as_the_show(fppd, audio):
    """A media entry with a companion on slot 2 plays on a MultiSync master;
    every media packet the master sends names the entry's own file, never
    the companion's.

    Regression: 7f433c79e. Every slot's GStreamerOutput sent media syncs, so
    the companion broadcast itself as the master's media, its position
    alternating with the song's, and remotes that have no companion support
    switched their media to it."""
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 20)
    write_tone_wav(os.path.join(fppd.media, "music", "Comp.wav"), 20, freq=600)
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav",
        "extraMediaName": "Comp.wav", "extraMediaSlot": 2}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        fppd.wait_for(lambda: (slot_status(fppd, 2) or {}).get("status") == "playing",
                      timeout=10, what="the companion to start")
        time.sleep(4)
        syncs = media_syncs(cap.snapshot())
    fppd.command("Stop Now")
    assert any(s.action == "sync" for s in syncs), "precondition: no media syncs sent at all"
    names = sorted({s.filename for s in syncs})
    assert names == ["Song.wav"], f"media packets named {names}"


def test_media_stop_goes_out_before_the_teardown(fppd, audio):
    """A MultiSync master playing a media playlist is told Stop Now: the
    media stop packet leaves within 150 ms, ahead of the media's pipeline
    teardown (three rounds). With a second file playing on slot 2, Stop Now
    stops that too.

    Regression: 3a794f4eb. StopNow() stopped every stream slot, slot 1
    included, before the entry's own Stop(), which is what sends the media
    stop; so the packet waited out slot 1's whole teardown (its silence
    flush) and remotes stopped about half a second after the master."""
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 30)
    write_tone_wav(os.path.join(fppd.media, "music", "Bg.wav"), 30, freq=600)
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)

    def start_song():
        fppd.command("Start Playlist", "Song", "false", "false")
        fppd.wait_for(lambda: status(fppd).get("status_name") == "playing", what="the song")

    def stop_packet_after(cap, t0):
        fppd.wait_for(lambda: any(s.action == "stop" and s.time >= t0
                                  for s in media_syncs(cap.snapshot())),
                      timeout=5, what="the media stop packet")
        return min(s.time for s in media_syncs(cap.snapshot()) if s.action == "stop" and s.time >= t0)

    delays = []
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        for _ in range(3):
            start_song()
            time.sleep(2)
            t0 = time.monotonic()
            fppd.command("Stop Now", timeout=10)
            done = time.monotonic()
            delays.append((round((stop_packet_after(cap, t0) - t0) * 1000), round((done - t0) * 1000)))
            fppd.wait_for(lambda: status(fppd).get("status_name") == "idle", what="idle")
        start_song()
        fppd.command("Play Media", "Bg.wav", "1", "0", "2", timeout=10)
        fppd.wait_for(lambda: (slot_status(fppd, 2) or {}).get("status") == "playing",
                      timeout=10, what="slot 2 to play")
        fppd.command("Stop Now", timeout=10)
        fppd.wait_for(lambda: (slot_status(fppd, 2) or {}).get("status") != "playing",
                      timeout=5, what="slot 2 to stop with the playlist")
    # (ms to the stop packet, ms for Stop Now to return) per round
    assert all(d[0] <= 150 for d in delays), f"media stop packet late: {delays}"



def test_the_next_media_is_announced_before_it_opens(fppd, audio):
    """A MultiSync master playing one song after another tells its remotes
    which file comes next (a prepare packet) about a second before it opens
    it, so a remote can have its media -- a video, for a song -- ready.

    Fixed by 31dc99c09 (SYNC_PKT_PREPARE)."""
    write_tone_wav(os.path.join(fppd.media, "music", "First.wav"), 4)
    write_tone_wav(os.path.join(fppd.media, "music", "Second.wav"), 3, freq=600)
    fppd.write("playlists/Two.json", playlist("Two", [
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "First.wav"},
        {"type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Second.wav"}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Two", "false", "false")
        fppd.wait_for(lambda: any(s.action == "open" and s.filename == "Second.wav"
                                  for s in media_syncs(cap.snapshot())),
                      timeout=15, what="the master to open Second.wav")
        syncs = media_syncs(cap.snapshot())
    fppd.command("Stop Now")
    prepares = [s.time for s in syncs if s.action == "prepare" and s.filename == "Second.wav"]
    opened = min(s.time for s in syncs if s.action == "open" and s.filename == "Second.wav")
    assert prepares, f"no prepare packet for Second.wav: {[(s.action, s.filename) for s in syncs if s.action != 'sync']}"
    lead = opened - prepares[0]
    assert 0.5 <= lead <= 3, f"the prepare packet went out {lead:.2f} s before the open"


def test_a_songs_sequence_is_opened_on_the_remotes_ahead_of_its_start(fppd, audio):
    """A show's first sequence+media song: the master holds its sequence
    until the song's sound is audible, and only then opens it here, but its
    remotes, with nothing running either, are sent the open as the song
    starts, so they read the sequence ahead of its start rather than at it.

    Fixed by 463c8cae5. Before it the open went to the remotes together
    with the start."""
    from fseq import unique_frames, write_fseq
    write_fseq(os.path.join(fppd.media, "sequences", "S.fseq"), unique_frames(200, 30), step_ms=25)
    write_tone_wav(os.path.join(fppd.media, "music", "S.wav"), 5)
    fppd.write("playlists/Song.json", playlist("Song", [
        {"type": "both", "enabled": 1, "playOnce": 0, "sequenceName": "S.fseq", "mediaName": "S.wav"}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        fppd.wait_for(lambda: any(s.action == "start" and s.file_type == "fseq"
                                  for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s),
                      timeout=15, what="the master to start S.fseq")
        syncs = [s for s in (parse_sync(t, p) for t, _, _, p in cap.snapshot()) if s and s.file_type == "fseq"]
    fppd.command("Stop Now")
    opened = min(s.time for s in syncs if s.action == "open")
    started = min(s.time for s in syncs if s.action == "start")
    lead = started - opened
    print(f"sequence open {lead * 1000:.0f} ms before its start", flush=True)
    assert lead >= 0.05, f"the remotes were sent the sequence's open {lead * 1000:.0f} ms before its start"


def test_resuming_a_song_starts_it_again_on_the_remotes(fppd, audio):
    """A playlist plays a song on a MultiSync master: remotes are told to
    start it. Then it is paused and resumed: they are told to stop the song
    at the pause and to start it again at the resume, and the position they
    get next carries on from the pause."""
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), 30)
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": "media", "enabled": 1, "playOnce": 0, "mediaName": "Song.wav"}]))
    fppd.settings(MultiSyncEnabled="1", MultiSyncRemotes=REMOTE)

    def sent(cap, action, since):
        return [s for s in media_syncs(cap.snapshot()) if s.action == action and s.time >= since]

    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start()
        fppd.command("Start Playlist", "Song", "false", "false")
        fppd.wait_for(lambda: any(s.seconds >= 3 for s in sent(cap, "sync", 0)), timeout=15,
                      what="the song to play for 3 s")
        first = sent(cap, "start", 0)
        paused = time.monotonic()
        fppd.command("Pause Playlist")
        fppd.wait_for(lambda: sent(cap, "stop", paused), timeout=5, what="the media stop at the pause")
        time.sleep(1)
        resumed = time.monotonic()
        fppd.command("Resume Playlist")
        fppd.wait_for(lambda: sent(cap, "sync", resumed), timeout=10, what="a media sync after the resume")
        starts, syncs = sent(cap, "start", resumed), sent(cap, "sync", resumed)
    fppd.command("Stop Now")
    assert [s.filename for s in first] == ["Song.wav"], f"media starts sent as the song began: {first}"
    assert [s.filename for s in starts] == ["Song.wav"], f"media starts sent at the resume: {starts}"
    assert starts[0].time <= syncs[0].time, "the remotes were told a position before the start"
    assert 2.5 <= syncs[0].seconds <= 6, f"the song resumed at {syncs[0].seconds:.1f} s on the remotes"
