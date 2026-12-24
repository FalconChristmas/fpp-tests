"""PRU outputs (BBB48String, BBBMatrix, BBBSerial) and the PRU loader on an
AM335x BeagleBone, against the fake PRU subsystem of am335x.py and
fakepruss.c: the outputs' Init, PrepData, SendData and Close run in full, the
PRU programs are assembled from the tree, and a scenario reads back what
was loaded onto each core and written to the PRU memories.

Device only: run with run-local.sh on a BeagleBone Black or a PocketBeagle.
The GPIO lines are the real ones, so stop the device's own fppd first.
Skipped elsewhere.
"""

import os
import struct
import time

import pytest

import cape_eeprom as ee
from am335x import (FakePruss, cape_dir, pocketbeagle, stock_panel_pinout, write_panel_pinout,
                    write_string_cape)
from bbcape import pixel_output, strings_config

PINCTRL_LOG = "/tmp/pinctrl.log"


def pinctrl_mark():
    try:
        return os.path.getsize(PINCTRL_LOG)
    except OSError:
        return 0


def pinctrl_calls(since=0):
    """What fppd asked run-local.sh's stub pinctrl to do, from byte `since`."""
    try:
        with open(PINCTRL_LOG) as f:
            f.seek(since)
            return f.read().splitlines()
    except OSError:
        return []


def string_pins():
    """Header pins for string outputs: four on GPIO1/2 banks, then two on
    GPIO0."""
    if pocketbeagle():
        return ["P2-02", "P2-04", "P2-06", "P2-08"], ["P2-09", "P2-11"]
    return ["P8-07", "P8-08", "P8-09", "P8-10"], ["P9-11", "P9-13"]


def warnings_of(fppd):
    return fppd.get("/fppd/status").get("warnings", [])


def test_a_bbb48string_output_starts_on_the_fake_pru(fppd):
    """Smoke: a two-port BBB48String output builds its firmware, loads it
    on PRU1 and sends frames.

    Regression: b9cf627e1. On a mainline kernel (no /sys/class/gpio) the
    pin map's opendir() came back NULL and readdir() on it killed fppd
    with SIGSEGV as the first pin was looked up.

    Regression: b135696d0 and 4b53c59d4, the AM335x program assembled at
    runtime: DISABLE_PIN_INTERRUPTS lost its .endm, and NSPERCLK (used by
    the timeout waits) had no AM335x value; either way the program failed
    to build and the output never started.

    Regression: 61c39e2e0. The firmware sources and compile scripts moved to
    src/non-gpl/BBB48String; a path left at the old src/pru fails the build.
    """
    pru = FakePruss(fppd)
    pins, _ = string_pins()
    write_string_cape("TestTwo", {"outputs": [{"pin": p} for p in pins[:2]]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestTwo", [pixel_output(0, 10, 0), pixel_output(1, 10, 30)]))
    fppd.settings(LogLevel_ChannelOut="debug")
    pru.start()
    fppd.command("Test Start", "1000", "RGB Chase", "*", "FF0000-00FF00-0000FF")
    time.sleep(3)
    starts = pru.starts(1)
    assert starts and starts[-1][1].endswith("am335x-pru1-fw.fpp"), (pru.events(), fppd.tail())
    assert not any("BBB48String" in w for w in warnings_of(fppd)), warnings_of(fppd)
    fppd.command("Test Stop")


def save(fppd, rel, cfg):
    """Save a config file the way the UI does, in one rename, so fppd
    reloads it once."""
    tmp = fppd.write(rel + ".new", cfg)
    os.replace(tmp, os.path.join(fppd.media, rel))


def pru_builds(fppd, script):
    """The arguments of each runtime PRU build of `script` (fppd logs them
    at debug), in order."""
    out = []
    for line in fppd.log().splitlines():
        if "Compiling PRU program: " in line and script in line:
            out.append(line.split(script, 1)[1].split())
    return out


def ddr_region(fppd, owner):
    """(start, end) offsets of `owner`'s last allocation in the PRU DDR
    region, from the allocator's log line."""
    found = None
    for line in fppd.log().splitlines():
        if f"DDR region: '{owner}' at " in line:
            a, b = line.split(" at ")[1].split()[0].split("-")
            found = (int(a, 16), int(b, 16))
    return found


# ---- BBB48String ----------------------------------------------------------


def two_port_strings(fppd, name="TestTwo", **over):
    pins, _ = string_pins()
    write_string_cape(name, {"outputs": [{"pin": p} for p in pins[:2]]})
    cfg = strings_config("BBB48String", name, [pixel_output(0, 10, 0), pixel_output(1, 10, 30)])
    cfg["channelOutputs"][0].update(over)
    return cfg


def test_a_restart_with_both_cores_stopped_does_not_touch_pru_memory(fppd):
    """fppd starting a BBB48String output while both PRU cores are stopped
    (as after an fppd that used them exited) starts it without touching
    the PRU memories before the core runs: the fake makes that RAM
    inaccessible while every core is offline, as the PRUSS's can be.

    Regression: 163d57ad4. BBBPru::run() cleared the PRU data and shared RAM
    before enabling the core; with both cores offline that access took an
    external abort (crash bucket e80ad9caf7, SIGBUS in the clear). Here it
    is a SIGSEGV in the clear, and the crash handler runs.
    """
    pru = FakePruss(fppd, states=("offline", "offline"), offline_fault="all")
    fppd.write("config/co-bbbStrings.json", two_port_strings(fppd))
    pru.start()
    fppd.command("Test Start", "1000", "RGB Chase", "*", "FF0000-00FF00-0000FF")
    time.sleep(3)
    assert "Crash handler called" not in fppd.log(), fppd.tail()
    assert pru.starts(1), pru.events()
    assert pru.remoteproc_state(1) == "running"
    fppd.command("Test Stop")


def test_a_stopped_core_whose_program_undoes_the_stop_is_halted(fppd):
    """When the output closes, its core is halted even though its program
    undoes a clear of the enable bit (the fake undoes the first two after
    each start, as a running program's RESET_PRU_CLOCK read-modify-write of
    CONTROL does when the clear lands between its read and its write).

    Regression: 18902944a. A remoteproc stop cleared EN once; undone, the
    core kept running its old program while remoteproc reported it
    offline, acting on any command word it saw.
    """
    pru = FakePruss(fppd, undo=2)
    cfg = two_port_strings(fppd)
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    assert pru.starts(1), pru.events()
    cfg["channelOutputs"][0]["enabled"] = 0
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: pru.remoteproc_state(1) == "offline", timeout=30,
                  what="the output to close")
    time.sleep(1)
    assert not pru.ctrl(1) & 0x8002, (hex(pru.ctrl(1)), pru.events())


def test_two_core_stop_touches_no_pru_memory_after_the_first_core_stops(fppd):
    """A BBB48String output on both PRUs (GPIO0 on PRU0, serialInUse off)
    closes without reading PRU memory once a core is stopped: the fake
    makes the PRUSS RAM inaccessible while any core is offline.

    Regression: fb0685fd5 (the BBB48String half). StopPRU() stopped PRU1
    and only then polled PRU0's response in the PRU data RAM, which took
    an external abort (SIGBUS) when a reload closed a two-PRU output.
    """
    pru = FakePruss(fppd, offline_fault="any")
    pins, gpio0 = string_pins()
    write_string_cape("TestGpio0", {"outputs": [{"pin": pins[0]}, {"pin": gpio0[0]}]})
    cfg = strings_config("BBB48String", "TestGpio0", [pixel_output(0, 10, 0), pixel_output(1, 10, 30)])
    cfg["channelOutputs"][0]["serialInUse"] = False
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    assert pru.starts(0) and pru.starts(1), pru.events()
    cfg["channelOutputs"][0]["enabled"] = 0
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: pru.remoteproc_state(0) == "offline" or "Crash handler called" in fppd.log(),
                  timeout=30, what="the output to close")
    time.sleep(1)
    assert "Crash handler called" not in fppd.log(), fppd.tail()
    fppd.get("/fppd/status")


