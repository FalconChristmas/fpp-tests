"""setupAudio's PipeWire config decisions at boot, on a USB sound card the
fppinit sandbox fakes (fakesys.c serves /proc/asound): which files it writes,
what it leaves alone on the next boot, and whether it restarts the stack.

Each boot is a sandbox run of its own; what one run left in /etc is planted
for the next, as a box carries it from one boot to the next
(test_fppinit_audio_cards.py does the same on a real card).
A running fpp-pipewire is told to the stub systemctl by service().
"""

import json
import os
import re
import stat

from fppinit import fppinit  # noqa: F401 -- the fixture
from test_audio_boot_cards import fake_boards
from test_fppinit_audio_cards import CARRIED, GROUPS, RULES, SINKS, set_setting
from test_fppinit_boot_misc import USB_CARD

CARRY = CARRIED + ("/etc/pipewire/pipewire.conf.d/96-fpp-input-groups.conf",)


def usb_box(sb):
    maps = fake_boards(sb, cards=USB_CARD)
    sb.stub_output("aplay", "-l", "**** List of PLAYBACK Hardware Devices ****\n"
                   "card 0: Device [USB Audio Device], device 0: USB Audio [USB Audio]\n"
                   "  Subdevices: 1/1\n  Subdevice #0: subdevice #0\n")
    sb.stub_output("aplay", "hw:Device", 'HW Params of device "hw:Device":\n--------------------\n'
                   "ACCESS:  MMAP_INTERLEAVED RW_INTERLEAVED\nFORMAT:  S16_LE\nSUBFORMAT:  STD\n"
                   "SAMPLE_BITS: 16\nFRAME_BITS: 32\nCHANNELS: 2\nRATE: [8000 192000]\n"
                   "PERIOD_SIZE: [80 131072]\nBUFFER_SIZE: [80 131072]\n--------------------\n")
    sb.stub_output("amixer", "scontrols", "Simple mixer control 'PCM',0\n")
    sb.stub_output("pactl", "list", "1\tfpp_alsa_device\tPipeWire\ts16le 2ch 44100Hz\tSUSPENDED\n")
    set_setting(sb, AudioOutput="Device", MediaBackend="pipewire-simple")
    sb.root_file("/.dockerenv", None)
    # What a configured machine's own boots wrote is not this box's.
    sb.clear("/etc/pipewire/pipewire.conf.d/9[4-7]-fpp-*.conf", RULES)
    return maps


def boot(sb, maps):
    r = sb._run(["env", "LD_PRELOAD=/fpp-test-media/fakesys.so", "FAKESYS=" + maps,
                 "ASAN_OPTIONS=verify_asan_link_order=0:detect_leaks=0", "/opt/fpp/src/fppinit", "setupAudio"],
                timeout=300, media_home=True)
    out = r.stdout + r.stderr
    assert "AddressSanitizer" not in out and "terminate called" not in out and r.returncode == 0, out[-3000:]
    return out


def carry(sb):
    """Plant every file the last run left under /etc/pipewire and
    /etc/wireplumber (configs, the linking hook) for the next run, which
    also starts without those the last one deleted."""
    for top in ("etc/pipewire", "etc/wireplumber", "usr/share/wireplumber"):
        for root, _, files in os.walk(os.path.join(sb.upper, top)):
            for f in files:
                path = os.path.join(root, f)
                dest = "/" + os.path.relpath(path, sb.upper)
                if stat.S_ISCHR(os.lstat(path).st_mode):
                    # the overlay's mark for a file that the run deleted
                    sb.root_file(dest, None)
                    continue
                with open(path, errors="replace") as fh:
                    sb.root_file(dest, fh.read())


def test_a_card_with_a_static_adapter_is_suppressed_in_wireplumbers_monitor(fppinit):
    """setupAudio writes 50-fpp-suppress-alsa-dupes.conf, which disables the
    ALSA monitor's own device for each card FPP already has a static
    fpp_alsa_* adapter for, matched on api.alsa.card.name (the card's short
    name, which is set when the rules run).

    Regression: a7ec08c4a. WirePlumber made a second node on the same PCM,
    it won the default-sink election and failed to open (EBUSY), and every
    stream on the box hung forever."""
    out = boot(fppinit, usb_box(fppinit))
    rules = fppinit.written(RULES) or ""
    assert 'matches = [ { api.alsa.card.name = "USB Audio Device" } ]' in rules, f"{rules}\n{out[-2000:]}"
    assert "device.disabled = true" in rules, rules
    assert 'node.name = "fpp_alsa_device"' in (fppinit.written(SINKS) or ""), "no static adapter, so this proves nothing"


