"""What a pixel string port puts on the wire: PixelString's output buffer,
as the string drivers (DPIPixels, BBShiftString, BBB48String) bit-flip it
onto their pins, in normal running and under the string testers.

The port is a pixel string output built for the scenario
(tools/pixelstringdump.cpp, loaded as a plugin) that writes each port's
bytes to a file every frame, so this runs anywhere -- no cape, no PRU. It
goes in the strings config the build reads (a BeagleBone's is its own).
"""

import os
import time

import throw_plugin


def port_config(fppd, pixels, start=0, protocol="ws2811", nulls=0, end_nulls=0, **extra):
    c = {"portNumber": 0, "protocol": protocol,
         "dumpFile": os.path.join(fppd.media, "tmp", "port1.bin"),
         "virtualStrings": [{
             "description": "port1", "startChannel": start, "pixelCount": pixels,
             "groupCount": 0, "reverse": 0, "colorOrder": "RGB", "nullNodes": nulls,
             "endNulls": end_nulls, "zigZag": 0, "brightness": 100, "gamma": "1.0"}]}
    c.update(extra)
    return c


def outputs(port):
    vs = port["virtualStrings"][0]
    return {"channelOutputs": [{
        "type": "PixelStringDump", "enabled": 1, "startChannel": 1,
        "channelCount": vs["startChannel"] + vs["pixelCount"] * 3, "outputCount": 1,
        "outputs": [port]}]}