def test_a_reload_does_not_wait_for_a_running_script(fppd):
    """A strings config saved while a script started by Run Script is still
    running is applied at once: the output's firmware build waits for the
    build alone.

    Regression: 45d4a0708. The build was waited for with wait(NULL), and
    under fppd's SA_NOCLDWAIT that blocks until every child of fppd has
    exited, so the reload (and the output) waited for the 40 s script.
    """
    pru = FakePruss(fppd)
    fppd.write("scripts/hold.sh", "#!/bin/sh\nsleep 40\n")
    os.chmod(os.path.join(fppd.media, "scripts", "hold.sh"), 0o755)
    cfg = two_port_strings(fppd)
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    before = len(pru.starts(1))
    fppd.command("Run Script", "hold.sh")
    time.sleep(2)
    cfg["channelOutputs"][0]["outputs"][0]["virtualStrings"][0]["pixelCount"] = 20
    t0 = time.monotonic()
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: len(pru.starts(1)) > before, timeout=60, interval=0.5,
                  what="the reloaded output to start")
    took = time.monotonic() - t0
    assert took < 20, f"the reload took {took:.0f}s"


def v4_strings():
    """A Falcon V4 receiver chain on ports 1-4 holding the longest strings,
    and a shorter plain string on port 5."""
    pins, _ = string_pins()
    more = ["P8-11", "P8-12", "P8-14", "P8-15"] if not pocketbeagle() else ["P2-10", "P2-18", "P2-20", "P2-22"]
    allpins = pins + more
    write_string_cape("TestV4", {"outputs": [{"pin": p} for p in allpins[:5]]})
    ports = [pixel_output(n, 12, n * 36) for n in range(4)] + [pixel_output(4, 6, 144)]
    for p in ports[:4]:
        p["differentialType"] = 16  # one Falcon V4 receiver
    return strings_config("BBB48String", "TestV4", ports)


def test_a_falcon_v4_chain_with_the_longest_strings_builds_its_firmware(fppd):
    """A Falcon V4 receiver chain whose strings are the longest on the
    output builds its firmware, and the output starts with it.

    Regression: 140283c47 (the firmware build half). createOutputLengths
    read one key past the end of its offset map -- a receiver chain has no
    end-of-string command, so the last key was not the longest string's
    end -- and the generated firmware named a label that did not exist, so
    the build failed.

    Also covers 32eb2638c, the V4 support itself: without the chain grouping
    the firmware is built without its FALCONV4 section.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    fppd.write("config/co-bbbStrings.json", v4_strings())
    pru.start()
    w = warnings_of(fppd)
    assert not any("firmware failed to build" in x or "Could not start PRU" in x for x in w), (w, fppd.tail())
    assert os.path.exists("/tmp/FalconWS281x.out")
    starts = pru.starts(1)
    assert starts, pru.events()
    with open(starts[-1][2], "rb") as a, open("/tmp/FalconWS281x.out", "rb") as b:
        assert a.read() == b.read()
    assert any("-DFALCONV4" in args for args in pru_builds(fppd, "compileWS2811x.sh")), \
        pru_builds(fppd, "compileWS2811x.sh")


def test_the_pixel_timing_setting_builds_the_slow_pixel_firmware(fppd):
    """"pixelTiming" set on a BBB48String output adds -DPIXELTYPE_SLOW to the
    firmware build (the 1903-style slow pixel); without it, or at 0, the
    build is the normal one.

    Regression: 76bfea73d, the setting itself.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    fppd.write("config/co-bbbStrings.json", two_port_strings(fppd, pixelTiming=1))
    pru.start()
    builds = pru_builds(fppd, "compileWS2811x.sh")
    assert builds and all("-DPIXELTYPE_SLOW" in args for args in builds), builds
    fppd.stop()
    fppd.write("config/co-bbbStrings.json", two_port_strings(fppd, pixelTiming=0))
    pru = FakePruss(fppd)
    pru.start()
    builds = pru_builds(fppd, "compileWS2811x.sh")
    assert builds and not any("-DPIXELTYPE_SLOW" in args for args in builds[-1:]), builds