def php_calls(sb):
    return sb.media_file("tmp/php.log") if sb.media_exists("tmp/php.log") else ""


def second_boot(sb, maps):
    """The box after a first boot, with its stack running: what the first
    boot wrote is in /etc, and php is a recorder."""
    boot(sb, maps)
    carry(sb)
    sb.service("fpp-pipewire", active=True)
    sb.root_file("/usr/bin/php", "#!/bin/sh\necho php $* >> /fpp-test-media/tmp/php.log\n")
    sb.write("tmp/php.log", "")


def test_a_second_boot_with_an_unchanged_pipewire_config_restarts_nothing_and_runs_no_php(fppinit):
    """With the config the first boot wrote still in place and PipeWire
    running, the next setupAudio leaves the stack alone: no restart of
    fpp-pipewire and no PHP regeneration. With a setting changed that the cached
    groups config bakes in (passive sinks), it does regenerate.

    Regressions: db853ceb8 (an unchanged config no longer reconfigures and
    restarts PipeWire) and 2ac7a28eb (the check that the config would not
    change is made in C++, so PHP is not forked on every boot)."""
    maps = usb_box(fppinit)
    second_boot(fppinit, maps)
    out = boot(fppinit, maps)
    assert "unchanged since boot; skipping restart" in out, out[-2500:]
    assert not [c for c in fppinit.calls() if c.startswith("systemctl restart fpp-pipewire")], fppinit.calls()
    assert php_calls(fppinit) == "", php_calls(fppinit)

    carry(fppinit)
    set_setting(fppinit, PipeWirePassiveSinks="0")  # the cached conf no longer says what the setting does
    out = boot(fppinit, maps)
    assert "regenerate_pipewire_groups" in php_calls(fppinit), f"a changed config was not regenerated:\n{out[-2500:]}"


def adapter(sb, name):
    """The arguments of one adapter in 95-fpp-alsa-sink.conf, as {key: value}."""
    text = sb.written(SINKS) or ""
    for block in text.split("{ factory = adapter")[1:]:
        args = dict(re.findall(r"^\s*([\w.]+) = (.+?)\s*$", block, re.M))
        if args.get("node.name") == f'"{name}"':
            return {k: v.strip('"') for k, v in args.items()}
    raise AssertionError(f"no {name} adapter in:\n{text}")


def test_a_card_pipewire_is_playing_on_keeps_its_format_and_channels(fppinit):
    """setupAudio runs with the card already open (PipeWire holds it, so a
    probe gets "resource busy"): the adapter is written for the format and
    channel count the card is running at, from /proc/asound, and not for
    16-bit stereo or not at all.

    A cape or USB card that was probed at 32 bits and eight channels would
    otherwise lose its other six, or its sound, each time audio is set up
    again on a running player."""
    maps = usb_box(fppinit)
    fppinit.stub_output("aplay", "hw:Device", "aplay: main:850: audio open error: Device or resource busy\n")
    sub = os.path.join(fppinit.state, "asound", "card0", "pcm0p", "sub0")
    os.makedirs(sub)
    with open(os.path.join(sub, "hw_params"), "w") as f:
        f.write("access: MMAP_INTERLEAVED\nformat: S32_LE\nsubformat: STD\nchannels: 8\n"
                "rate: 48000 (48000/1)\nperiod_size: 1024\nbuffer_size: 32768\n")
    out = boot(fppinit, maps)
    sink = adapter(fppinit, "fpp_alsa_device")
    assert (sink["audio.format"], sink["audio.channels"]) == ("S32LE", "8"), f"{sink}\n{out[-2000:]}"


