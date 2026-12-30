"""What the sound-reactive WLED effects, and the audio sync other WLED devices
listen to, make of real sound: which band a tone lights, how loud it looks,
and what is left when it stops.

The effect watched is GEQ on a 16x5 matrix (test_wled_audio_sync says why it
is exact): column x is band x of 16 and its height the band's strength. The
sound is a file fppd plays into the `audio` fixture's null sink.
"""

import array
import math
import os
import socket
import statistics
import struct
import threading
import time
import wave

from ddp import DdpReceiver
from test_overlays import effect, matrix, setup, stop_effects
from test_wled_audio_sync import (CHANNELS, H, PEER, PORT, SILENT, STAIRS, REVERSED, W, Stream,
                                  bands, bars, frames_since, packet, show, start_geq,
                                  udp_socket, wait_frame)

RATE = 48000
SEND_PORT = 21991


def write_tones(path, parts):
    """A 48 kHz mono 16-bit file of `parts`, each (seconds, frequency,
    amplitude), one after the other."""
    pcm = array.array("h")
    for seconds, freq, amplitude in parts:
        n = int(seconds * RATE)
        if amplitude:
            step, scale = 2 * math.pi * freq / RATE, amplitude * 32767
            pcm.extend(int(scale * math.sin(step * i)) for i in range(n))
        else:
            pcm.extend([0] * n)
    if array.array("h", [1]).tobytes() != b"\x01\x00":
        pcm.byteswap()
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm.tobytes())


def play(fppd, parts):
    write_tones(os.path.join(fppd.media, "music", "Tones.wav"), parts)
    fppd.command("Play Media", "Tones.wav", "1", "0", "1")


def heights(frame):
    """The height of each column of a GEQ frame."""
    return [sum(1 for y in range(H) if any(frame[(y * W + x) * 3:(y * W + x) * 3 + 3]))
            for x in range(W)]


