"""The BeagleBone (AM62x) panel and string outputs, BBShiftPanel, BBShiftString,
BBBMatrix and BBB48String, in run.sh's container.

FPP builds them only on a Beagle. `bbsim` compiles the tree's own, unmodified
sources with -DPLATFORM_BB64 against the tree's libfpp and puts them where
fppd finds output drivers, with bbsim.cpp for what the container lacks: the
pins, the PRU memory and the PRUs' side of the hand-over. So a scenario sees
the bytes, brightness table and register words a PRU program would be given,
and the warnings the user gets. It can't see what the firmware does with
them: that takes test_am62x_*.py on a real board.
"""

import fcntl
import hashlib
import os
import platform
import re
import shutil
import struct
import subprocess
import tempfile
import time

import pytest

import cape_eeprom as ee
import oled
import shims
from fseq import _sanitizer_flags

HERE = os.path.dirname(os.path.abspath(__file__))
FIRMWARE = "/opt/fpp/src/non-gpl"
PROGRAMS = {
    "BBShiftPanel": ["", "_single", "_16", "_prefetch", "_prefetch_16", "_single_16", "_pwm", "_pwm_16", "_oe",
                     "_oe_prefetch", "_gclk"],
    "BBShiftString": ["_pru0", "_pru1", "_pru0_16", "_pru1_16"],
}
# (library, source, libraries it needs), in link order
DRIVERS = [
    ("libfpp-FalconV5Support.so", "non-gpl/FalconV5Support/FalconV5Support.cpp", []),
    ("libfpp-co-matrix-BBShiftPanel.so", "non-gpl/BBShiftPanel/BBShiftPanel.cpp", []),
    ("libfpp-co-BBShiftString.so", "non-gpl/BBShiftString/BBShiftString.cpp", ["-lfpp-FalconV5Support"]),
    ("libfpp-co-BBB48String.so", "non-gpl/BBB48String/BBB48String.cpp", ["-lfpp-FalconV5Support"]),
    ("libfpp-co-matrix-LEDscapeMatrix.so", "channeloutput/BBBMatrix.cpp", []),
]

_BUILT = None


def _run(cmd, cwd):
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"{' '.join(cmd)}\nfailed:\n{r.stderr[-6000:]}")


def _build():
    """The directory with the drivers and libbbsim.so, built once per run."""
    global _BUILT
    if _BUILT:
        return _BUILT
    src = os.path.join(os.environ["FPP_TREE"], "src")
    coverage = os.environ.get("FPP_FLAVOR") == "coverage"
    out = tempfile.mkdtemp(prefix="bbsim-")
    san = _sanitizer_flags(os.path.join(src, "libfpp.so"))
    flags = ["-std=gnu++23", "-g", "-fPIC", "-DPLATFORM_BB64", "-Wno-psabi", "-Wno-address-of-packed-member", "-w",
             "-I.", "-I/usr/include/jsoncpp"]
    if platform.machine() != "aarch64":
        flags.append(f"-I{HERE}/bbsim_x86")
    opt = ["-O0", "--coverage"] if coverage else ["-O1"]

    # The arm64 copy loop can't be assembled on x86, and nothing here is
    # device memory: a memcpy, on as many lines as it had.
    with open(os.path.join(src, "util/BBBPruUtils.cpp")) as f:
        code = f.read()
    code, n = re.subn(r"asm volatile\(\s*\"NEONCopyPLD.*?\);",
                      lambda m: "memcpy((void*)dst, (void*)src, sz);" + "\n" * m.group(0).count("\n"),
                      code, flags=re.S)
    assert n <= 1
    code = re.sub(r'#include "(\.\./[^"]*|BBBPruUtils\.h)"',
                  lambda m: f'#include "{os.path.normpath(os.path.join("util", m.group(1)))}"', code)
    with open(os.path.join(out, "BBBPruUtils.cpp"), "w") as f:
        f.write(code)

    with open(os.path.join(src, "Makefile")) as lock:
        # The coverage report counts what has its notes in the tree's src/:
        # there the objects go next to their sources, once for all shards.
        fcntl.flock(lock, fcntl.LOCK_EX)
        objs, jobs = [], []
        # bbsim.cpp plays the hardware: its reads of the shared memory are
        # not fppd's races, so it is not instrumented.
        jobs.append(["g++", *flags, "-O1", f"-I{out}", "-c", os.path.join(HERE, "bbsim.cpp"), "-o", f"{out}/bbsim.o"])
        for lib, source, _ in DRIVERS:
            obj = source[:-4] + ".o" if coverage else os.path.join(out, os.path.basename(source)[:-4] + ".o")
            objs.append(obj)
            if not (coverage and os.path.exists(os.path.join(src, obj))):
                jobs.append(["g++", *flags, *san, *opt, "-c", source, "-o", obj])
        procs = [(j, subprocess.Popen(j, cwd=src, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True))
                 for j in jobs]
        failed = [f"{' '.join(j)}\n{err[-6000:]}" for j, p in procs for err in [p.communicate()[1]] if p.returncode]
        if failed:
            raise RuntimeError("building the Beagle outputs failed:\n" + "\n".join(failed))
    link = ["g++", "-shared", *san, *(["--coverage"] if coverage else [])]
    libs = [f"-L{src}", "-lfpp", "-lfpp_capeutils", "-ljsoncpp", "-lgpiodcxx", "-lgpiod", f"-Wl,-rpath,{src}:{out}"]
    _run([*link, f"{out}/bbsim.o", *libs, "-o", f"{out}/libbbsim.so"], src)
    for (lib, _, more), obj in zip(DRIVERS, objs):
        _run([*link, obj, f"-L{out}", "-lbbsim", *libs, *more, "-o", f"{out}/{lib}"], src)
    _BUILT = out
    return out