def test_a_string_output_with_no_pixels_starts_nothing_and_is_not_an_error(fppd):
    """A BBB48String output whose strings hold no pixels initialises, loads no
    firmware and starts no PRU, and raises no output warning; fppd keeps
    running and sends frames through it.

    Regression: 930f80d53. Init gave up on an empty config and failed the
    output; it now succeeds with nothing to drive, and PrepData, SendData and
    Close skip the PRU.
    """
    pru = FakePruss(fppd)
    pins, _ = string_pins()
    write_string_cape("TestEmpty", {"outputs": [{"pin": p} for p in pins[:2]]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestEmpty", [pixel_output(0, 0, 0), pixel_output(1, 0, 0)], channels=30))
    fppd.settings(LogLevel_ChannelOut="debug")
    pru.start()
    fppd.command("Test Start", "1000", "RGB Chase", "*", "FF0000-00FF00-0000FF")
    time.sleep(2)
    fppd.check_alive()
    assert not pru.starts(), pru.events()
    assert not pru_builds(fppd, "compileWS2811x.sh"), pru_builds(fppd, "compileWS2811x.sh")
    assert not any("BBB48String" in w for w in warnings_of(fppd)), warnings_of(fppd)
    assert "No pixels configured in any string" in fppd.log(), fppd.tail()
    fppd.command("Test Stop")


def test_the_gpio0_firmware_writes_no_clock_or_priority_registers(fppd):
    """The firmware built for a GPIO0 string output (here on its own PRU)
    has no store to the control module's INITPRIORITY register or through
    the CM_WKUP/CM_MPU/CM_PER setup that addressed the wrong register.

    Regression: 01a7f0ad9. SETUP_GPIO0_REGS addressed INITPRIORITY
    (0x44E10608) plus the GPIO0 base still in r12, writing 8 bytes into
    whatever DDR page sat at 0x89C17608, and did its clock-control stores
    through r13 (0x100), into the PRU's own data RAM. A static check of
    the assembled program: the fake runs no PRU code.
    """
    pru = FakePruss(fppd)
    pins, gpio0 = string_pins()
    write_string_cape("TestGpio0", {"outputs": [{"pin": pins[0]}, {"pin": gpio0[0]}]})
    cfg = strings_config("BBB48String", "TestGpio0", [pixel_output(0, 10, 0), pixel_output(1, 10, 30)])
    cfg["channelOutputs"][0]["serialInUse"] = False
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    assert pru.starts(0), pru.events()
    with open("/tmp/FalconWS281x_gpio0.asm") as f:
        asm = f.read().upper()
    # the mreqprio store the fix kept: the GPIO0 setup is in this build
    assert "0X44E10670" in asm, "no GPIO0 setup in the build"
    for addr in ("0x44E10608", "0x44E00400", "0x44E00000"):
        assert addr.upper() not in asm, addr


# ---- BBBMatrix ------------------------------------------------------------


def matrix_config(w=64, h=32, scan=16, panels=((0, 0),), depth=8, **over):
    """An LED panel output (the LEDscapeMatrix subtype the UI saves on a
    Beagle): one w x h panel at each (output, chain position)."""
    plist = [{"outputNumber": o, "panelNumber": n, "colorOrder": "", "xOffset": n * w,
              "yOffset": o * h, "orientation": "N", "row": o, "col": n} for o, n in panels]
    width = w * (1 + max(n for _, n in panels))
    height = h * (1 + max(o for o, _ in panels))
    c = {"type": "LEDPanelMatrix", "subType": "LEDscapeMatrix", "enabled": 1, "startChannel": 1,
         "channelCount": width * height * 3, "ledPanelsWidth": w, "ledPanelsHeight": h,
         "panelWidth": w, "panelHeight": h, "panelScan": scan, "ledPanelsScan": scan,
         "colorOrder": "RGB", "gamma": "1.0", "brightness": 10, "panelColorDepth": depth,
         "panelInterleave": "0", "panelOutputOrder": False, "invertedData": 0, "panels": plist}
    c.update(over)
    return {"channelOutputs": [c]}


def octoscroller(**over):
    """The Octoscroller pinout (a BBB panel cape: PRU0, GPIO clock), as
    the cape's own panel config."""
    p = stock_panel_pinout("Octoscroller")
    p.update(over)
    write_panel_pinout(p["name"], p)
    return p


def clock_on_a_pru_pin(p):
    """Move the pinout's clock to a PRU output pin, which splits the GPIO
    banks across the PRUs, and return the pin's pinctrl name. The BBB's
    pinout has the clock on a GPIO and PRU pins elsewhere, so the clock
    moves to P8-12 (r30 bit 14) with sel0 to a GPIO; the PocketBeagle's
    swaps its clock with its latch, which is the PRU pin."""
    c = p["controls"]
    if pocketbeagle():
        c["clock"], c["latch"] = c["latch"], c["clock"]
        return c["clock"]["pin"].replace("-", "_")
    c["clock"] = {"pin": "P8-12", "type": "pruout"}
    c["sel0"] = {"pin": "P9-16", "type": "gpio"}
    return "P8_12"


def matrix_builds(fppd):
    return pru_builds(fppd, "compileMatrix.sh")


def test_a_matrix_config_warning_comes_down_when_the_config_is_fixed(fppd):
    """A panel config naming a pinout the cape doesn't have warns, and the
    warning comes down when a config with the cape's own pinout is saved
    -- with no restart.

    Regression: 46da36631. BBBMatrix raised its Init() failures with a plain
    AddWarning(), which an output reload never retracts.
    """
    pru = FakePruss(fppd)
    name = octoscroller()["name"]
    fppd.write("config/channeloutputs.json", matrix_config(wiringPinout="v3"))
    pru.start()

    def missing():
        return [w for w in warnings_of(fppd) if f"no output pin configuration for {name}-v3" in w]

    assert missing(), warnings_of(fppd)
    save(fppd, "config/channeloutputs.json", matrix_config())
    fppd.wait_for(lambda: pru.starts(0), timeout=60, what="the fixed output to start")
    fppd.wait_for(lambda: not missing(), timeout=10, what="the warning to come down")


DIMMING = "/home/fpp/media/config/ledscape_dimming"


def test_a_long_line_in_the_dimming_file_is_read_safely(fppd):
    """A developer dimming table (config/ledscape_dimming) with a line of
    150 characters is read without harm, and the panel output starts.

    Regression: 844bcb0b3. The file was read with getline() handed a stack
    array as its buffer; a line of 100 characters or more made getline()
    realloc() the stack, and glibc aborted fppd.

    Also covers e3a1f2558 (its BBBMatrix half): an exit(1) left after the
    firmware build ended fppd before the panel PRU was started.
    """
    pru = FakePruss(fppd)
    octoscroller()
    with open(DIMMING, "w") as f:
        f.write("0\n" + "1F00 " * 30 + "\n" + "8000 10\n")
    try:
        fppd.write("config/channeloutputs.json", matrix_config())
        pru.start()
        fppd.wait_for(lambda: pru.starts(0), timeout=30, what="the panel output to start")
        assert "Crash handler called" not in fppd.log(), fppd.tail()
    finally:
        os.unlink(DIMMING)


def test_saving_the_strings_config_rebuilds_a_ui_saved_panel_output(fppd):
    """With an LED panel output saved by the UI (subtype LEDscapeMatrix)
    enabled, saving a strings config that changes the string outputs
    reloads the panel output: its firmware is rebuilt and its PRU
    restarted.

    Regression: 749468b33. The reload matched only subtype "BBBMatrix",
    which the UI never saves, so the panel PRU program was left as it was.

    Also d09eed5ed: the reload itself. fppd reloaded only the file that
    changed, so a strings save left the panel PRU program (assembled when
    the panel config loads) as it was, whatever the strings now used. Runs
    on a PocketBeagle too, with its own scroller pinout and free pins.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    octoscroller(singlePRU=True)
    fppd.write("config/channeloutputs.json", matrix_config())
    free = ["P2-18", "P2-20"] if pocketbeagle() else ["P8-17", "P8-19"]
    write_string_cape("TestFree", {"outputs": [{"pin": p} for p in free]})
    cfg = strings_config("BBB48String", "TestFree", [pixel_output(0, 10, 0)])
    cfg["channelOutputs"][0]["enabled"] = 0
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    fppd.wait_for(lambda: pru.starts(0), timeout=30, what="the panel output to start")
    builds = len(matrix_builds(fppd))
    cfg["channelOutputs"][0]["enabled"] = 1
    cfg["channelOutputs"][0]["startChannel"] = 6145
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: pru.starts(1), timeout=60, what="the string output to start")
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > builds and len(pru.starts(0)) > 1,
                  timeout=60, what="the panel output to be rebuilt and restarted")


def test_six_bit_panels_show_the_top_bits_of_each_colour(fppd):
    """At 6 bit depth 0x80 and 0xC0 light the panel: the frame the PRU
    reads from DDR has one bit plane set for 0x80 and two for 0xC0 (bits
    7 and 6 of the 8 bit value).

    Regression: f0290cd1a. PrepData took bits 0-5, the low bits, so both
    came out black: an all-zero frame.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="info")
    octoscroller(singlePRU=True)
    fppd.write("config/channeloutputs.json", matrix_config(depth=6))
    pru.start()
    region = ddr_region(fppd, "BBBMatrix")
    assert region, fppd.tail()

    def lit_words():
        f = pru.ddr(region[0], region[1] - region[0])
        return sum(1 for i in range(0, len(f), 4) if f[i:i + 4] != b"\0\0\0\0")

    lit = {}
    for colour in ("#808080", "#C0C0C0"):
        fppd.command("Test Start", "1000", "RGB Single Color", "1-6144", colour)
        time.sleep(3)
        lit[colour] = lit_words()
        fppd.command("Test Stop")
        time.sleep(1)
    assert lit["#808080"] > 0 and lit["#C0C0C0"] == 2 * lit["#808080"], lit


def test_a_one_twentieth_scan_panel_drives_the_e_line(fppd):
    """An 80x40 1/20 scan panel on a cape with an E (sel4) line muxes that
    pin and builds its firmware with the fifth address line: rows 16-19
    need it.

    Regression: 67470f1dd. The E line was enabled for 1/32 scan only, so
    rows 16-19 were driven as rows 0-3.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    p = stock_panel_pinout("Octoscroller")
    if not pocketbeagle():  # the PocketScroller's pinout has the E line
        p["controls"]["sel4"] = {"pin": "P9-41", "type": "gpio"}
    write_panel_pinout(p["name"], p)
    e_pin = p["controls"]["sel4"]["pin"].replace("-", "_")
    mark = pinctrl_mark()
    fppd.write("config/channeloutputs.json", matrix_config(w=80, h=40, scan=20))
    pru.start()
    builds = matrix_builds(fppd)
    assert builds and "-DE_SCAN_LINE" in builds[-1], builds
    assert any(c.startswith(f"-s {e_pin} ") for c in pinctrl_calls(mark)), pinctrl_calls(mark)


def test_a_gpio_clock_keeps_the_panel_output_on_one_pru(fppd):
    """With the Octoscroller's GPIO clock the panel firmware is built for
    one PRU doing all the output (no SPLIT_GPIO); the same pinout with the
    clock on a PRU pin still splits the GPIO banks across both PRUs.

    Regression: e866c8a8c. A GPIO clock was split too: the clock write is
    posted, so the copy PRU's next pixel could land before the clock edge
    and bleed into its neighbour (~1 pixel in 5).

    Also covers 5816eed4b (the host side of the split): without it the
    PRU-clock pinout is never split either.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    p = octoscroller()
    two = matrix_config(panels=((0, 0), (1, 0)))
    fppd.write("config/channeloutputs.json", two)
    pru.start()
    builds = matrix_builds(fppd)
    assert builds and "-DSPLIT_GPIO" not in builds[-1], builds
    # the control: a PRU clock (P8-12 is pr1_pru0_pru_r30_14) splits
    clock_on_a_pru_pin(p)
    write_panel_pinout(p["name"], p)
    two["channelOutputs"][0]["brightness"] = 9
    n = len(builds)
    save(fppd, "config/channeloutputs.json", two)
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > n, timeout=60, what="the rebuild")
    assert "-DSPLIT_GPIO" in matrix_builds(fppd)[-1], matrix_builds(fppd)