class SentPackets:
    """The audio-sync packets fppd sends, as dicts with their arrival time."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", SEND_PORT))
        self.sock.settimeout(0.2)
        self.got = []
        self.running = True
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        while self.running:
            try:
                pkt = self.sock.recv(1024)
            except socket.timeout:
                continue
            except OSError:
                break
            assert len(pkt) == 44 and pkt[:6] == b"00002\0", pkt
            raw, smooth, beat, _, fft, _, magnitude, major = struct.unpack("<ffBB16sHff", pkt[8:])
            self.got.append({"t": time.monotonic(), "raw": raw, "smooth": smooth, "beat": beat,
                             "fft": list(fft), "magnitude": magnitude, "major": major})

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.running = False
        self.thread.join()
        self.sock.close()


# A tone in the middle of each band from 8 up; below, a band is narrower than
# the 47 Hz the analysis can tell apart. The bands are 8 semitones wide, and
# the last ends at 13.3 kHz.
TONES = {8: 430, 9: 660, 10: 1050, 11: 1670, 12: 2650, 13: 4200, 14: 6650, 15: 10600}


def tallest(frame):
    """The one column taller than every other, or None."""
    h = heights(frame)
    top = max(h)
    return h.index(top) if top and h.count(top) == 1 else None


def runs(values, least):
    """`values` with each stretch of the same one given once, and stretches
    shorter than `least` left out."""
    out, last, n = [], object(), 0
    for v in list(values) + [object()]:
        if v == last:
            n += 1
            continue
        if n >= least and (not out or out[-1] != last):
            out.append(last)
        last, n = v, 1
    return out


def test_each_tone_lights_its_own_band(fppd, audio):
    """A tone lights the band its pitch is in above every other, so a rising
    scale walks across the matrix, left to right, one column at a time; in the
    silence between two tones, and after the last, nothing is left lit.

    Coverage, not a red check: working the bands out for half the sample rate,
    or keeping the largest value a band has had, fails it."""
    parts = [(2, 0, 0)]
    for freq in TONES.values():
        parts += [(1.5, freq, 0.2), (1, 0, 0)]
    setup(fppd, [matrix("M", width=W, height=H)], channels=CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_geq(fppd)
        play(fppd, parts)
        wait_frame(fppd, rx, bars(SILENT), "the silence the file begins with")
        since = time.monotonic()
        time.sleep(sum(p[0] for p in parts) - 1.5)
        frames = frames_since(rx, since)
    seen = runs(("dark" if not any(f) else tallest(f) for f in frames), 5)
    walk = ["dark"]
    for band in TONES:
        walk += [band, "dark"]
    assert [s for s in seen if s is not None][:len(walk)] == walk, seen


def test_a_louder_tone_stands_higher(fppd, audio):
    """The same tone at different loudness gives a column of a different
    height, row for row what WLED's scale makes of it, and a faint one gives
    none. Going back to a quieter one brings the column down again: the height
    follows the sound, not the loudest so far.

    Coverage, not a red check: a scale half as steep, or keeping the largest
    value a band has had, fails it."""
    # A band's value is 120 * log10(512 * amplitude) for a pitch exactly on
    # one of the analysis' steps, and a row is 51 of it: these are the middles
    # of the rows.
    def amplitude(rows):
        return 10 ** ((51 * rows + 25) / 120) / 512

    rows = [1, 3, 5, 2, 4, 1]
    parts = [(2, 0, 0), (1.5, 22 * RATE / 1024, 0.001)]
    parts += [(1.5, 22 * RATE / 1024, min(0.95, amplitude(r))) for r in rows]
    setup(fppd, [matrix("M", width=W, height=H)], channels=CHANNELS)
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_geq(fppd)
        play(fppd, parts + [(4, 0, 0)])
        wait_frame(fppd, rx, bars(SILENT), "the silence the file begins with")
        since = time.monotonic()
        time.sleep(sum(p[0] for p in parts) + 1)
        got = runs((heights(f)[10] for f in frames_since(rx, since)), 15)
    assert got == [0, *rows, 0], got


def test_the_sound_sent_to_other_wled_devices_is_the_sound_played(fppd, audio):
    """What fppd sends other WLED devices (WLEDAudioSyncMode=send): silence is
    all zeroes; a drum-like tone every second gives one beat each, its
    loudness, and its pitch to within the 47 Hz the analysis can tell apart;
    in the silence after each the loudness falls to nothing and the beat mark
    goes. Stopping the media in the middle of a tone ends the packets, so a
    receiver isn't held on the last of it.

    Coverage, not a red check: leaving the beat mark up, or sending the last
    sound on after the media stops, fails it."""
    beats, amplitude, pitch = 5, 0.8, 1050
    fppd.settings(WLEDAudioSyncMode="send", WLEDAudioSyncDest="127.0.0.1",
                  WLEDAudioSyncPort=str(SEND_PORT))
    with SentPackets() as sent:
        fppd.start()
        play(fppd, [(2, 0, 0)] + [(0.3, pitch, amplitude), (0.9, 0, 0)] * beats
             + [(20, pitch, amplitude)])
        # The long tone at the end: loud for a whole second.
        fppd.wait_for(lambda: sum(p["raw"] > 100 for p in sent.got if p["t"] > time.monotonic() - 1)
                      > 20 and min(p["raw"] for p in sent.got if p["t"] > time.monotonic() - 1) > 100,
                      timeout=30, interval=0.05, what="the long tone at the end")
        fppd.command("Stop Media", "Tones.wav")
        time.sleep(1.5)
        since = time.monotonic()
        time.sleep(1)
        late = [p for p in sent.got if p["t"] > since]
        got = list(sent.got)
    assert not late, f"{len(late)} packets in the second after the media stopped"

    first = next(i for i, p in enumerate(got) if p["raw"] > 100)
    quiet = got[:first - 5]
    assert len(quiet) > 20, f"only {len(quiet)} packets before the first beat"
    assert all(p["raw"] == 0 and p["smooth"] == 0 and not p["beat"] and not any(p["fft"])
               for p in quiet), quiet[-1]

    marks = [p["t"] for p in got if p["beat"]]
    groups = [[marks[0]]]
    for t in marks[1:]:
        if t - groups[-1][-1] > 0.3:
            groups.append([])
        groups[-1].append(t)
    assert len(groups) == beats + 1, f"{len(groups)} beats: {[g[0] - marks[0] for g in groups]}"
    assert max(g[-1] - g[0] for g in groups) < 0.3, "a beat mark stayed up"

    tail = got[-20:]
    loud = statistics.median(p["raw"] for p in tail)
    assert abs(loud - amplitude * 255) < 12, f"loudness {loud}, not {amplitude * 255}"
    assert abs(statistics.median(p["smooth"] for p in tail) - loud) < 5
    major = statistics.median(p["major"] for p in tail)
    assert abs(major - pitch) < 50, f"pitch {major}, not {pitch}"
    # The 0.9 s after a beat, before the next: the smoothed loudness has died.
    for g in groups[1:]:
        before = [p for p in got if p["t"] < g[0] and p["raw"] == 0][-1]
        assert before["smooth"] < 1 and not any(before["fft"]), before


def test_a_second_sender_leaves_nothing_behind(fppd):
    """Two WLED devices sending at once: each frame is one's or the other's,
    whole, never half of each, and when one stops, within a second only the
    other's is drawn. The packets of a sender that repeats its last one (its
    program hung) go on being drawn, and the effect lets go of them when they
    end.

    WLED has no way to pick a sender either: the last packet wins.

    Coverage, not a red check: never letting the last packet expire, or
    keeping the largest of each band, fails it."""
    setup(fppd, [matrix("M", width=W, height=H)], channels=CHANNELS)
    fppd.settings(WLEDAudioSyncMode="receive")
    with DdpReceiver(CHANNELS) as rx:
        fppd.start()
        start_geq(fppd)
        one, two = udp_socket(PEER), udp_socket("127.0.0.3")
        a, b = (one, packet(bands(STAIRS)), PORT), (two, packet(bands(REVERSED)), PORT)
        try:
            with Stream() as stream:
                stream.send = [a]
                wait_frame(fppd, rx, bars(STAIRS), "the first sender's bars")
                since = time.monotonic()
                stream.send = [b, a]
                time.sleep(2)
                stream.send = [a, b]
                time.sleep(2)
                seen = set(frames_since(rx, since))
                assert bars(REVERSED) in seen, "the second sender was never drawn"
                other = seen - {bars(STAIRS), bars(REVERSED)}
                assert not other, "a frame of neither sender:\n" + show(other.pop())
                for left, frame in ((a, bars(STAIRS)), (b, bars(REVERSED))):
                    stream.send = [left]
                    time.sleep(1)
                    since = time.monotonic()
                    time.sleep(1)
                    assert set(frames_since(rx, since)) == {frame}, "the other sender is still drawn"
                stream.send = []
                fppd.wait_for(lambda: rx.last() != bars(REVERSED), timeout=5, interval=0.05,
                              what="the effect to let go of the last packet")
        finally:
            one.close()
            two.close()
        stop_effects(fppd, "M")


def test_every_sound_reactive_effect_lights_with_the_sound_and_goes_dark_after(fppd):
    """Each of FPP's sound-reactive effects (the ones with a note in their
    name), over a black background: in silence it is dark, beats light it, and
    in the silence after them it goes dark again, however slowly it fades.
    Akemi and Funky Plank always draw something: they get brighter, and go
    back to what they were.

    The sound comes in audio sync packets. Four effects at a time, each on a
    matrix of its own.

    Coverage, not a red check: an effect given the last sound for ever, or
    none, fails it."""
    side, at_once = 16, 4
    size = side * side * 3
    setup(fppd, [matrix(f"M{i}", start=1 + i * size, width=side, height=side)
                 for i in range(at_once)], channels=size * at_once)
    fppd.settings(WLEDAudioSyncMode="receive")
    sock = udp_socket(PEER)
    silence = (sock, packet([0] * 16, 0, 0, 0, 0.001, 1.0), PORT)
    beat = (sock, packet([255, 200] * 8, 200, 220, 1, 4000, 900.0), PORT)
    between = (sock, packet([20, 90] * 8, 60, 40, 0, 1000, 300.0), PORT)

    with DdpReceiver(size * at_once) as rx, Stream() as stream:
        def light(frame):
            return [sum(frame[i * size:(i + 1) * size]) for i in range(at_once)]

        def recent(seconds):
            """The most light each matrix gave in the next `seconds`."""
            since = time.monotonic()
            time.sleep(seconds)
            return [max(v) for v in zip(*(light(f) for f in frames_since(rx, since)))]

        stream.send = [silence]
        fppd.start()
        names = [n for n in fppd.get("/overlays/effects") if "\u266a" in n]
        assert len(names) >= 28, names
        always = {n for n in names if n.endswith((" Akemi", " Funky Plank"))}
        assert len(always) == 2, names
        wrong = []
        for i in range(0, len(names), at_once):
            batch = names[i:i + at_once]
            for m, name in enumerate(batch):
                effect(fppd, f"M{m}", name, color2="#000000", palette="Rainbow")
            # Each effect starts with a fade, and some let go of it slowly.
            try:
                fppd.wait_for(lambda: not any(q for q, n in zip(recent(0.5), batch) if n not in always),
                              timeout=20, interval=0.1, what="the effects to be dark")
            except TimeoutError:
                pass            # said below, with its name
            time.sleep(1)
            quiet = recent(0.5)
            loudest = [0] * at_once
            for _ in range(8):
                stream.send = [beat]
                loudest = [max(v) for v in zip(loudest, recent(0.1))]
                stream.send = [between]
                loudest = [max(v) for v in zip(loudest, recent(0.15))]
            stream.send = [silence]
            # Within a hundredth of the light the sound added.
            limit = [q * 1.02 + (l - q) / 100 for q, l in zip(quiet, loudest)]
            try:
                fppd.wait_for(lambda: all(a <= b for a, b in zip(recent(0.3), limit)), timeout=40,
                              interval=0.1, what="the light to go")
                left = [0] * at_once
            except TimeoutError:
                left = [max(0, a - b) for a, b in zip(recent(0.3), limit)]
            for name, q, l, more in zip(batch, quiet, loudest, left):
                if q and name not in always:
                    wrong.append(f"{name} was lit in silence ({q})")
                if l < q + 300:
                    wrong.append(f"{name} did not light with the sound ({q} then {l})")
                if more:
                    wrong.append(f"{name} stayed lit after the sound (by {more:.0f} of {l})")
            for m in range(at_once):
                stop_effects(fppd, f"M{m}")
        assert not wrong, "\n".join(wrong)
    sock.close()
