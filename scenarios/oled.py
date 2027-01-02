"""fppoled with a display a test can read: a fake SSD1306 on the I2C bus
(fakessd1306.c) and a decoder for the frames it records.

fppoled draws text in the built-in 5x7 font, six pixels a character, and
the status page puts its lines on 8-pixel rows, so a line of text is one
GDDRAM page and a character is five of its bytes: `Frame.lines()` reads
them back with the font table from the tree under test's SSD1306_OLED.c.
"""

import contextlib
import glob
import http.server
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import threading
import time

import pytest

import shims
from fppd import sanitizer_runtime

MEDIA = "/home/fpp/media"  # fppoled's pages hardcode it


def in_container():
    """run.sh's container, whose image carries FPP's container marker. There
    fppoled's GPIO pins are files in /tmp (FPP's TmpFileGPIO), and its display
    is on /dev/i2c-0."""
    return os.path.exists("/etc/fpp/container")


def font(tree):
    """The 5x7 font of the tree under test, as {five column bytes: char}."""
    src = open(os.path.join(tree, "src", "oled", "SSD1306_OLED.c")).read()
    body = src.split("ssd1306_font5x7[] = {", 1)[1].split("};", 1)[0]
    body = re.sub(r"//[^\n]*|/\*.*?\*/", "", body, flags=re.S)
    data = [int(t, 16) for t in re.findall(r"0x[0-9A-Fa-f]{2}", body)]
    glyphs = {}
    for c in range(32, 127):
        g = bytes(data[c * 5:c * 5 + 5])
        glyphs.setdefault(g, chr(c))
    return glyphs