def test_a_usb_card_gets_every_playback_channel_and_its_microphone(fppinit):
    """A USB interface whose probe answers for its stereo mode only, with a
    six-channel playback mode and an eight-channel capture one in
    /proc/asound/card0/stream0: the output gets six channels. Its input gets
    a source of its own, with the fewest channels the card captures."""
    maps = usb_box(fppinit)
    os.makedirs(os.path.join(fppinit.state, "asound", "card0"))
    with open(os.path.join(fppinit.state, "asound", "card0", "stream0"), "w") as f:
        f.write("USB Audio Device at usb-1 : USB Audio\n\nPlayback:\n  Status: Stop\n"
                "  Interface 1\n    Altset 1\n    Format: S16_LE\n    Channels: 2\n"
                "  Interface 1\n    Altset 2\n    Format: S16_LE\n    Channels: 6\n\n"
                "Capture:\n  Status: Stop\n  Interface 2\n    Altset 1\n    Format: S16_LE\n    Channels: 8\n")
    fppinit.stub_output("arecord", "-l", "**** List of CAPTURE Hardware Devices ****\n"
                        "card 0: Device [USB Audio Device], device 0: USB Audio [USB Audio]\n")
    fppinit.stub_output("arecord", "hw:Device", 'HW Params of device "hw:Device":\n--------------------\n'
                        "FORMAT:  S16_LE\nCHANNELS: [1 8]\nRATE: [8000 48000]\n--------------------\n")
    out = boot(fppinit, maps)
    assert adapter(fppinit, "fpp_alsa_device")["audio.channels"] == "6", out[-2000:]
    source = adapter(fppinit, "fpp_alsain_device")
    assert (source["media.class"], source["audio.channels"]) == ("Audio/Source", "1"), source
    assert source["api.alsa.path"] == "hw:Device", source


def test_input_groups_and_vban_streams_come_back_after_an_os_upgrade(fppinit):
    """An OS upgrade leaves the media directory and starts /etc afresh: on a
    player with PipeWire groups (the Advanced backend) the boot puts the
    saved output groups, input groups and VBAN configs back where PipeWire
    reads them. When the last VBAN stream has since been deleted, the next
    boot takes its config away, restarts PipeWire to drop it, and keeps the
    input groups."""
    groups, vban = CARRY[-1], "/etc/pipewire/pipewire.conf.d/94-fpp-vban.conf"
    maps = usb_box(fppinit)
    set_setting(fppinit, MediaBackend="pipewire")
    # the regeneration PHP would write the groups again from their JSON
    fppinit.root_file("/usr/bin/php", "#!/bin/sh\nexit 0\n")
    for path in (GROUPS, groups, vban):
        fppinit.root_file(path, None)
    fppinit.write("config/pipewire-audio-groups.json", {"groups": []})
    fppinit.write("config/pipewire-audio-groups.conf", "# my output groups\n")
    fppinit.write("config/pipewire-input-groups.conf", "# my input groups\n")
    fppinit.write("config/pipewire-vban.conf", "# my streams\n")
    boot(fppinit, maps)
    assert fppinit.written(GROUPS) == "# my output groups\n"
    assert fppinit.written(groups) == "# my input groups\n"
    assert fppinit.written(vban) == "# my streams\n"

    carry(fppinit)
    fppinit.service("fpp-pipewire", active=True)
    os.unlink(os.path.join(fppinit.media, "config", "pipewire-vban.conf"))
    out = boot(fppinit, maps)
    assert fppinit.written(vban) is None, "the deleted stream's config is still loaded"
    assert fppinit.written(groups) == "# my input groups\n"
    assert [c for c in fppinit.calls() if c.startswith("systemctl restart fpp-pipewire")], out[-2500:]