def test_a_panel_pinout_that_says_single_pru_is_not_split_across_the_prus(fppd):
    """A panel pinout with "singlePRU": true keeps the whole output on one
    PRU even where its clock (a PRU pin) would otherwise split it: the
    firmware is built without -DSPLIT_GPIO.

    Regression: 791f7e138, the pinout's singlePRU key. The control is the
    same pinout without it, which splits.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    p = octoscroller()
    clock_on_a_pru_pin(p)
    p["singlePRU"] = True
    write_panel_pinout(p["name"], p)
    two = matrix_config(panels=((0, 0), (1, 0)))
    fppd.write("config/channeloutputs.json", two)
    pru.start()
    builds = matrix_builds(fppd)
    assert builds and "-DSPLIT_GPIO" not in builds[-1], builds
    del p["singlePRU"]
    write_panel_pinout(p["name"], p)
    two["channelOutputs"][0]["brightness"] = 9
    n = len(builds)
    save(fppd, "config/channeloutputs.json", two)
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > n, timeout=60, what="the rebuild")
    assert "-DSPLIT_GPIO" in matrix_builds(fppd)[-1], matrix_builds(fppd)


def test_a_panel_pinouts_data_offset_is_where_the_frames_start(fppd):
    """"dataOffset" in a panel pinout (in KB) is a floor for where the
    output's frames sit in the PRU's DDR: 256 puts them at 256 KB or later,
    and without it they start lower.

    Regression: 791f7e138, the pinout's dataOffset key.
    """
    starts = {}
    for offset in (None, 256):
        pru = FakePruss(fppd)
        fppd.settings(LogLevel_ChannelOut="info")
        octoscroller(**({"dataOffset": offset} if offset else {}), singlePRU=True)
        fppd.write("config/channeloutputs.json", matrix_config())
        pru.start()
        region = ddr_region(fppd, "BBBMatrix")
        assert region, fppd.tail()
        starts[offset] = region[0]
        if offset is None:
            fppd.stop()
    assert starts[256] >= 256 * 1024 and starts[None] < 256 * 1024, {k: hex(v) for k, v in starts.items()}


def brightness_args(build):
    return sorted(a for a in build if a.startswith(("-DBRIGHTNESS", "-DDELAY")))


def test_a_panel_past_the_eighth_output_is_refused(fppd):
    """With a pinout listing more than 8 outputs, a panel on output 9 is
    refused with a warning, and the rest of the output builds its firmware
    for the 8 outputs it has pins for, with the 8 output timings.

    Regression: 2a59cb8ec. BBBMatrix counted the panel's output anyway,
    and its per-output tables stop at 8: buildPrepTables() read the pins of
    a ninth output past m_pinInfo -- uninitialized memory -- and used them
    as array indexes, so fppd crashed in Init() whenever that memory held
    the wrong bytes (on a PocketBeagle, it did). The timing lookup itself
    was kept in range earlier by d8c38b495, the BBBMatrix half.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    p = stock_panel_pinout("Octoscroller")
    p["outputs"] = p["outputs"] + p["outputs"]  # 16 outputs
    write_panel_pinout(p["name"], p)
    # chains of 8: the 8 output entry is above the timing floor (0x4500)
    eight = matrix_config(panels=((0, 0), (7, 7)))
    fppd.write("config/channeloutputs.json", eight)
    pru.start()
    first = matrix_builds(fppd)
    assert first, fppd.tail()
    assert "-DOUTPUTS=8" in first[-1], first[-1]
    nine = matrix_config(panels=((0, 0), (7, 7), (8, 7)))
    save(fppd, "config/channeloutputs.json", nine)
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > len(first), timeout=60, what="the rebuild")
    last = matrix_builds(fppd)[-1]
    assert "-DOUTPUTS=8" in last, last
    assert brightness_args(last) == brightness_args(first[-1]), (first[-1], last)
    assert [w for w in warnings_of(fppd) if "on output 9" in w], warnings_of(fppd)


def test_the_copy_firmware_is_built_for_the_core_it_runs_on(fppd):
    """With the panel output on PRU0, the copy program runs on PRU1 and is
    built for PRU1: its constant table pointers and cycle counter are
    PRU1's control registers (0x24000), not PRU0's (0x22000).

    Regression: eb40380e2. The copy program got the output PRU's
    -DRUNNING_ON_PRU0, so it programmed PRU0's constant table pointers and
    raised PRU0's event. A static check of the assembled program: the
    fake runs no PRU code.
    """
    pru = FakePruss(fppd)
    octoscroller()
    fppd.write("config/channeloutputs.json", matrix_config())
    pru.start()
    assert pru.starts(1) and pru.starts(0), pru.events()
    with open("/tmp/FalconMatrixPRUCpy.asm") as f:
        asm = f.read()
    ctppr = [l.strip() for l in asm.splitlines() if "0x22028" in l or "0x2202C" in l]
    assert ctppr and all("0x2000" in l for l in ctppr), ctppr
    assert "0x00024000" in asm and "0x00022000" not in asm.replace("#define", ""), "PRU0 control register"


# ---- BBBSerial ------------------------------------------------------------


def test_a_serial_output_number_past_the_cape_is_ignored(fppd):
    """A BBBSerial DMX config naming an output far past the cape's 8 is
    ignored, with a log line, and the outputs that exist start.

    Regression: d8c38b495 (the BBBSerial half). m_startChannels[outputNumber]
    was written for any number in the config: far past the end it
    faulted, and fppd crashed at startup.
    """
    pru = FakePruss(fppd)
    pins, _ = string_pins()
    write_string_cape("TestSerial", {"serial": [{"pin": p} for p in pins[:2]]})
    fppd.write("config/co-bbbStrings.json", {"channelOutputs": [{
        "type": "BBBSerial", "subType": "DMX", "enabled": 1, "startChannel": 1, "channelCount": 1024,
        "device": "TestSerial", "pinoutVersion": "1.x",
        "outputs": [{"outputNumber": 0, "startChannel": 1, "channelCount": 512},
                    {"outputNumber": 0x30000000, "startChannel": 513, "channelCount": 512}]}]})
    pru.start()
    assert "Crash handler called" not in fppd.log(), fppd.tail()
    assert "BBBSerial: ignoring output" in fppd.log(), fppd.tail()
    assert pru.starts(), pru.events()


# ---- the PRU loader -------------------------------------------------------