def wire(fppd):
    try:
        with open(os.path.join(fppd.media, "tmp", "port1.bin"), "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


def start(fppd, port):
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    fppd.write(fppd.strings_config, outputs(port))
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()


def test_the_string_testers_leave_null_pixels_dark(fppd):
    # Also guards 29809ca92: end nulls come after the pixels and stay dark.
    """A port of 10 pixels after 2 null pixels, with 1 more at the end: the
    port number, pixel count and fade string tests each light the 10 real
    pixels and leave the 3 nulls at zero.

    Regression: 3b5a24b8c. The testers ignored the null nodes and wrote
    their pattern from the first byte, so the nulls were lit and every real
    pixel's test value landed 2 pixels late.

    The port's 13 pixels (39 bytes) also guard 956ef09d0: the channel count
    added the start nulls a second time in place of the end nulls.
    """
    start(fppd, port_config(fppd, 10, nulls=2, end_nulls=1))
    for test in ("1", "2", "7"):  # port number, pixel count by port, fade white
        fppd.command("Test Start", "1000", "Output Specific", "--ALL--", test)

        def lit():
            data = wire(fppd)
            return data if data and len(data) == 39 and any(data[6:36]) else None
        data = fppd.wait_for(lit, timeout=15, interval=0.2, what=f"test {test} on the port")
        assert data[:6] == bytes(6) and data[36:] == bytes(3), (test, data.hex(" "))
        fppd.command("Test Stop")
        time.sleep(1)


def test_a_tm1814_port_leads_with_its_constant_current_words(fppd):
    """A TM1814 port of 4 pixels puts the C1/C2 constant current words
    ahead of its pixel data -- 38 mA, level 63 on all four channels and
    then its complement -- and, as a TM18xx line idles high, the whole
    frame is inverted: C1/C2 and then 255 minus each channel.

    Regression: 5b4a92f11. The port's protocol was saved by the UI but
    never read: a TM1814 string got plain ws2811 data, no C1/C2 (so the
    parts sat at their 6.5 mA floor) and an uninverted line.

    Also d957beb00: the channel map's per-string length, which the wire
    bytes are copied through; with it zero nothing reaches the buffer.
    """
    start(fppd, port_config(fppd, 4, protocol="tm1814"))
    fppd.request("PUT", "/overlays/range/1-12", {"Value": 0x40})
    fppd.wait_for(lambda: (d := wire(fppd)) and len(d) >= 12 and d[-1] in (0x40, 0xBF), timeout=10,
                  what=f"the channels on the wire (last {wire(fppd)!r})")
    data = wire(fppd)
    assert data == bytes([0xC0] * 4 + [0x3F] * 4 + [0xBF] * 12), data.hex(" ")


def test_a_16_bit_protocol_sends_two_bytes_a_channel_on_the_full_range_curve(fppd):
    """A UCS8903 port, a 16 bit part, sends each channel as two bytes, high
    byte first, with brightness and gamma worked out over the full 16 bit
    range: 50% at gamma 2 of 255, 128 and 3 is 32768, 8256 and 5. An 8 bit
    curve widened afterwards would lose the dimmest step altogether.

    Coverage, not a red check: no fix is behind it."""
    p = port_config(fppd, 2, protocol="ucs8903")
    p["virtualStrings"][0].update(brightness=50, gamma="2.0")
    start(fppd, p)
    levels = [255, 128, 3]
    for ch, v in enumerate(levels, 1):
        fppd.request("PUT", f"/overlays/range/{ch}-{ch}", {"Value": v})
    want = [50 * 655.35 * (v / 255) ** 2 for v in levels] + [0, 0, 0]

    def sent():
        d = wire(fppd)
        got = [int.from_bytes(d[i:i + 2], "big") for i in range(0, len(d), 2)] if d else []
        return len(got) == 6 and all(abs(g - w) <= 1 for g, w in zip(got, want))
    try:
        fppd.wait_for(sent, timeout=10, what="the 16 bit levels")
    except TimeoutError:
        raise AssertionError(f"on the wire: {(wire(fppd) or b'').hex(' ')}, wanted {want}") from None


def test_the_port_number_test_cycles_red_green_blue(fppd):
    """The port number test lights the pixels beyond the port's number in
    turn red, green and blue, in that order, and the port's own pixels
    white.

    Regression: 9e17aab9f. The cycle ran green, red, blue, against the
    convention of every other test.

    Also 690d75bfc: the port number test is the string tester behind Output
    Specific test 1 (PixelStringTester::getPixelStringTester()); with test 1
    pointed at another tester this pattern is not on the wire."""
    start(fppd, port_config(fppd, 4))
    fppd.command("Test Start", "1000", "Output Specific", "--ALL--", "1")
    seen = []

    def colours():
        data = wire(fppd)
        if data and len(data) >= 12 and data[0:3] == bytes((255, 255, 255)) and any(data[3:6]):
            px = data[3:6]
            if not seen or seen[-1] != px:
                seen.append(px)
        return len(seen) >= 4 or None
    fppd.wait_for(colours, timeout=20, interval=0.1, what="the colours to cycle")
    fppd.command("Test Stop")
    assert seen[:3] == [bytes((255, 0, 0)), bytes((0, 255, 0)), bytes((0, 0, 255))], [s.hex() for s in seen]


def models(fppd):
    return {m["Name"]: m for m in fppd.get("/overlays/models")}


def test_an_auto_created_model_counts_the_pixels_a_group_count_shows(fppd):
    """A string of 30 pixels with a group count of 3 gets an overlay model
    of 30 channels worth of pixels (10 pixels, shown 3 times each), not 90.

    Regression: 0a2e7bb8c. The model's size ignored the group count."""
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    p = port_config(fppd, 30)
    p["virtualStrings"][0]["groupCount"] = 3
    p["virtualStrings"][0]["description"] = "Grouped"
    fppd.write(fppd.strings_config, outputs(p))
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    m = fppd.wait_for(lambda: models(fppd).get("Grouped"), what="the auto-created model")
    assert m["ChannelCount"] == 30, m


def test_a_strings_auto_model_leaves_a_users_model_of_that_name_alone(fppd):
    """A user's overlay model named like a virtual string is left as the user
    defined it, and no second model is even tried: nothing is logged about the
    name being taken.

    Regression: 8536bbe8f. The auto models were created without checking for
    the name. PixelOverlayManager::addModel() now keeps the first definition of
    a name, so the user's model survives either way, and the warning is what
    shows the auto model was attempted."""
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    fppd.write(fppd.strings_config, outputs(port_config(fppd, 10)))
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": [{
        "Name": "port1", "Type": "Channel", "StartChannel": 1001, "ChannelCount": 150,
        "ChannelCountPerNode": 3, "Orientation": "horizontal", "StartCorner": "TL",
        "StringCount": 1, "StrandsPerString": 1}]})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    m = fppd.wait_for(lambda: models(fppd).get("port1"), what="the user's model")
    # The strings are set up after the models load, and only then would the
    # warning be logged; a frame on the wire shows they have been.
    fppd.wait_for(lambda: wire(fppd), what="the port's first frame")
    assert m["StartChannel"] == 1001 and m["ChannelCount"] == 150, m
    assert "already exists" not in fppd.log(), fppd.tail()


def test_unnamed_virtual_strings_get_lettered_model_names(fppd):
    """A port of three unnamed virtual strings gets overlay models named
    String-1A-1, String-1A-2, String-1A-3.

    Regression: d19d3c7d4. The names were String-1-1.. with no letter, so
    the strings of different receivers on a port could not be told apart."""
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    p = port_config(fppd, 10)
    vs = p["virtualStrings"][0]
    vs["description"] = ""
    p["virtualStrings"] = [dict(vs, startChannel=i * 30) for i in range(3)]
    fppd.write(fppd.strings_config, {"channelOutputs": [{
        "type": "PixelStringDump", "enabled": 1, "startChannel": 1, "channelCount": 90,
        "outputCount": 1, "outputs": [p]}]})
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    fppd.wait_for(lambda: len(models(fppd)) >= 3, what="the auto-created models")
    names = sorted(n for n in models(fppd) if n.startswith("String-1"))
    assert names == ["String-1A-1", "String-1A-2", "String-1A-3"], names