def test_a_route_gets_its_own_level_beside_one_of_a_longer_name(fppinit):
    """Input groups "Mix 2" (route at 60%) and "Mix" (route at 30%) into one
    output group: at boot each route's stream is set to its own level.

    Regression: fpp c11650cc1b. The streams of "Mix" were looked for by how
    their names begin, which is also how those of "Mix 2" do, so the route of
    "Mix 2" was set to 60% and then to 30%."""
    maps = usb_box(fppinit)
    set_setting(fppinit, MediaBackend="pipewire")
    fppinit.root_file("/usr/bin/php", "#!/bin/sh\nexit 0\n")
    fppinit.write("config/pipewire-audio-groups.json", {"groups": [
        {"id": 1, "name": "Yard", "enabled": True, "channels": 2, "members": []}]})
    fppinit.write("config/pipewire-input-groups.json", {"inputGroups": [
        {"id": n, "name": name, "enabled": True, "channels": 2, "outputs": [1],
         "routing": {"1": {"volume": level}}, "members": []}
        for n, name, level in ((2, "Mix 2", 60), (1, "Mix", 30))]})
    fppinit.stub_output("pw-dump", "", json.dumps([
        {"id": i, "type": "PipeWire:Interface:Node", "info": {"props": {
            "node.name": f"output.fpp_input_{bus}_fpp_group_yard", "node.target": "fpp_group_yard"}}}
        for i, bus in ((51, "mix"), (52, "mix_2"))]))
    out = boot(fppinit, maps)
    sets = [c for c in fppinit.calls() if c.startswith("pw-cli set-param")]
    assert sets == ["pw-cli set-param 52 Props { channelVolumes: [ 0.6, 0.6 ] }",
                    "pw-cli set-param 51 Props { channelVolumes: [ 0.3, 0.3 ] }"], out[-3000:]


def regenerate(sb):
    """scripts/regenerate_pipewire_groups as a boot runs it, as root."""
    r = sb._run(["php", "-d", "short_open_tag=1", "/opt/fpp/scripts/regenerate_pipewire_groups", "--force"],
                media_home=True)
    return r.returncode, r.stdout + r.stderr


def test_regenerating_the_groups_at_boot_leaves_them_the_users_and_whole(fppinit):
    """The boot resolves a group's sound card to its sink and stores that in
    the user's groups file, as root: the file keeps its owner, so the web UI
    can still save it, and everything else in it. The config is written for
    PipeWire. A groups file cut short leaves that config alone.

    Coverage, not a red check: no fix is behind it."""
    path = os.path.join(fppinit.media, "config", "pipewire-audio-groups.json")
    member = {"cardId": "Device", "channels": 2, "volume": 61, "channelMapping": None}
    group = {"id": 1, "name": "Yard", "enabled": True, "channels": 2, "volume": 74, "members": [member]}
    set_setting(fppinit, MediaBackend="pipewire")
    fppinit.clear("/etc/pipewire/pipewire.conf.d/9[4-7]-fpp-*.conf")
    fppinit.root_file("/etc/pipewire/pipewire.conf.d/.keep", "")
    fppinit.root_file("/usr/bin/pw-dump", "#!/bin/sh\ncat << 'E'\n" + json.dumps([{
        "id": 40, "type": "PipeWire:Interface:Node",
        "info": {"state": "idle", "props": {"node.name": "fpp_alsa_device", "media.class": "Audio/Sink",
                                            "audio.channels": 2}}}]) + "\nE\n")
    fppinit.write("config/pipewire-audio-groups.json", {"groups": [group]})
    os.chown(path, 1234, 1235)
    rc, out = regenerate(fppinit)
    assert rc == 2, f"exit {rc}, not 2 for a changed config\n{out}"
    stored = json.loads(fppinit.media_file("config/pipewire-audio-groups.json"))
    assert stored == {"groups": [dict(group, members=[dict(member, nodeTarget="fpp_alsa_device")])]}, out
    st = os.stat(path)
    assert (st.st_uid, st.st_gid) == (1234, 1235), f"the groups file now belongs to {st.st_uid}:{st.st_gid}"
    conf = fppinit.written(GROUPS)
    assert 'node.target = "fpp_alsa_device"' in conf, conf

    cached = fppinit.media_file("config/pipewire-audio-groups.conf")
    assert cached == conf
    fppinit.root_file(GROUPS, conf)
    text = json.dumps(stored)
    fppinit.write("config/pipewire-audio-groups.json", text[:len(text) // 2])
    rc, out = regenerate(fppinit)
    assert rc == 0, f"exit {rc}: the audio would be restarted for nothing\n{out}"
    assert fppinit.media_file("config/pipewire-audio-groups.conf") == cached
    assert fppinit.written(GROUPS) in (None, conf), "PipeWire's config was changed"