def test_starting_and_stopping_an_output_keeps_the_sleep_firmware(fppd):
    """Starting a PRU output installs its program beside the image's sleep
    firmware, not over it: the core boots the program, the sleep firmware's
    content is unchanged, and once the output stops am335x-pru1-fw links
    back to the sleep firmware, so the next boot parks the PRU.

    Regression: fb0f51dde. The program was copied to am335x-pru1-fw, a
    symlink to the .sleep file, so the copy overwrote the sleep firmware
    itself and every later boot ran the last output program.

    Also c3fb85c7f: the program is installed by CopyFileContents() (sendfile),
    and the core boots the bytes it copied; when the copy fails no core starts.
    """
    pru = FakePruss(fppd)
    cfg = two_port_strings(fppd)
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    starts = pru.starts(1)
    assert starts, pru.events()
    with open(starts[-1][2], "rb") as f, open("/tmp/FalconWS281x.out", "rb") as g:
        assert f.read() == g.read(), "the core did not boot the output's program"
    cfg["channelOutputs"][0]["enabled"] = 0
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: pru.remoteproc_state(1) == "offline", timeout=30, what="the output to stop")
    time.sleep(1)
    with open("/lib/firmware/am335x-pru1-fw.sleep", "rb") as f:
        assert f.read() == FakePruss.sleep_firmware(1), "the sleep firmware was overwritten"
    assert pru.firmware_link(1) == "am335x-pru1-fw.sleep", pru.firmware_link(1)


FAKE_DDR_BASE = 0x8f000000  # fakepruss.c's DDR_BASE


def test_a_reloaded_string_output_hands_the_pru_a_black_frame(fppd):
    """A BBB48String output started by an outputs reload while nothing plays
    (as an xLights upload reloads them) hands the PRU one frame of zeros,
    through its own DDR buffer, so the strings go dark whatever they were
    left showing; over stale words in PRU memory, as an earlier program
    leaves it. An idle player sends the new output no frame of its own:
    without this one it would never get any until a sequence played.

    Regression: 0e2aca789. Init() handed the PRU nothing, so the strings kept
    whatever they had latched across the reload (GH #3287). The frame has
    to go through the output's own DDR buffer: one handed over before Init()
    sets the buffers up carries a garbage address.

    Device only (the fake PRU of am335x.py).
    """
    pru = FakePruss(fppd)
    pru.fill_ram(0xA5A5A5A5)
    cfg = two_port_strings(fppd)
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    assert ddr_region(fppd, "BBB48String"), fppd.tail()

    # the reloaded strings are 12 pixels, so their frame's length (36 bytes
    # a string) is not the 30 of the closed output's
    for o in cfg["channelOutputs"][0]["outputs"]:
        o["virtualStrings"][0]["pixelCount"] = 12
    save(fppd, "config/co-bbbStrings.json", cfg)

    def command():
        return struct.unpack("<I", pru.data_ram(1, 4, 4))[0]

    fppd.wait_for(lambda: command() == 36, timeout=30, what="a frame handed to PRU1 by the reloaded output")
    frame = 36 * 4  # two strings in four byte lanes
    assert pru.data_ram(1, 512, frame) == bytes(frame), pru.data_ram(1, 512, frame).hex()
    region = ddr_region(fppd, "BBB48String")
    address = struct.unpack("<I", pru.data_ram(1, 0, 4))[0] - FAKE_DDR_BASE
    assert region[0] <= address < region[1], f"frame address {address:#x}, region {region}"


def test_a_closed_string_output_leaves_its_strings_dark_and_its_pins_pulled_low(fppd):
    """Closing a BBB48String output (here an outputs reload that disables
    it, as an xLights upload reloads the outputs) hands the PRU one frame of
    zeros before stopping it, and leaves each data pin an input pulled low
    ("pinctrl -s <pin> gpio_pd"), never "reset", which is an input with no
    pull.

    Regression: 0e2aca789. Close() stopped the PRU with the strings showing their
    last frame and released the data pins to "reset", so each line floated
    from then until a reloaded output configured it again, which took
    seconds on a 48-port cape. The cape's buffers turned the noise into data
    that the strings latched, and an idle player sends no frame to clear it:
    they showed a full-brightness junk pattern until a sequence played or
    All Lights Off ran (GH #3287).

    Device only (the fake PRU of am335x.py, run-local.sh's pinctrl stub).
    Also checked on a BBB with the real PRU and pinctrl: the last frame on the
    wire before the reload gap is all zero bits, and the pads read pulled
    down (0x27) with the line an input, where they read 0x2f before.
    """
    pru = FakePruss(fppd)
    cfg = two_port_strings(fppd)
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    fppd.command("Test Start", "1000", "RGB Single Color", "1-60", "#FFFFFF")
    # two 10-pixel strings in four byte lanes: 30 bytes per lane
    frame = 30 * 4
    fppd.wait_for(lambda: pru.data_ram(1, 512, frame).count(0xFF) == 60, timeout=20,
                  what="the white test frame in PRU1's memory")

    mark = pinctrl_mark()
    cfg["channelOutputs"][0]["enabled"] = 0
    save(fppd, "config/co-bbbStrings.json", cfg)
    fppd.wait_for(lambda: pru.remoteproc_state(1) == "offline", timeout=30, what="the output to stop")
    fppd.wait_for(lambda: len([c for c in pinctrl_calls(mark) if c.split()[-1] in ("gpio_pd", "reset")]) >= 2,
                  timeout=30, what="the data pins to be released")

    last = pru.data_ram(1, 512, frame)
    assert last == bytes(frame), f"the last frame handed to the PRU was not black: {last.hex()}"
    pins, _ = string_pins()
    calls = pinctrl_calls(mark)
    for pin in (p.replace("-", "_") for p in pins[:2]):
        mine = [c for c in calls if c.startswith(f"-s {pin} ")]
        assert f"-s {pin} gpio_pd" in mine, (pin, calls)
        assert f"-s {pin} reset" not in mine, (pin, calls)
    fppd.command("Test Stop")


