"""A song whose sound card never starts: an HDMI output with no display, a
card that was unplugged. The song still has to keep the show's time. The card
is one FPP's PipeWire conf names and fakesys.c shows as closed; the stream
itself plays into the audio fixture's null sink."""

import os
import time

import shims
from audio import write_tone_wav
from capture import UdpCapture
from fseq import unique_frames, write_fseq
from multisync import PORT, parse_sync
from show import CHANNELS, ddp_output, playlist
from test_audio_backends import add_sink

REMOTE = "127.0.0.2"
SINK = "fpp_alsa_fpptests"
CONF = "/etc/pipewire/pipewire.conf.d"


def closed_card(root):
    """A /proc/asound with one card that isn't playing, and the conf that
    says SINK is that card's: FAKESYS for fppd."""
    files = {"asound/cards": " 7 [fpptests       ]: fpp-tests - fpp-tests\n",
             "asound/card7/pcm0p/sub0/status": "closed\n",
             "asound/card7/pcm0p/sub0/hw_params": "closed\n",
             "conf/95-fpp-alsa-sink.conf":
                 'context.objects = [\n  { factory = adapter\n    args = { node.name = "' + SINK + '"\n'
                 '             api.alsa.path = "hw:fpptests" }\n  }\n]\n'}
    for name, text in files.items():
        path = os.path.join(root, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
    return f"/proc/asound={root}/asound:{CONF}={root}/conf"


def test_a_song_whose_card_never_starts_keeps_the_shows_time(fppd, audio):
    """Once FPP has given up on the card (8 s), the song's reported position
    and the media sync the remotes get run on to its end, and the sequence keeps
    its speed.

    Regression: 10adbf734. The position was held at the start until
    the card played, which it never did: 0 for the rest of the song in the
    status, no media sync to the remotes, and the sequence slowed by a quarter
    to wait for it.
    """
    secs = 18
    add_sink(audio, SINK, ["FL", "FR"])
    write_fseq(os.path.join(fppd.media, "sequences", "Song.fseq"), unique_frames(secs * 20, CHANNELS))
    write_tone_wav(os.path.join(fppd.media, "music", "Song.wav"), secs)
    fppd.write("playlists/Song.json", playlist("Song", [{
        "type": "both", "enabled": 1, "playOnce": 0,
        "sequenceName": "Song.fseq", "mediaName": "Song.wav"}]))
    fppd.write("config/co-universes.json", ddp_output(CHANNELS))
    fppd.settings(PipeWireSinkName=SINK, MultiSyncEnabled="1", MultiSyncRemotes=REMOTE,
                  LogLevel_MediaOut="debug")
    env = {"FAKESYS": closed_card(os.path.join(fppd.media, "tmp", "deadcard"))}
    with UdpCapture(PORT, REMOTE) as cap:
        fppd.start(preload=[shims.build("fakesys.c")], extra_env=env)
        fppd.command("Start Playlist", "Song", "false", "false", timeout=20)
        fppd.wait_for(lambda: "giving up" in fppd.log(), timeout=20, what="fppd to give up on the card")
        time.sleep(1)
        gave_up = time.monotonic()
        seen = []
        while time.monotonic() < gave_up + 5:
            st = fppd.get("/fppd/status")
            seen.append((time.monotonic() - gave_up, st.get("milliseconds_elapsed", 0) / 1000))
            time.sleep(0.25)
        fppd.command("Stop Now")
        sent = [parse_sync(t, p) for t, _, _, p in cap.snapshot()]
    frames = [m.frame for m in sent if m and m.file_type == "fseq" and m.action == "sync"
              and gave_up <= m.time < gave_up + 5]
    media = [m.seconds for m in sent if m and m.file_type == "media" and m.action == "sync"
             and gave_up <= m.time < gave_up + 5]
    print("position:", [(round(t, 2), p) for t, p in seen])
    print("sent to the remotes:", [round(m, 2) for m in media])
    assert seen[0][1] > 2, f"the song was at {seen[0][1]} s, 9 s after it started"
    moved = seen[-1][1] - seen[0][1]
    assert abs(moved - (seen[-1][0] - seen[0][0])) < 0.7, f"the song moved {moved:.1f} s in 5 s: {seen}"
    assert media and media[-1] - media[0] > 3, f"the remotes were sent positions {media}"
    assert len(frames) > 5, f"the remotes were sent frames {frames}"
    assert 80 < frames[-1] - frames[0] <= 100, f"the sequence sent frames {frames} in 5 s, at 20 fps"
    assert "cannot catch up" not in fppd.log()