# BBShiftPanel's cape config: eight outputs on the PRU1 data pins, the
# control pins of the default pin set.
DATA_PINS = ["P2-02", "P2-04", "P2-06", "P2-08", "P2-20", "P1-20", "P2-24", "P2-33"]


def panel_cape(outputs=8, **over):
    return {"name": "TestPanels", "longName": "TestPanels", "driver": "BBShiftPanel",
            "controls": {"oe": {"pin": "P1-36"}, "latch": {"pin": "P1-29"}},
            "outputs": [{"pin": DATA_PINS[i % 8], "index": i // 8} for i in range(outputs)], **over}


def string_cape(outputs=8, **over):
    """BBShiftString's: output i on data pin i % 8, shift stage i // 8, PRU 1."""
    return {"name": "TestStrings", "longName": "TestStrings", "driver": "BBShiftString", "numSerial": 0,
            "outputs": [{"pru": 1, "pin": i % 8, "index": i // 8} for i in range(outputs)], **over}


class Beagle:
    def __init__(self, fppd):
        self.fppd = fppd
        self.dir = os.path.join(fppd.media, "bbsim")
        os.makedirs(self.dir)
        self.lib = _build()
        self.firmware = os.path.join(self.dir, "non-gpl")
        for name, variants in PROGRAMS.items():
            os.makedirs(os.path.join(self.firmware, name))
            for v in variants:
                with open(os.path.join(self.firmware, name, f"{name}{v}.out"), "w") as f:
                    f.write("a PRU program; bbsim.cpp only looks at the name\n")
        with open(os.path.join(self.dir, "model"), "w") as f:
            f.write("BeagleBoard.org PocketBeagle2")

    def cape(self, panels=None, strings=None):
        """A signed cape, so every output is licensed."""
        files = {}
        if panels:
            files["panels/TestPanels.json"] = panels
        if strings:
            files[f"strings/{strings['name']}.json"] = strings
        with open(os.path.join(oled.MEDIA, "config", "cape-eeprom.bin"), "wb") as f:
            f.write(ee.image(ee.cape_info(), files=files, location=2, signature=("dk", b"\x30" * 70)))

    def start(self, **kw):
        maps = {"/proc/device-tree/model": os.path.join(self.dir, "model"), FIRMWARE: self.firmware}
        src = os.path.join(self.fppd.tree, "src")
        self.fppd.start(preload=[os.path.join(self.lib, "libbbsim.so"), shims.build("fakesys.c"),
                                 shims.build("anysig.c")],
                        extra_env={"FAKESYS": ":".join(f"{k}={v}" for k, v in maps.items()),
                                   "BBSIM_DIR": self.dir, "LD_LIBRARY_PATH": f"{src}:{self.lib}"}, **kw)

    def remove_program(self, name):
        os.remove(os.path.join(self.firmware, name.split("_")[0], name))

    def events(self, kind=None):
        """sim.log as [[kind, pru, ...], ...]."""
        path = os.path.join(self.dir, "sim.log")
        if not os.path.exists(path):
            return []
        with open(path) as f:
            lines = [line.split(None, 2) for line in f.read().splitlines()]
        return [e for e in lines if kind in (None, e[0])]

    def pins(self):
        """{header pin: (GPIO bank, bit)}, as the PRU programs number them."""
        out = {}
        for e in self.events("pin"):
            name, bank, bit = e[2].split()
            out[name] = (int(bank), int(bit))
        return out

    def compiled(self, script):
        """The arguments the last program made by `script` was built with, as
        {"-DNAME": value or True}."""
        lines = [e[2].split() for e in self.events("compile") if e[2].split()[0] == script]
        assert lines, f"{script} was not run: {self.events('compile')}"
        return {a.split("=")[0]: (a.split("=") + [True])[1] for a in lines[-1][1:]}

    def no_compiler(self):
        open(os.path.join(self.dir, "nocompiler"), "w").close()

    def stall(self, on=True):
        path = os.path.join(self.dir, "stall")
        if on:
            open(path, "w").close()
        else:
            os.remove(path)

    def frame(self, length=1, pru=1, timeout=10):
        """The next whole frame the PRU is given, and its data RAM."""
        want = os.path.join(self.dir, f"want{pru}")
        with open(want + ".tmp", "w") as f:
            f.write(str(length))
        os.rename(want + ".tmp", want)
        deadline = time.monotonic() + timeout
        while os.path.exists(want):
            self.fppd.check_alive()
            if time.monotonic() > deadline:
                os.remove(want)
                raise TimeoutError(f"PRU {pru} was given no frame in {timeout}s\n{self.fppd.tail()}")
            time.sleep(0.02)
        with open(os.path.join(self.dir, f"frame{pru}.bin"), "rb") as f:
            data = f.read()
        with open(os.path.join(self.dir, f"dram{pru}.bin"), "rb") as f:
            return data, f.read()

    def panel_frame(self, slots=8, pru=1):
        """A shift panel's frame as light: {(output, lane, row, position):
        PRU cycles lit}, only what lights at all, and the frame's stride
        table [(on time, row, blank flag), ...]. `position` counts from the
        first pixel clocked out, which ends up farthest down the chain; the
        lanes 0-5 are R1 G1 B1 R2 G2 B2. The layout is the one
        BBShiftPanel.asm shifts out: a byte per lane, a bit per output, the
        second bank's six bytes after the first's."""
        size = slots // 8 * 6
        _, dram = self.frame(size, pru)
        width, strides = struct.unpack_from("<HH", dram, 4)
        assert width and strides, f"no frame geometry in the data RAM: {width} x {strides}"
        data, dram = self.frame(width * strides * size, pru)
        light, table = {}, []
        for s in range(strides):
            on, flags = struct.unpack_from("<II", dram, 8 + 8 * s)
            row = (flags >> 24) & 0x7F
            table.append((on, row, bool(flags >> 31)))
            stride = data[s * width * size:(s + 1) * width * size]
            for i in (i for i, v in enumerate(stride) if v):
                bank, lane = divmod(i % size, 6)
                for bit in range(8):
                    if stride[i] >> bit & 1:
                        key = (bank * 8 + bit, lane, row, i // size)
                        light[key] = light.get(key, 0) + on
        return light, table

    def string_frame(self, depth=8, pru=1):
        """The next frame of strings: {(pin, stage): bytes}, for every shift
        stage that is sent anything, the length in bytes, and the data RAM.
        A block is one byte of every string: a plane per bit, most
        significant first, of a byte per stage with a bit per data pin."""
        data, dram = self.frame(pru=pru)
        block = 8 * depth
        assert data and len(data) % block == 0, f"{len(data)} bytes are not whole {block} byte blocks"
        out = {}
        for start in range(0, len(data), block):
            for i in (i for i in range(block) if data[start + i]):
                plane, stage = divmod(i, depth)
                for pin in range(8):
                    if data[start + i] >> pin & 1:
                        s = out.setdefault((pin, stage), bytearray(len(data) // block))
                        s[start // block] |= 0x80 >> plane
        return {k: bytes(v) for k, v in out.items()}, len(data) // block, dram

    def warnings(self):
        return self.fppd.get("/fppd/status").get("warnings", [])


@pytest.fixture
def beagle(fppd):
    if os.path.exists(os.path.join(fppd.tree, "src", DRIVERS[1][0])):
        pytest.skip("a Beagle has its own build of these outputs")
    with oled.media_home():
        yield Beagle(fppd)
    for name in ("FalconMatrix", "FalconMatrixPRUCpy", "FalconWS281x", "FalconWS281x_gpio0"):
        if os.path.exists(f"/tmp/{name}.out"):
            os.remove(f"/tmp/{name}.out")