def test_a_string_output_on_one_core_leaves_the_other_cores_data_ram_alone(fppd):
    """A BBB48String output that runs only PRU1 (no strings on GPIO0, as on
    every cape with serial ports) keeps its frame out of PRU0's data RAM:
    the part past PRU1's RAM goes to the shared RAM, and PRU0's RAM keeps
    the words an earlier program left there.  PRU0 is free for a serial
    output, which keeps its control block and ring in that RAM.

    Regression: efd1245b8. The frame went on into PRU0's data RAM from offset
    0x200, for every config of four byte lanes or more (the frame is at
    least 2400 bytes a lane): pixel data overwrote a PRU serial output's
    ring and the ring's entries showed as stray pixels (GH #3289).

    A board with no licence (the CI PocketBeagle) sends 50 pixels of each
    string.  The frame is as long, zeros past them, and those must keep out
    of PRU0's RAM too.

    Device only (the fake PRU of am335x.py).
    """
    pru = FakePruss(fppd)
    pru.fill_ram(0xA5A5A5A5)
    pins, _ = string_pins()
    write_string_cape("TestLong", {"outputs": [{"pin": p} for p in pins[:2]]})
    # 700 pixels a string: 2100 bytes a lane, in four lanes, so the frame's
    # bytes from 7624 (lane byte 1906 on) hold pixels
    cfg = strings_config("BBB48String", "TestLong", [pixel_output(0, 700, 0), pixel_output(1, 700, 2100)])
    fppd.write("config/co-bbbStrings.json", cfg)
    pru.start()
    unlicensed = any("BBB48String is licensed for 0 outputs" in w for w in warnings_of(fppd))
    lane = 3 * (50 if unlicensed else 700)  # lit bytes in each string's lane
    fppd.command("Test Start", "1000", "RGB Single Color", "1-4200", "#FFFFFF")

    def command():
        return struct.unpack("<I", pru.data_ram(1, 4, 4))[0]

    in_pru1 = 2 * min(lane, 7624 // 4)
    fppd.wait_for(lambda: pru.data_ram(1, 512, 7624).count(0xFF) == in_pru1, timeout=20,
                  what="the white frame in PRU1's memory")
    fppd.wait_for(lambda: command() == lane, timeout=20, what="a frame handed to PRU1")

    untouched = pru.data_ram(0, 512, 8192 - 512)
    assert untouched == b"\xa5" * len(untouched), \
        f"PRU0's data RAM was written from 0x200: {untouched[:64].hex()}"
    region = ddr_region(fppd, "BBB48String")
    address = struct.unpack("<I", pru.data_ram(1, 0, 4))[0] - FAKE_DDR_BASE
    assert region[0] <= address < region[1], f"frame address {address:#x}, region {region}"
    frame = pru.ddr(address, 2100 * 4)
    assert frame.count(0xFF) == 2 * lane, "the DDR copy is not the white frame"
    rest = frame[7624:]
    assert pru.shared_ram(0, len(rest)) == rest, \
        f"the shared RAM does not hold the frame from byte 7624: {pru.shared_ram(0, 64).hex()}"
    fppd.command("Test Stop")


def serial_config(enabled=1):
    pins, _ = string_pins()
    write_string_cape("TestSerial", {"serial": [{"pin": p} for p in pins[:2]]})
    return {"channelOutputs": [{
        "type": "BBBSerial", "subType": "DMX", "enabled": enabled, "startChannel": 1,
        "channelCount": 1024, "device": "TestSerial", "pinoutVersion": "1.x",
        "outputs": [{"outputNumber": 0, "startChannel": 1, "channelCount": 512},
                    {"outputNumber": 1, "startChannel": 513, "channelCount": 512}]}]}


def test_a_serial_output_whose_pru_never_answers_is_warned_about(fppd):
    """A BBBSerial DMX output whose PRU never takes a frame raises "PRU is
    not consuming frames" while fppd keeps answering, and the output closes
    cleanly on a reload, taking the warning down.

    Regression: 2ebcfbac6 (the stalled-PRU half). The wait for the previous
    frame spun forever on the output thread with nothing in the UI. Its
    other half, the control block written before run() cleared it, doesn't
    show here: the first frame writes the DDR address again.
    """
    pru = FakePruss(fppd)
    fppd.write("config/co-bbbStrings.json", serial_config())
    pru.start()
    assert pru.starts(), pru.events()
    core = pru.starts()[-1][0]
    fppd.command("Test Start", "1000", "RGB Chase", "1-1024", "FF0000-00FF00-0000FF")

    def stalled():
        return [w for w in warnings_of(fppd) if "PRU is not consuming frames" in w]

    fppd.wait_for(stalled, timeout=30, interval=1, what="the stalled-PRU warning")
    fppd.command("Test Stop")
    save(fppd, "config/co-bbbStrings.json", serial_config(enabled=0))
    fppd.wait_for(lambda: pru.remoteproc_state(core) == "offline", timeout=30, what="the output to close")
    fppd.wait_for(lambda: not stalled(), timeout=10, what="the warning to come down")
    assert "Crash handler called" not in fppd.log(), fppd.tail()


def test_strings_and_panels_get_their_own_ddr_regions(fppd):
    """A twelve-string BBB48String output and an LED panel output (on PRU1
    and PRU0) get regions of the PRU DDR area that don't overlap, the cape's
    64 KB panel dataOffset notwithstanding.

    Regression: f0201910c. The outputs used hardcoded offsets: the strings'
    two buffers ran past 64 KB, where the panel cape's dataOffset started
    the panel frames, and each corrupted the other.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="info")
    octoscroller(singlePRU=True, dataOffset=64)
    fppd.write("config/channeloutputs.json", matrix_config())
    # twelve strings: two 36 KB buffers, past the panels' 64 KB dataOffset
    pins = ["P8-27", "P8-28", "P8-29", "P8-30", "P8-36", "P8-37", "P8-38", "P8-39",
            "P8-40", "P8-41", "P8-42", "P8-43"]
    write_string_cape("TestTwelve", {"outputs": [{"pin": p} for p in pins]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestTwelve", [pixel_output(n, 10, 6144 + n * 30) for n in range(12)]))
    pru.start()
    fppd.wait_for(lambda: pru.starts(0) and pru.starts(1), timeout=60, what="both outputs to start")
    s, m = ddr_region(fppd, "BBB48String"), ddr_region(fppd, "BBBMatrix")
    assert s and m, fppd.tail()
    assert s[1] <= m[0] or m[1] <= s[0], (s, m)


def test_a_pru_control_pin_is_muxed_with_a_mode_pinctrl_knows(fppd, tmp_path):
    """A panel control pin on a PRU output (the clock on P8-12, PRU0's
    r30 bit 14) is muxed with "pinctrl -s P8_12 pruout", the AM335x name
    (each pin belongs to one PRU), and the tree's own pinctrl accepts it.

    Regression: eb1e705cd. fppd passed the driver's "pru0out" through to
    pinctrl, which on the AM335x has no such mode: "Unknown mode", and the
    pin stayed a GPIO.
    """
    pru = FakePruss(fppd)
    p = stock_panel_pinout("Octoscroller")
    pin = clock_on_a_pru_pin(p)
    write_panel_pinout(p["name"], p)
    mark = pinctrl_mark()
    fppd.write("config/channeloutputs.json", matrix_config())
    pru.start()
    calls = [c for c in pinctrl_calls(mark) if c.startswith(f"-s {pin} ")]
    assert calls == [f"-s {pin} pruout"], pinctrl_calls(mark)
    from test_am335x_pinctrl import Pinmux, pinctrl
    r = pinctrl(fppd, Pinmux(tmp_path), *calls[0].split())
    assert r.returncode == 0, r.stdout


def test_short_strings_and_unused_lanes_send_zeros(fppd):
    """The frame BBB48String hands the PRU (byte lanes, one byte per string
    in turn) carries each string's data up to its own length and zeros past
    it, and zeros in the lanes no string uses: two strings of 10 and 20
    pixels lit white fill lane 0 for 30 bytes, lane 1 for 60, and nothing
    else.

    Also 8c5bfeef2 (the tiled prepData, which made the tail of a shorter
    string and the unmapped lanes zeros instead of whatever the buffer
    held): its old path is gone, so the control fills the tail with 0xFF
    instead of zeros, and the lanes carry 0xFF past the string.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="info")
    pins, _ = string_pins()
    write_string_cape("TestTwo", {"outputs": [{"pin": p} for p in pins[:2]]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestTwo", [pixel_output(0, 10, 0), pixel_output(1, 20, 30)]))
    pru.start()
    region = ddr_region(fppd, "BBB48String")
    assert region, fppd.tail()
    fppd.command("Test Start", "1000", "RGB Single Color", "1-90", "#FFFFFF")
    time.sleep(3)
    lanes = 4  # two strings round up to four lanes
    expect = bytes(0xFF if (lane == 0 and b < 30) or (lane == 1 and b < 60) else 0
                   for b in range(60) for lane in range(lanes))
    ddr = pru.ddr(region[0], region[1] - region[0])
    half = (region[1] - region[0]) // 2
    found = [off for off in range(0, half, 4096) if ddr[off:off + len(expect)] == expect]
    assert found, [ddr[o:o + 16].hex() for o in range(0, half, 4096)][:8]
    fppd.command("Test Stop")


def test_direct_row_select_builds_the_ab_addressing_firmware(fppd):
    """A matrix saved with Panel Addressing Type "Direct Row Select" (2,
    the value the page saves on a Pi and a Beagle alike) builds its
    firmware with ADDRESSING_AB, each row on its own select line; a
    Standard matrix does not.

    Regression: 285231911 (the BBBMatrix half; the BBShiftPanel half is in
    test_am62x_panels.py). BBBMatrix read the old panelAddressing key and
    took 1 for direct row select, so the page's setting never reached the
    firmware.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    octoscroller(singlePRU=True)
    cfg = matrix_config(panelRowAddressType=2)
    fppd.write("config/channeloutputs.json", cfg)
    pru.start()
    builds = matrix_builds(fppd)
    assert builds and "-DADDRESSING_AB=1" in builds[-1], builds
    # the control: Standard addressing builds without it
    cfg["channelOutputs"][0]["panelRowAddressType"] = 0
    n = len(builds)
    save(fppd, "config/channeloutputs.json", cfg)
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > n, timeout=60, what="the rebuild")
    assert "-DADDRESSING_AB=1" not in matrix_builds(fppd)[-1], matrix_builds(fppd)


def test_the_matrix_hands_the_pru_each_of_its_frames_in_turn(fppd):
    """Through a test pattern the PRU is handed (address_dma) each of the
    output's four DDR frames in turn, not two of them over and over.

    Regression: 3e6bea428 (its frame ring half). After frame 0 the next
    frame was always 1, so only frames 0 and 1 were used and the one being
    shown could be the one being written: tearing.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="info")
    octoscroller(singlePRU=True)
    fppd.write("config/channeloutputs.json", matrix_config())
    pru.start()
    fppd.wait_for(lambda: pru.starts(0), timeout=30, what="the panel output to start")
    region = ddr_region(fppd, "BBBMatrix")
    assert region, fppd.tail()
    fppd.command("Test Start", "1000", "RGB Chase", "*", "FF0000-00FF00-0000FF")
    seen = set()
    try:
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            seen.add(struct.unpack("<I", pru.data_ram(0, 0, 4))[0])
            time.sleep(0.005)
    finally:
        fppd.command("Test Stop")
    assert len(seen) == 4, f"frames handed to the PRU: {sorted(hex(a) for a in seen)}"


def test_a_missing_pinout_falls_back_to_the_capes_capepanels(fppd):
    """A matrix whose pinout has no file of its own (the cape's name with
    the config's wiringPinout) takes tmp/panels/CapePanels.json when the
    cape ships one, and runs on it.

    Regression: c3107ef75. Only the cape's own named pinout was looked
    for, so a cape that publishes its pinout as CapePanels.json (whatever
    the config's wiring is called) left the output with no pin
    configuration and a warning.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    p = stock_panel_pinout("Octoscroller")
    write_panel_pinout("CapePanels", dict(p, name="CapePanels"))
    fppd.write("config/channeloutputs.json", matrix_config(wiringPinout="v3"))
    pru.start()
    fppd.wait_for(lambda: pru.starts(0), timeout=60, what="the output to start on CapePanels")
    assert "Using panel pinout from /home/fpp/media/tmp/panels/CapePanels.json" in fppd.log(), fppd.tail()
    assert not [w for w in warnings_of(fppd) if "no output pin configuration" in w], warnings_of(fppd)


def test_a_matrix_output_creates_its_overlay_model(fppd):
    """With Auto-create Pixel Overlay Models on, a BBBMatrix output makes a
    model of its panel from its description, over its channels.

    Regression: 6a1adb010. BBBMatrix was one of the panel outputs that made
    no model (ColorLight, Linsn and RGBMatrix were given theirs in the same
    commit; test_panel_auto_models.py covers the naming with a ColorLight
    panel).
    """
    from test_panel_auto_models import model_names
    pru = FakePruss(fppd)
    octoscroller()
    fppd.write("config/channeloutputs.json", matrix_config(description="Wall"))
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    pru.start()
    fppd.wait_for(lambda: model_names(fppd) == ["Wall"], timeout=30,
                  what=f"the matrix's model (have {model_names(fppd)})")
    model = [m for m in fppd.get("/models") if m.get("Name") == "Wall"][0]
    assert model.get("ChannelCount") == 64 * 32 * 3, model


def test_abc_shift_row_addressing_builds_the_shift_register_firmware(fppd):
    """A matrix saved with Panel Addressing Type "ABC Shift" (3) builds its
    firmware with ADDRESSING_ABC_SHIFT and a row chain as long as the
    panel is tall (a row driver per band of scan rows is clocked one bit
    per panel row); a Standard matrix builds with neither.

    Regression: 7a3d38c5f. BBBMatrix had no ABC shift register row
    addressing, so a panel whose row drivers are shift registers (A the
    clock, C the data) showed the wrong rows.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="debug")
    octoscroller(singlePRU=True)
    cfg = matrix_config(panelRowAddressType=3)
    fppd.write("config/channeloutputs.json", cfg)
    pru.start()
    builds = matrix_builds(fppd)
    assert builds and "-DADDRESSING_ABC_SHIFT=1" in builds[-1] and "-DROW_CHAIN=32" in builds[-1], builds
    # the control: Standard addressing builds without them
    cfg["channelOutputs"][0]["panelRowAddressType"] = 0
    n = len(builds)
    save(fppd, "config/channeloutputs.json", cfg)
    fppd.wait_for(lambda: len(matrix_builds(fppd)) > n, timeout=60, what="the rebuild")
    last = matrix_builds(fppd)[-1]
    assert "-DADDRESSING_ABC_SHIFT=1" not in last and not any(a.startswith("-DROW_CHAIN") for a in last), last