def test_an_auto_created_model_with_a_string_missing_is_still_made(fppd):
    """Virtual strings named "Arch-str-1" and "Arch-str-3", with no string 2,
    give one overlay model, Arch, across both: fppd starts, and the model is
    three strings wide less the one that isn't there.

    Regression: 91f81637d. The model's strings are collected by their -str-N
    index, which leaves a null in the list for the missing one; reading its
    start channel faulted while fppd created the auto models.
    """
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    p = port_config(fppd, 10)
    vs = p["virtualStrings"][0]
    p["virtualStrings"] = [dict(vs, description="Arch-str-1", startChannel=0),
                           dict(vs, description="Arch-str-3", startChannel=60)]
    fppd.write(fppd.strings_config, {"channelOutputs": [{
        "type": "PixelStringDump", "enabled": 1, "startChannel": 1, "channelCount": 90,
        "outputCount": 1, "outputs": [p]}]})
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    m = fppd.wait_for(lambda: models(fppd).get("Arch"), what="the auto-created model")
    assert (m["StartChannel"], m["ChannelCount"]) == (1, 90), m
    assert m["StringCount"] == 2, m


def test_a_v2_smart_receiver_chain_has_a_ten_channel_gap_between_receivers(fppd):
    """A port with two v2 smart receivers of 2 pixels each (differentialType
    5) puts a 10 channel gap between the receivers' data: 6 bytes, the gap,
    6 bytes.

    Regression: a5b872416. Newer receivers need a smaller gap than the 15
    channels the first v2 support used, so the second receiver's data
    started 5 bytes late.
    """
    port = port_config(fppd, 2, differentialType=5)
    port["virtualStringsB"] = [dict(port["virtualStrings"][0], description="b", startChannel=6)]
    start(fppd, port)
    fppd.request("PUT", "/overlays/range/1-12", {"Value": 0x55})
    fppd.wait_for(lambda: (d := wire(fppd)) and d[-1:] == b"\x55", timeout=10,
                  what=f"the channels on the wire ({wire(fppd)!r})")
    data = wire(fppd)
    assert len(data) == 6 + 10 + 6, f"{len(data)} bytes: {data.hex(' ')}"
    assert data[:6] == bytes([0x55] * 6) and data[16:] == bytes([0x55] * 6), data.hex(" ")
    assert data[6:16] == bytes(10), data.hex(" ")


def test_a_smart_receivers_marker_strings_get_no_auto_model(fppd):
    """A port with two v2 smart receivers gets overlay models for the strings
    it was given and nothing for the marker string fppd puts between the
    receivers (it stands for the gap on the wire and covers no channels
    anyone configured).

    Regression: 666f3b3fb. Every virtual string was given a model, so the
    gap marker showed up as a model named String-1B-1.
    """
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    p = port_config(fppd, 2, differentialType=5)
    p["virtualStrings"][0]["description"] = "first"
    p["virtualStringsB"] = [dict(p["virtualStrings"][0], description="third", startChannel=6)]
    fppd.write(fppd.strings_config, {"channelOutputs": [{
        "type": "PixelStringDump", "enabled": 1, "startChannel": 1, "channelCount": 12,
        "outputCount": 1, "outputs": [p]}]})
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    fppd.wait_for(lambda: {"first", "third"} <= set(models(fppd)), what="the auto-created models")
    time.sleep(1)
    assert sorted(models(fppd)) == ["first", "third"], sorted(models(fppd))


def test_an_empty_middle_smart_receiver_leaves_the_output_enabled_and_gets_no_model(fppd):
    """A port with three v2 smart receivers whose middle receiver has no
    strings gets models for the real strings only.  fppd fills the empty
    receiver with a one-pixel placeholder parked on the off channel; it must
    not get a model, which would sit past the last channel and make fppd
    disable the whole output ("channels ... outside 1-8388608").

    Regression: the auto-model pass created a model for the placeholder.
    Fixed by c579b82b4.  Since the overlay model refuses a model past the
    last channel, the output stays enabled without the fix, but fppd still
    makes the placeholder's model and logs it as not usable, so the check is
    that it no longer tries.
    """
    throw_plugin.install(fppd, source="pixelstringdump.cpp", name="PixelStringDump")
    p = port_config(fppd, 2, differentialType=6)
    p["virtualStrings"][0]["description"] = "first"
    p["virtualStringsB"] = []
    p["virtualStringsC"] = [dict(p["virtualStrings"][0], description="third", startChannel=6)]
    fppd.write(fppd.strings_config, {"channelOutputs": [{
        "type": "PixelStringDump", "enabled": 1, "startChannel": 1, "channelCount": 12,
        "outputCount": 1, "outputs": [p]}]})
    fppd.write("config/model-overlays.json", {"autoCreate": True, "models": []})
    fppd.settings(DisableFakeNetworkBridges="1")
    fppd.start()
    fppd.wait_for(lambda: {"first", "third"} <= set(models(fppd)), what="the auto-created models")
    time.sleep(1)
    assert sorted(models(fppd)) == ["first", "third"], sorted(models(fppd))
    refused = [l for l in fppd.log().splitlines() if "is not usable" in l or "was not created" in l]
    assert not refused, "fppd made a model for the placeholder: " + " | ".join(refused)