class Frame:
    def __init__(self, ms, data, glyphs):
        self.ms = ms
        self.data = data
        self.glyphs = glyphs
        self.height = len(data) // 128 * 8

    def turned(self):
        """The frame as seen on a panel mounted upside down."""
        return Frame(self.ms, bytes(int(f"{b:08b}"[::-1], 2) for b in reversed(self.data)), self.glyphs)

    def pixel(self, x, y):
        return (self.data[(y // 8) * 128 + x] >> (y % 8)) & 1

    def page(self, p):
        return self.data[p * 128:(p + 1) * 128]

    def row(self, y):
        """Rows y..y+7 as 128 column bytes, bit 0 on top, the way a
        character's font bytes are laid out."""
        if y % 8 == 0:
            return self.page(y // 8)
        return bytes(sum(self.pixel(x, y + j) << j for j in range(8) if y + j < self.height)
                     for x in range(128))

    def line(self, p):
        """The text on page p (rows 8p..8p+7)."""
        return self.text_at(8 * p)

    def text_at(self, y, left=0):
        """The text whose top is row y, from column `left` on, read at
        whichever of the six character alignments reads the most characters."""
        # a line whose bottom is off the panel lacks its descenders
        return self._text(bytes(left) + self.row(y)[left:], 0xFF >> max(0, y + 8 - self.height))

    def _text(self, row, seen=0xFF, right=128):
        """The text in 128 column bytes, of whose bits only `seen` tell. A
        character `right` cuts through is left out."""
        glyphs = self.glyphs if seen == 0xFF else {bytes(b & seen for b in g): c for g, c in self.glyphs.items()}
        blank = bytes(5)
        best, score = "", -1
        for off in range(6):
            out, good = [], 0
            for x in range(off, right - 4, 6):
                cell = row[x:x + 5]
                if cell == blank:
                    out.append(" ")
                elif cell in glyphs:
                    out.append(glyphs[cell])
                    good += 1
                else:
                    out.append("?")
                    good -= 1
            if good > score:
                best, score = "".join(out).strip(), good
        return best

    def lines(self):
        return [self.line(p) for p in range(self.height // 8)]

    # A menu draws its selected item, and a page its title, dark on a lit bar
    # 8 pixels high: the bar runs from the first column lit from top to
    # bottom (no character has one) to the last. Both of these leave out the
    # frame's border (columns 0 and 127) and what is right of `right`, where
    # a menu has its scroll arrows.

    def _bar(self, y, right):
        row = self.row(y)
        full = [x for x in range(1, right) if row[x] == 0xFF]
        bar = range(full[0], full[-1] + 1) if full else range(0)
        # on a 32-row panel the last row's text has the frame's bottom edge
        # through its descenders, and a bar there starts at column 4
        seen = 0x7F if row[2] == 0x80 else 0xFF
        if seen == 0x7F and row[4] != 0xFF:
            bar = range(0)
        return row, bar, seen

    def plain(self, y, right=127):
        """The text drawn lit on dark in the row whose top is y."""
        row, bar, seen = self._bar(y, right)
        return self._text(bytes(b & seen if 0 < x < right and x not in bar else 0
                                for x, b in enumerate(row)), seen, right)

    def barred(self, y, right=127):
        """The text drawn dark on a lit bar in the row whose top is y."""
        row, bar, _ = self._bar(y, right)
        return self._text(bytes(b ^ 0xFF if x in bar else 0 for x, b in enumerate(row)), right=right)

    @property
    def title(self):
        return self.barred(0)

    def menu(self, rows=range(12, 60, 10)):
        """A menu page's visible items, top to bottom, as drawn (128x64
        single colour: an item every 10 rows from 12), without what is right
        of column 114, where the scroll arrows go: 18 characters at most."""
        return [self.plain(y, 115) or self.barred(y, 115) for y in rows]

    def selected(self, rows=range(12, 60, 10)):
        """The menu's or the prompt's selected item ("" if none is)."""
        return next((t for t in (self.barred(y, 115) for y in rows) if t), "")

    def text(self):
        return "\n".join(self.lines())


class Fppoled:
    """One fppoled run against the fake display. The settings (LEDDisplayType
    1, a plain 128x64 SSD1306) are the caller's to write, in fppoled's
    /home/fpp/media."""

    def __init__(self, tree, workdir):
        self.tree = tree
        self.out = os.path.join(workdir, "oled-frames.txt")
        self.stream_out = os.path.join(workdir, "oled-stream.txt")
        self.glyphs = font(tree)
        self.proc = None
        self.output = []
        self.workdir = workdir
        self._forget()

    def _forget(self):
        self._rows, self._read_to, self._frames = [], 0, []

    def start(self, preload=(), extra_env=None, ssd1306=True):
        """`ssd1306`: whether the bus has the fake SSD1306 on it."""
        self._forget()
        for f in (self.out, self.stream_out):
            if os.path.exists(f):
                os.remove(f)
        src = os.path.join(self.tree, "src")
        env = dict(os.environ, LD_LIBRARY_PATH=src, FAKESSD1306_OUT=self.out,
                   FAKESSD1306_STREAM=self.stream_out)
        # an ASan or TSan build's runtime has to come first, and to stay out of
        # what fppoled runs (as for fppd: see fppd.py's start())
        runtime = sanitizer_runtime(os.path.join(src, "fppoled"))
        after = [shims.build("noinherit.c", libs=())] if runtime else []
        env["LD_PRELOAD"] = " ".join([*runtime, *([shims.build("fakessd1306.c")] if ssd1306 else []),
                                      *preload, *after])
        # (the allocator option is for libfaketime, whose setup and the
        # sanitizer's allocator otherwise wait on each other and fppoled hangs
        # before it draws anything: see fppd.py's start())
        env["ASAN_OPTIONS"] = ("detect_leaks=0:verify_asan_link_order=0:"
                               "allocator_release_to_os_interval_ms=-1:"
                               f"log_path={self.workdir}/oled-asan")
        supp = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sanitizers", "tsan.supp")
        env["TSAN_OPTIONS"] = ("allocator_release_to_os_interval_ms=-1:"
                               f"log_path={self.workdir}/oled-tsan:"
                               f"suppressions={os.path.normpath(supp)}")
        if extra_env:
            env.update(extra_env)
        self.started = time.monotonic()
        self.proc = subprocess.Popen([os.path.join(src, "fppoled")], stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, env=env,
                                     start_new_session=True)
        threading.Thread(target=lambda: self.output.extend(self.proc.stdout), daemon=True).start()

    def records(self):
        """The shim's lines so far, split; each call reads only what is new."""
        try:
            with open(self.out) as f:
                f.seek(self._read_to)
                new = f.read()
        except FileNotFoundError:
            return self._rows
        new = new[:new.rfind("\n") + 1]
        self._read_to += len(new)
        for r in (l.split() for l in new.splitlines()):
            self._rows.append(r)
            if r[0] == "F" and len(r) == 3 and len(r[2]) == 2048:
                self._frames.append(Frame(int(r[1]), bytes.fromhex(r[2]), self.glyphs))
        return self._rows

    def frames(self):
        self.records()
        return list(self._frames)

    def stream(self):
        """Every write to the panel, in order: [("cmd"|"data", bytes)]."""
        try:
            with open(self.stream_out) as f:
                rows = [l.split() for l in f if l.endswith("\n")]
        except FileNotFoundError:
            return []
        return [("data" if int(r[1], 16) & 0x40 else "cmd", bytes.fromhex(r[2] if len(r) > 2 else ""))
                for r in rows if r[0] == "W"]

    def shown(self, pages=8):
        """What the panel's memory holds now, as a Frame `pages` high: for a
        panel that isn't the plain 128x64 the shim records frames of."""
        got, _ = decode_stream(self.stream())
        return Frame(0, b"".join(bytes(got.get(p, bytes(128))[:128]) for p in range(pages)), self.glyphs)

    def commands(self):
        return [(int(r[1]), r[2]) for r in self.records() if r[0] == "C"]

    def wait_for(self, predicate, timeout=20, what="the display"):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            frames = self.frames()
            last = frames[-1].text() if frames else None
            for f in reversed(frames):
                if predicate(f):
                    return f
            if self.proc.poll() is not None:
                raise AssertionError(f"fppoled exited {self.proc.returncode} waiting for {what}\n"
                                     f"{self.log()}")
            time.sleep(0.2)
        raise AssertionError(f"timed out after {timeout}s waiting for {what}; last frame:\n{last}\n"
                             f"{self.log()}")

    def stop(self, timeout=10):
        """SIGTERM fppoled; returns its exit status (None if it had to be
        killed)."""
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
                return None
        return self.proc.returncode

    def log(self):
        return "".join(self.output)[-3000:]

    def sanitizer_reports(self):
        return [open(os.path.join(self.workdir, n), errors="replace").read()
                for n in sorted(os.listdir(self.workdir)) if n.startswith(("oled-asan.", "oled-tsan."))]


def decode_stream(ops):
    """What a page-addressed controller holds after `ops` (Fppoled.stream()):
    {page: bytearray(columns)}, following 0xB0+n page selects and 0x22
    page windows, and how many data bytes each refresh sent.

    A refresh is the run of data between two runs of commands; the SH1107
    and SH1106 interleave a page select with every page, so for them the
    count is per page and `refreshes` stays one entry a page."""
    pages, per_page = {}, []
    page, page_end, col, window = 0, 7, 0, False
    sent = 0
    # fppoled sends a command and its arguments as a transaction each
    joined = []
    for kind, b in ops:
        if kind == "cmd" and joined and joined[-1][0] == "cmd":
            joined[-1][1].extend(b)
        else:
            joined.append((kind, bytearray(b)))
    for kind, b in joined:
        if kind == "cmd":
            i = 0
            while i < len(b):
                c = b[i]
                if 0xB0 <= c <= 0xBF:
                    page, col, window = c & 0x0F, 0, False
                elif c == 0x22 and i + 2 < len(b):
                    page, page_end, col, window = b[i + 1] & 0x0F, b[i + 2] & 0x0F, 0, True
                    i += 2
                elif c == 0x21 and i + 2 < len(b):
                    col = b[i + 1]
                    i += 2
                i += 1
            if sent:
                per_page.append(sent)
                sent = 0
        else:
            for x in b:
                pages.setdefault(page, bytearray(256))[col] = x
                sent += 1
                col += 1
                if col >= 128 and window:
                    col, page = 0, (page + 1 if page < page_end else 0)
                elif col >= 256:
                    col = 0
    if sent:
        per_page.append(sent)
    return pages, per_page


# ---- a box around it ------------------------------------------------------------

def media_is_an_overlay():
    try:
        with open("/proc/self/mountinfo") as f:
            return any(l.split()[4] == MEDIA and " - overlay " in l for l in f)
    except OSError:
        return False


def need_sandbox():
    """Skip unless this is run.sh's container or run-local.sh's namespaces: what
    follows would otherwise change the machine itself (its addresses, its
    /sbin/reboot)."""
    if not (in_container() or media_is_an_overlay()):
        pytest.skip("only in run.sh's container or under run-local.sh")


class OledMedia:
    """Files in run-local.sh's overlay of /home/fpp/media for one fppoled
    run, put back as they were afterwards."""

    def __init__(self):
        self.saved = {}

    def put(self, rel, content):
        path = os.path.join(MEDIA, rel)
        if path not in self.saved:
            self.saved[path] = open(path, "rb").read() if os.path.exists(path) else None
        if content is None:
            if os.path.exists(path):
                os.remove(path)
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(content)

    def settings(self, **kv):
        path = os.path.join(MEDIA, "settings")
        lines = open(path).read().splitlines() if os.path.exists(path) else []
        lines = [l for l in lines if l.split("=")[0].strip() not in kv]
        lines += [f'{k} = "{v}"' for k, v in kv.items()]
        self.put("settings", "\n".join(lines) + "\n")

    def restore(self):
        for path, data in self.saved.items():
            if data is None:
                if os.path.exists(path):
                    os.remove(path)
            else:
                with open(path, "wb") as f:
                    f.write(data)


class AdcButtons:
    """OLED buttons that touch no GPIO line: a cape-inputs.json "ain" input
    (fppoled reads /sys/bus/iio/devices/iio:device0/in_voltage0_raw every
    poll and maps value ranges to actions), served from a file here by
    fakeadc.c. A press writes the action's value for a moment and then 0.

    Use .preload and .env when starting the screen."""

    RANGES = {"Enter": 1000, "Down": 2000, "Up": 3000, "Back": 4000,
              "Test": 5000, "Test Multisync": 6000}

    def __init__(self, oled_media, tmp_path, *actions):
        iio = tmp_path / "iio"
        iio.mkdir()
        self.raw = iio / "in_voltage0_raw"
        self.raw.write_text("0\n")
        oled_media.put("tmp/cape-inputs.json", json.dumps({"inputs": [{
            "mode": "ain", "input": 0,
            "actions": [{"action": a, "minValue": self.RANGES[a], "maxValue": self.RANGES[a] + 999}
                        for a in actions]}]}))
        self.preload = [shims.build("fakeadc.c")]
        self.env = {"FAKEADC_MAP": f"/sys/bus/iio/devices/iio:device0={iio}"}

    def press(self, action):
        # held for less than an action's 250 ms repeat interval, so one press
        # is one action; fppoled reads the input every 100 ms
        with open(self.raw, "w") as f:
            f.write(f"{self.RANGES[action] + 500}\n")
        time.sleep(0.2)
        with open(self.raw, "w") as f:
            f.write("0\n")
        time.sleep(0.5)

    def hold(self, action, until):
        """Holds the button until `until()` is true, and returns what it
        returned: a press that waits for its effect, not for a time. fppoled
        takes a button still held after 250 ms as another press."""
        with open(self.raw, "w") as f:
            f.write(f"{self.RANGES[action] + 500}\n")
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                got = until()
                if got:
                    return got
                time.sleep(0.01)
            return None
        finally:
            with open(self.raw, "w") as f:
                f.write("0\n")


class WebStandIn(list):
    """The (method, path, body) of each request a stand-in server got.
    `answers` gives a path the JSON to answer it with, in place of {}."""

    def __init__(self):
        super().__init__()
        self.answers = {}

    def commands(self):
        """The FPP commands posted to /api/command."""
        return [json.loads(b) for m, p, b in list(self) if (m, p) == ("POST", "/api/command")]


NO_ANSWER = object()  # as an answer: the connection is closed without one


@contextlib.contextmanager
def stand_in(port):
    seen = WebStandIn()

    class Handler(http.server.BaseHTTPRequestHandler):
        def handle_any(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n).decode() if n else ""
            seen.append((self.command, self.path, body))
            answer = seen.answers.get(self.path, {})
            if answer is NO_ANSWER:
                self.close_connection = True
                return
            answer = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(answer)))
            self.end_headers()
            self.wfile.write(answer)

        do_GET = do_POST = do_PUT = do_DELETE = handle_any

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield seen
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def web_stand_in():
    """A stand-in for the player's web server on 127.0.0.1:80, which is where
    fppoled sends its menu actions: records (method, path, body) of each
    request and answers 200 "{}", or what `answers` has for the path."""
    with stand_in(80) as seen:
        yield seen


@pytest.fixture
def fppd_stand_in():
    """The same for fppd's own HTTP server, which fppoled asks for what is
    playing, where a test needs a status the fppd under test can't be brought
    to quickly. say(...) sets the /fppd/status it answers."""
    with stand_in(32322) as seen:
        def say(mode="player", status="idle", sequence="", song="", elapsed="", remaining="",
                playlist="", **more):
            seen.answers["/fppd/status"] = {
                "mode_name": mode, "status_name": status, "current_sequence": sequence,
                "current_song": song, "time_elapsed": elapsed, "time_remaining": remaining,
                "current_playlist": {"playlist": playlist}, **more}
        seen.say = say
        say()
        yield seen


def fast_clock(rate):
    """(preload, environment) for an fppoled whose clocks and sleeps all run
    `rate` times as fast, for what it does after minutes. Its 250 ms limit on
    an answer from fppd shrinks with the rest."""
    libs = glob.glob("/usr/lib/*/faketime/libfaketimeMT.so.1")
    if not libs:
        pytest.skip("libfaketime is not installed (apt-get install faketime)")
    # Said outright, since the default differs: Debian's arm64 build leaves the
    # monotonic clock, which fppoled times by, at its own speed.
    return [libs[0]], {"FAKETIME": f"+0 x{rate}", "NO_FAKE_STAT": "1",
                       "FAKETIME_DONT_FAKE_MONOTONIC": "0"}


@contextlib.contextmanager
def media_home():
    """/home/fpp/media for fppoled: run-local.sh's overlay of the device's
    own, or, in run.sh's container, which has none, an empty one for the
    test. Skips anywhere else. Yields an OledMedia."""
    ours = False
    if not media_is_an_overlay():
        # Scenarios that mount their media there leave the mount point, empty,
        # in the container. Taking that for someone's media skipped every test
        # here that shared a nightly shard with one of them.
        if not in_container() or any(files for _, _, files in os.walk(MEDIA)):
            pytest.skip("/home/fpp/media is neither run-local.sh's overlay nor the test's to make")
        shutil.rmtree(MEDIA, ignore_errors=True)
        ours = True
        for d in ("config", "logs", "tmp"):
            os.makedirs(os.path.join(MEDIA, d))
    m = OledMedia()
    try:
        yield m
    finally:
        m.restore()
        if ours:
            shutil.rmtree(MEDIA)


@contextlib.contextmanager
def i2c_node():
    """A /dev/i2c-0 for fakessd1306.c to answer on, where there is none (the
    container; run-local.sh has the device's buses, as /dev/null)."""
    if not in_container() or os.path.exists("/dev/i2c-0"):
        yield
        return
    os.symlink("/dev/null", "/dev/i2c-0")
    try:
        yield
    finally:
        os.remove("/dev/i2c-0")


def _ip(*args):
    return subprocess.run(["ip", "-4", *args], check=True, capture_output=True, text=True).stdout


class Network:
    """The addresses the box has. The test starts with none but loopback's:
    the container's eth0 gives its address up for the test. Interfaces are
    dummies, but for the container's own eth0."""

    def __init__(self):
        self.made = []
        self.addrs = [l.split()[3] for l in _ip("-o", "addr", "show").splitlines()
                      if l.split()[1] == "eth0"]
        self.routes = [l.split() for l in _ip("route", "show", "default").splitlines()]
        self.had_eth0 = os.path.exists("/sys/class/net/eth0")
        if self.had_eth0:
            _ip("addr", "flush", "dev", "eth0")

    def add(self, name, address, gateway=None):
        """An interface with `address` ("198.51.100.7/24") and, if given, the
        default route through `gateway`."""
        if not os.path.exists(f"/sys/class/net/{name}"):
            _ip("link", "add", name, "type", "dummy")
            self.made.append(name)
        _ip("link", "set", name, "up")
        _ip("addr", "add", address, "dev", name)
        if gateway:
            _ip("route", "replace", "default", "via", gateway, "dev", name)

    def remove(self, name):
        _ip("link", "del", name)
        self.made.remove(name)

    def restore(self):
        for name in list(self.made):
            self.remove(name)
        if self.had_eth0:
            _ip("addr", "flush", "dev", "eth0")
            for a in self.addrs:
                _ip("addr", "add", a, "brd", "+", "dev", "eth0")
            for r in self.routes:
                _ip("route", "replace", *r)


@contextlib.contextmanager
def no_addresses():
    need_sandbox()
    n = Network()
    try:
        yield n
    finally:
        n.restore()


@pytest.fixture
def network():
    with no_addresses() as n:
        yield n


class Panel(Fppoled):
    """fppoled on a box of the test's own: a fresh settings file, no cape,
    buttons on a fake analog input (AdcButtons), and the fake display. Set
    `settings`, `media` files and `network` first, then boot()."""

    BUTTONS = ("Enter", "Down", "Up", "Back")

    def __init__(self, tree, tmp_path, media):
        super().__init__(tree, str(tmp_path))
        self.tmp_path = tmp_path
        self.media = media
        self.keys = None

    def boot(self, display=1, buttons=BUTTONS, preload=(), extra_env=None, ssd1306=True, **settings):
        """Starts fppoled with LEDDisplayType `display`."""
        self.media.put("settings", "".join(f'{k} = "{v}"\n' for k, v in
                                           dict(settings, LEDDisplayType=display).items()))
        env = {}
        if buttons:
            self.keys = AdcButtons(self.media, self.tmp_path, *buttons)
            preload = [*self.keys.preload, *preload]
            env.update(self.keys.env)
        env.update(extra_env or {})
        # fppoled takes its settings from the media directory this names, which
        # the last test's fppd may have left pointing at its own
        with open(os.path.join(self.tree, "www", "media_root.txt"), "w") as f:
            f.write(MEDIA)
        self.start(preload=preload, extra_env=env, ssd1306=ssd1306)

    def last(self):
        """The latest frame, or None."""
        self.records()
        return self._frames[-1] if self._frames else None

    def press(self, action, until, what=None):
        """Presses a button and waits for its effect: `until(frame)` true of
        the latest frame, which it returns."""
        def seen():
            f = self.last()
            return f if f and until(f) else None
        f = self.keys.hold(action, seen)
        if not f:
            last = self.last()
            shown = "\n".join(last.menu()) if last else None
            raise AssertionError(f"{action} did not bring {what or 'what it should'}; last frame:\n"
                                 f"{last and last.title}\n{shown}\n{self.log()}")
        return f

    def wait_until(self, predicate, timeout=10, what="it"):
        """Waits for something that isn't on the display."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            got = predicate()
            if got:
                return got
            time.sleep(0.05)
        raise AssertionError(f"timed out after {timeout}s waiting for {what}\n{self.log()}")

    def move_to(self, item, button="Down"):
        """Presses Down (or Up) until `item` is the selected one."""
        for _ in range(25):
            was = self.last().selected()
            if was == item:
                return
            self.press(button, lambda f: f.selected() not in ("", was), what=f"another item than {was}")
        raise AssertionError(f"no menu item {item!r}; last frame:\n" + "\n".join(self.last().menu()))

    def choose(self, item, until, what=None):
        """Moves to a menu item and presses Enter on it."""
        self.move_to(item)
        return self.press("Enter", until, what=what or f"what {item!r} should")

    def main_menu(self):
        """From the status page to the main menu."""
        self.wait_for(lambda f: f.line(0) and not f.title, what="the status page")
        return self.press("Enter", lambda f: f.title == "Main Menu", what="the main menu")

    def check_stops(self):
        rc = self.stop()
        reports = self.sanitizer_reports()
        assert not reports, "sanitizer report:\n" + "\n".join(r[:8000] for r in reports)
        assert rc == 0, f"fppoled exited with {rc} on SIGTERM\n{self.log()}"


@pytest.fixture
def panel(tmp_path, network):
    """A Panel, checked at the end as the fppd fixture checks fppd: fppoled
    still running, exiting 0 on SIGTERM, and no sanitizer report."""
    tree = os.environ["FPP_TREE"]
    if not os.path.exists(os.path.join(tree, "src", "fppoled")):
        pytest.skip("no fppoled in the tree under test")
    with media_home() as media, i2c_node():
        media.put("tmp/cape_detect_done", "")
        for f in ("tmp/cape-info.json", "tmp/cape-inputs.json", "tmp/cape-image.xbm",
                  "tmp/wifi-L.ascii", "tmp/wifi-H.ascii", "config/gpio.json",
                  "config/interface.eth0", "config/dns"):
            media.put(f, None)
        p = Panel(tree, tmp_path, media)
        try:
            yield p
            if p.proc is not None:
                p.check_stops()
        finally:
            if p.proc is not None:
                p.stop()


class CharLcd:
    """A character LCD on an I2C GPIO expander, for LEDDisplayType `display`
    (fakelcd.c): .preload and .env start fppoled with it, and rows() is what
    it shows."""

    PCF8574 = ("0,1,2,4,5,6,7", "3=1")
    MCP23017 = ("15,14,13,12,11,10,9", "7,6,8=0")
    # display type: I2C address, chip, its wiring, columns, rows
    TYPES = {11: ("0x20", "mcp23017", MCP23017, 16, 2),
             12: ("0x3F", "pcf8574", PCF8574, 16, 2),
             13: ("0x3F", "pcf8574", PCF8574, 20, 4),
             14: ("0x27", "pcf8574", PCF8574, 16, 2),
             15: ("0x27", "pcf8574", PCF8574, 20, 4)}

    def __init__(self, tmp_path, display, node, found=True):
        self.address, chip, (wires, light), self.columns, self.count = self.TYPES[display]
        self.out = tmp_path / "lcd.bin"
        self.new_device = tmp_path / "i2c-devices" / "i2c-0" / "new_device"
        self.new_device.parent.mkdir(parents=True)
        self.new_device.write_text("")
        bindir = tmp_path / "bin"
        bindir.mkdir()
        probe = bindir / "i2cdetect"
        answer = f'[ "$4" = {self.address} ] && echo "20: {self.address[2:]}" || echo "20: --"' if found else 'echo "20: --"'
        probe.write_text(f"#!/bin/sh\n{answer}\n")
        probe.chmod(0o755)
        self.preload = [shims.build("fakelcd.c"), shims.build("fakesys.c")]
        self.env = {"PATH": f"{bindir}:{os.environ['PATH']}",
                    "FAKESYS": f"/sys/bus/i2c/devices={tmp_path}/i2c-devices",
                    "FAKELCD_CHIP": node, "FAKELCD_LABEL": chip, "FAKELCD_WIRES": wires,
                    "FAKELCD_LIGHT": light, "FAKELCD_OUT": str(self.out)}

    def _read(self):
        data = self.out.read_bytes() if self.out.exists() else b""
        return data if len(data) == 82 else b" " * 80 + b"00"

    def rows(self):
        """The text of each row, blanks at its end left out. A four-row LCD's
        third and fourth rows are the rest of its first and second lines."""
        text = self._read()[:80].decode("latin-1")
        starts = (0, 40, self.columns, 40 + self.columns)[:self.count]
        return [text[s:s + self.columns].rstrip() for s in starts]

    def on(self):
        """(the display on, the backlight on)"""
        return tuple(c == ord("1") for c in self._read()[80:])


@pytest.fixture
def char_lcd(tmp_path):
    """Returns a CharLcd for a display type. Only in the container: the
    expander's device node is made in /dev, which on a device is the box's."""
    if not in_container():
        pytest.skip("makes a gpiochip node in /dev: only in run.sh's container")
    node = "/dev/gpiochip70"
    # /dev/null's numbers, which a container may open
    os.mknod(node, stat.S_IFCHR | 0o600, os.makedev(1, 3))
    try:
        yield lambda display, found=True: CharLcd(tmp_path, display, node, found)
    finally:
        os.remove(node)


@pytest.fixture
def power_stubs(tmp_path):
    """/sbin/reboot and /sbin/shutdown as a stub that logs its command line,
    in the mount namespace the tests have (the container's or
    run-local.sh's), so choosing them in the menu does nothing to the machine.
    Yields a function returning the command lines so far."""
    need_sandbox()
    log = tmp_path / "power.txt"
    stub = tmp_path / "power-stub"
    stub.write_text(f'#!/bin/sh\necho "${{0##*/}} $*" >> {log}\n')
    stub.chmod(0o755)
    # both are links to systemctl on Debian: one mount covers them
    targets = sorted({os.path.realpath(t) for t in ("/sbin/reboot", "/sbin/shutdown")})
    mounted = []
    try:
        for t in targets:
            subprocess.run(["mount", "--bind", str(stub), t], check=True)
            mounted.append(t)
        for t in ("/sbin/reboot", "/sbin/shutdown"):
            assert open(t, "rb").read() == stub.read_bytes(), f"{t} is not the stub"
        yield lambda: [l.rstrip() for l in log.read_text().splitlines()] if log.exists() else []
    finally:
        for t in mounted:
            subprocess.run(["umount", t], check=True)