def test_a_matrix_starting_with_both_cores_stopped_does_not_touch_pru_memory(fppd):
    """fppd starting a BBBMatrix output while both PRU cores are stopped
    (as after an fppd that used them exited) starts it without touching
    the PRU memories before the core runs: the fake makes that RAM
    inaccessible while every core is offline, as the PRUSS's can be.

    Regression: ccf8b5b28. Init() wrote the matrix control block and cleared
    both PRUs' data RAM before either run(); on a PRUSS that was not
    clocked those writes aborted the process (the BeagleBone crashes of
    10.1, in memset behind clearPRUMem()).

    Regression: 49c9591f3. BBBPru::run() cleared the memories before
    enabling the core (so a restart would not see the last run's handshake
    words), the same crash from BBBPruUtils.cpp; it no longer does on the
    AM335x (the AM62x still does, its PRU memory is always accessible).

    Regression: 058910d4d. The data and shared RAM clears were in
    initPrus(), when the first BBBPru is made and no core runs yet; they
    moved to run(), after the core is enabled.
    """
    pru = FakePruss(fppd, states=("offline", "offline"), offline_fault="all")
    octoscroller()
    fppd.write("config/channeloutputs.json", matrix_config())
    pru.start()
    fppd.wait_for(lambda: pru.starts(0) or "Crash handler called" in fppd.log(), timeout=60,
                  what="the matrix's PRU to start")
    fppd.command("Test Start", "1000", "RGB Chase", "*", "FF0000-00FF00-0000FF")
    time.sleep(3)
    assert "Crash handler called" not in fppd.log(), fppd.tail()
    assert pru.starts(0), pru.events()
    assert pru.remoteproc_state(0) == "running"
    fppd.command("Test Stop")


def test_a_serial_output_starting_with_both_cores_stopped_does_not_touch_pru_memory(fppd):
    """fppd starting a BBBSerial DMX output while both PRU cores are
    stopped starts it, its core running, without touching the PRU memories
    before the core runs (the fake makes that RAM inaccessible while every
    core is offline).

    Regression: 49c9591f3. BBBPru::run() cleared the PRU memories before
    enabling the core, and BBBSerial calls it with the defaults (it clears);
    with both cores stopped that access aborted fppd (crash bucket
    e80ad9caf7, SIGBUS in the clear; here a SIGSEGV).
    """
    pru = FakePruss(fppd, states=("offline", "offline"), offline_fault="all")
    fppd.write("config/co-bbbStrings.json", serial_config())
    pru.start()
    fppd.wait_for(lambda: pru.starts() or "Crash handler called" in fppd.log(), timeout=60,
                  what="the serial output's PRU to start")
    assert "Crash handler called" not in fppd.log(), fppd.tail()
    core = pru.starts()[-1][0]
    assert pru.remoteproc_state(core) == "running"
    fppd.get("/fppd/status")


STALE = 0xDEADBEEF


def stale_words(blob):
    return [i for i in range(0, len(blob), 4) if struct.unpack_from("<I", blob, i)[0] == STALE]


def test_a_matrix_output_starts_with_no_stale_words_in_pru_memory(fppd):
    """A BBBMatrix output started on PRU memory that still holds an earlier
    run's words (both cores' data RAM filled with 0xDEADBEEF before fppd
    starts) leaves none of them there: run() clears the
    memories once the core runs, so the program never reads a stale
    command, response or brightness word. The fake runs no PRU code, so
    what is cleared is fppd's doing.

    Regression: 07febb1e0. PRU memory was used as it was found; the commit
    made fppd clear it to zero before use (the clear is in run() now).
    """
    pru = FakePruss(fppd)
    pru.fill_ram(STALE)
    octoscroller()
    fppd.write("config/channeloutputs.json", matrix_config())
    pru.start()
    fppd.wait_for(lambda: pru.starts(0) and pru.starts(1), timeout=60,
                  what="the matrix's PRUs to start")
    time.sleep(2)
    # (the shared RAM is not the matrix's: it maps no shared memory)
    left = {name: stale_words(blob) for name, blob in (
        ("PRU0 data RAM", pru.data_ram(0)), ("PRU1 data RAM", pru.data_ram(1)))}
    assert not any(left.values()), {k: (len(v), [hex(o) for o in v[:4]]) for k, v in left.items()}


VIRTUAL_EEPROM = "/home/fpp/media/config/cape-eeprom.bin"


@pytest.fixture
def no_virtual_eeprom():
    """No virtual cape EEPROM while the test runs.  fppd reads it from the
    hard-coded /home/fpp/media, not the test's media, and a device that has a
    signed one (the CI BeagleBone's K16A-B) is licensed for its outputs."""
    saved = VIRTUAL_EEPROM + ".fpp-tests"
    had = os.path.exists(VIRTUAL_EEPROM)
    if had:
        os.replace(VIRTUAL_EEPROM, saved)
    try:
        yield
    finally:
        if had:
            os.replace(saved, VIRTUAL_EEPROM)


def unlicensed_strings(fppd):
    """A BBB48String output on an unsigned cape (no virtual EEPROM: see
    no_virtual_eeprom), licensed for no outputs: port 1 of 60 pixels, port 2
    of exactly 50 and port 3 of 10."""
    pins, _ = string_pins()
    write_string_cape("TestLicence", {"outputs": [{"pin": p} for p in pins[:3]]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestLicence",
        [pixel_output(0, 60, 0), pixel_output(1, 50, 180), pixel_output(2, 10, 330)]))
    FakePruss(fppd).start()


def test_the_unlicensed_warning_names_only_the_ports_over_fifty(fppd, no_virtual_eeprom):
    """With no licence, the warning that BBB48String is licensed for 0
    outputs names port 1 (60 pixels) and not port 2 (exactly 50) or port 3.

    Regression: b3546bd69. A port cut to 50 pixels got no warning, so the
    strings were short with nothing in the UI to say why; the same commit
    let a port of exactly 50 through (the check was "50 <= pixelCount").
    """
    unlicensed_strings(fppd)
    w = [x for x in warnings_of(fppd) if "BBB48String is licensed for" in x]
    assert w and w[0].startswith("BBB48String is licensed for 0 outputs") and \
        w[0].endswith("Output(s): 1"), (warnings_of(fppd), fppd.tail())



def test_an_unlicensed_port_sends_only_fifty_pixels(fppd, no_virtual_eeprom):
    """With no licence, a 100 pixel string on port 1 lit white reaches the
    PRU as 50 pixels: its lane of the frame in DDR is 0xFF for 150 bytes and
    zero after, while port 2's 40 pixels (under the limit) fill 120 bytes.

    Regression: 339b9e991, which added the clamp (an unlicensed port past
    m_licensedOutputs keeps 50 pixels and its channel count is cut to
    match). At that commit the licence was forced to 48 outputs ("until
    vouchers can be issued"), so the red is the clamp taken out of master:
    lane 0 then carried all 300 bytes.
    """
    pru = FakePruss(fppd)
    fppd.settings(LogLevel_ChannelOut="info")
    pins, _ = string_pins()
    write_string_cape("TestClamp", {"outputs": [{"pin": p} for p in pins[:2]]})
    fppd.write("config/co-bbbStrings.json", strings_config(
        "BBB48String", "TestClamp", [pixel_output(0, 100, 0), pixel_output(1, 40, 300)]))
    pru.start()
    region = ddr_region(fppd, "BBB48String")
    assert region, fppd.tail()
    fppd.command("Test Start", "1000", "RGB Single Color", "1-420", "#FFFFFF")
    time.sleep(3)
    lanes = 4  # two strings round up to four lanes
    ddr = pru.ddr(region[0], region[1] - region[0])
    half = (region[1] - region[0]) // 2
    lit = []
    for off in range(0, half, 4096):
        if ddr[off] == 0xFF:
            lit.append([sum(1 for b in range(300) if ddr[off + b * lanes + lane] == 0xFF)
                        for lane in range(lanes)])
    fppd.command("Test Stop")
    assert lit, [ddr[o:o + 16].hex() for o in range(0, half, 4096)][:8]
    assert all(n == [150, 120, 0, 0] for n in lit), \
        f"bytes lit per lane in each frame: {lit} (want [150, 120, 0, 0])"


def test_a_string_pinout_carried_only_by_the_cape_eeprom_drives_the_output(fppd):
    """A cape whose string pinout is only in its EEPROM (an unsigned
    virtual one, holding strings/TestEeprom.json; no file of that name
    under /opt/fpp/capes or media/tmp): the BBB48String output reads it
    and starts, and two strings of 10 and 20 pixels lit white reach the
    frame in DDR as lane 0 for 30 bytes and lane 1 for 60.

    Regression: c27957caf (its string-config half: CapeUtils keeps the
    EEPROM's files and getStringConfig() reads strings/<subType>.json from
    them). BBB48String looked only for media/tmp/strings/<subType>.json,
    which only cape detection at boot writes, and /opt/fpp/capes: "No output
    pin configuration for TestEeprom", and nothing started.
    """
    if not os.path.isdir(os.path.dirname(VIRTUAL_EEPROM)):
        pytest.skip("no /home/fpp/media here")
    pins, _ = string_pins()
    pinout = {"name": "TestEeprom", "outputs": [{"pin": p} for p in pins[:2]]}
    saved = VIRTUAL_EEPROM + ".fpp-tests"
    had = os.path.exists(VIRTUAL_EEPROM)
    if had:
        os.replace(VIRTUAL_EEPROM, saved)
    try:
        with open(VIRTUAL_EEPROM, "wb") as f:
            f.write(ee.image(ee.cape_info(), files={"strings/TestEeprom.json": pinout}))
        pru = FakePruss(fppd)
        fppd.settings(LogLevel_ChannelOut="info")
        fppd.write("config/co-bbbStrings.json", strings_config(
            "BBB48String", "TestEeprom", [pixel_output(0, 10, 0), pixel_output(1, 20, 30)]))
        pru.start()
        for d in (os.path.join(cape_dir(), "strings"), "/home/fpp/media/tmp/strings"):
            assert not os.path.exists(os.path.join(d, "TestEeprom.json")), d
        fppd.wait_for(lambda: pru.starts(1), timeout=60,
                      what=f"the string output to start\n{fppd.tail()}")
        region = ddr_region(fppd, "BBB48String")
        assert region, fppd.tail()
        fppd.command("Test Start", "1000", "RGB Single Color", "1-90", "#FFFFFF")
        time.sleep(3)
        lanes = 4
        expect = bytes(0xFF if (lane == 0 and b < 30) or (lane == 1 and b < 60) else 0
                       for b in range(60) for lane in range(lanes))
        ddr = pru.ddr(region[0], region[1] - region[0])
        half = (region[1] - region[0]) // 2
        assert any(ddr[off:off + len(expect)] == expect for off in range(0, half, 4096)), \
            [ddr[o:o + 16].hex() for o in range(0, half, 4096)][:8]
        fppd.command("Test Stop")
    finally:
        if had:
            os.replace(saved, VIRTUAL_EEPROM)
        else:
            os.remove(VIRTUAL_EEPROM)
