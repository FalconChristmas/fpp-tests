"""MQTT: what a set/command message may carry, what is sent once the broker
is back after an outage, and two publish frequencies at once."""

import json
import os
import subprocess
import threading
import time

import plugin_build
import pytest

from show import status
from test_conditions import set_variable, variable
from test_mqtt_broker_state import BASE, connected, retained, through_relay
from test_mqtt_control import HOST, PORT, broker, publish
from test_mqtt_playlist_status_topics import _connected
from test_playlist_entries import pause, playlist


class _Recorder:
    """Subscribes to topics (under falcon/player/HOST/) at the broker itself,
    not through the relay, and notes when each message arrives. Monotonic
    times: a clock step must not look like a burst or a gap."""

    def __init__(self, *topics):
        self.got = []
        self.sub = subprocess.Popen(
            ["mosquitto_sub", "-h", "127.0.0.1", "-p", PORT, "-q", "1", "-F", "%r %t %x",
             *(a for t in topics for a in ("-t", f"{BASE}/{t}"))], stdout=subprocess.PIPE, text=True)
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self):
        for line in self.sub.stdout:
            retained, topic, payload = line.rstrip("\n").split(" ", 2)
            if retained == "0":
                self.got.append((time.monotonic(), topic.removeprefix(BASE + "/"), bytes.fromhex(payload).decode()))

    def stop(self):
        """(arrival, topic, payload) of each message sent since subscribing,
        without the retained ones the broker had."""
        self.sub.terminate()
        self.sub.wait(timeout=10)
        self.reader.join(timeout=10)
        self.sub.stdout.close()
        return self.got


def test_an_outage_is_not_replayed(fppd):
    """The broker is away for 35 s while fppd publishes its status every
    second, runs a command every second and sends an event (the MQTT command,
    not retained) to a new topic every second. Once it is back, the status and
    the last command go out once, and of the events only those of the last
    30 s.

    Regression: libmosquitto queued each of them, and all went out in one
    burst: a status for every second of the outage, and every command and
    event, however old. Fixed by e1a4e8058c.
    """
    with through_relay(fppd, MQTTStatusFrequency="1") as relay:
        relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
        got = _Recorder("fppd_status", "command/run", "events/#")
        start = time.monotonic()
        sent = []

        def one():
            n = len(sent)
            sent.append(time.monotonic())
            fppd.post("/command", set_variable("Out", n))
            fppd.command("MQTT", f"{BASE}/events/{n}", "x", "false")

        while time.monotonic() < start + 35:
            one()
            time.sleep(1)
        relay.restore()
        # The next retry can be 25 s away by now (1, 4, 9, 16 and 25 s).
        back = fppd.wait_for(lambda: connected(fppd) and time.monotonic(), timeout=60, interval=0.1,
                             what="fppd to reconnect")
        time.sleep(3)
        fppd.post("/command", set_variable("After", "now"))
        time.sleep(1)
        heard = got.stop()
    burst = [(topic, p) for t, topic, p in heard if t < back + 0.5]
    after = [json.loads(p)["args"][0] for t, topic, p in heard if topic == "command/run" and t > back + 0.5]
    assert after == ["After"], "control: a command after the outage is published"
    uptimes = [json.loads(p)["uptimeTotalSeconds"] for topic, p in burst if topic == "fppd_status"]
    assert 1 <= len(uptimes) <= 2, f"{len(uptimes)} statuses at once on reconnecting, uptimes {uptimes}"
    commands = [json.loads(p)["args"][0] for topic, p in burst if topic == "command/run"]
    assert len(commands) == 1, f"{len(commands)} commands of the outage arrived after it"
    events = {int(topic.rsplit("/", 1)[1]) for topic, _ in burst if topic.startswith("events/")}
    old = [n for n in events if sent[n] < back - 32]
    assert not old, f"events {sorted(old)} were over 30 s old when they were sent"
    recent = {n for n, t in enumerate(sent) if t > back - 28}
    assert recent <= events, f"events {sorted(recent - events)} of the last 30 s were lost"


def test_messages_sent_in_a_short_drop_arrive(fppd):
    """What MQTT commands send while the connection is briefly down goes out
    when it is back: every event (not retained), in order, and of a retained
    topic the newest. "bell" and "lamp" are the controls.

    Regression: only the newest message of each topic was kept, so the first
    of two events was lost, and an event also deleted the state its topic
    had. Fixed by 3a58d8a125.
    """
    with through_relay(fppd) as relay:
        relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
        got = _Recorder("lamp", "bell", "wled", "door")
        for topic, message, retain in [
                ("lamp", "ON", "true"), ("lamp", "OFF", "true"), ("bell", "ring", "false"),
                ("wled", "FX=1", "false"), ("wled", "A=128", "false"),
                ("door", "open", "true"), ("door", "knock", "false")]:
            fppd.command("MQTT", f"{BASE}/{topic}", message, retain)
        fppd.command("MQTT", "lights/#", "x", "false")  # not a topic to publish to
        relay.restore()
        fppd.wait_for(lambda: connected(fppd), timeout=30, interval=0.2, what="fppd to reconnect")
        time.sleep(1)
        log = fppd.log()
        heard = {}
        for _, topic, p in got.stop():
            heard.setdefault(topic, []).append(p)
    assert heard["bell"] == ["ring"]
    assert heard["lamp"][-1] == "OFF"
    assert heard["wled"] == ["FX=1", "A=128"]
    assert heard["door"] == ["open", "knock"]
    assert "Error running mosquitto_publish" in log, "the message to lights/# vanished"


def test_the_number_of_events_kept_in_an_outage_is_limited(fppd):
    """Of 520 events (messages not retained) sent while the broker is away,
    the last 500 go out once it is back.

    Regression: only the newest of a topic was kept, and before e1a4e8058c
    all of them, without a limit. Fixed by 3a58d8a125.
    """
    with through_relay(fppd) as relay:
        relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
        got = _Recorder("tick")
        for n in range(520):
            fppd.command("MQTT", f"{BASE}/tick", str(n), "false")
        relay.restore()
        fppd.wait_for(lambda: connected(fppd), timeout=60, interval=0.2, what="fppd to reconnect")
        fppd.wait_for(lambda: got.got and got.got[-1][2] == "519", timeout=10, what="the last event")
        ticks = [int(p) for _, _, p in got.stop()]
    # Fewer when it took over 30 s: those older than that are dropped.
    assert 1 < len(ticks) <= 500, f"{len(ticks)} events"
    assert ticks == list(range(520 - len(ticks), 520))


@pytest.mark.parametrize("noticed", ["when it is closed", "by the keepalive"])
def test_an_older_state_does_not_replace_a_newer_one(fppd, noticed):
    """The network stops passing data without closing the connection. One
    change of a retained state is sent before fppd notices, so libmosquitto
    has it and no answer to it, and one after. Once the broker is back, it
    ends up with the newer one. In the second case fppd's own
    keepalive has to notice: it isn't told that the broker has given up on it
    (after 95 s). That took 148 s here.

    Regression: the messages FPP held went out from inside the connect
    callback, and libmosquitto sends again what was never answered right
    after it, so the broker kept the older state. Fixed by 8f77e343b9.
    """
    with through_relay(fppd) as relay:
        got = _Recorder("lamp")
        relay.stall()
        stalled = time.monotonic()
        fppd.command("MQTT", f"{BASE}/lamp", "ON", "true")
        assert connected(fppd), "control: fppd has not noticed yet"
        if noticed == "when it is closed":
            relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=240, what="fppd to see the drop")
        print(f"seen after {time.monotonic() - stalled:.0f} s")
        fppd.command("MQTT", f"{BASE}/lamp", "OFF", "true")
        relay.restore()
        fppd.wait_for(lambda: connected(fppd), timeout=30, interval=0.2, what="fppd to reconnect")
        fppd.wait_for(lambda: len(got.got) >= 2, timeout=10, what="both messages")
        time.sleep(1)
        heard = [p for _, _, p in got.stop()]
        assert heard == ["ON", "OFF"], heard
        assert retained("lamp") == "OFF"


def load_publish_plugin(fppd):
    plugin_build.build_and_install(fppd, "mqttpublishplugin.cpp", "fpp-mqttpublish")


def test_a_plugin_is_not_told_that_a_held_message_failed(fppd):
    """PublishRaw() answers 1 for a message that waits for the broker, as it
    does for one that goes out at once, and the message arrives. For a QoS 0
    message, which is not kept, it answers 0.

    Regression: it answered 0, "failed", for a message that was sent later,
    so a plugin that tried again until it worked got it sent many times.
    Fixed by 7305734941.
    """
    load_publish_plugin(fppd)
    with through_relay(fppd) as relay:
        assert str(fppd.command("MQTT Publish Raw", f"{BASE}/before", "x", "1")) == "1"
        relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
        got = _Recorder("bell")
        held = str(fppd.command("MQTT Publish Raw", f"{BASE}/bell", "ring", "1"))
        assert str(fppd.command("MQTT Publish Raw", f"{BASE}/bell", "lost", "0")) == "0"
        relay.restore()
        fppd.wait_for(lambda: connected(fppd), timeout=30, interval=0.2, what="fppd to reconnect")
        fppd.wait_for(lambda: got.got, timeout=10, what="the held message")
        time.sleep(0.5)
        heard = [p for _, _, p in got.stop()]
    assert heard == ["ring"], "control: the held message, and not the one with QoS 0"
    assert held == "1", f"PublishRaw() answered {held} for a message that was sent"


def test_the_mqtt_command_works_with_a_prefix_that_is_not_a_topic(fppd):
    """A control: with "#" in MQTTPrefix fppd can't subscribe to anything, so
    no answer of the broker tells it to send what it holds. An MQTT command
    to another topic still arrives."""
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST, MQTTPrefix="a#")
    with broker():
        got = _Recorder("lamp")
        fppd.start()
        fppd.wait_for(lambda: connected(fppd), timeout=20, what="fppd to connect to the broker")
        fppd.command("MQTT", f"{BASE}/lamp", "ON", "true")
        fppd.wait_for(lambda: got.got, timeout=10, what="the message")
        assert [p for _, _, p in got.stop()] == ["ON"]


def volume(fppd):
    return fppd.get("/fppd/volume")["volume"]


@pytest.mark.parametrize("payload", [pytest.param("40", id="plain"), pytest.param('["40"]', id="list")])
def test_volume_set_over_mqtt(fppd, payload):
    """set/command/Volume Set takes the volume as a plain payload, and as the
    list of arguments POST /api/command/Volume Set takes, as the help says.

    Regression: a list was taken as one plain argument, so ["40"] set the
    volume to 0. Fixed by 22f02ed6a3.
    """
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST, volume="70")
    with broker():
        fppd.start()
        _connected(fppd)
        # The same list over HTTP, as a control.
        fppd.post("/command/Volume%20Set", ["40"])
        assert volume(fppd) == 40
        fppd.command("Volume Set", "70")
        assert volume(fppd) == 70
        publish("set/command/Volume Set", payload)
        fppd.wait_for(lambda: volume(fppd) != 70, what="the volume to change")
        got = volume(fppd)
    assert got == 40, f"payload {payload}: volume {got}"


def test_start_playlist_over_mqtt_with_a_list(fppd):
    """set/command/Start Playlist with ["Show","true","false"] starts Show.

    Regression: FPP looked for a playlist named ["Show","true","false"].
    Fixed by 22f02ed6a3.
    """
    fppd.write("playlists/Show.json", playlist("Show", [pause(120)]))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        publish("set/command/Start Playlist", '["Show","true","false"]')
        fppd.wait_for(lambda: playing(fppd) == "Show", timeout=5, what="Show to play")


def test_a_list_has_the_same_trigger_as_a_plain_payload(fppd):
    """command/run says "internal" for a command run by a set/command topic,
    whether the payload is one argument or a list of them.

    Regression: a list ran the way the web page's commands do, so its trigger
    was "ui". Fixed by 4a97092742.
    """
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        got = _Recorder("command/run")
        time.sleep(0.5)
        publish("set/command/Volume Set", "41")
        publish("set/command/Volume Set", '["42"]')
        fppd.wait_for(lambda: len(got.got) >= 2, timeout=5, what="the two commands")
        ran = {json.loads(p)["args"][0]: json.loads(p)["trigger"] for _, _, p in got.stop()}
    assert ran == {"41": "internal", "42": "internal"}


def test_payloads_that_are_not_a_list_stay_one_argument(fppd):
    """A payload that only looks like a list, a JSON object, and a list next to
    arguments in the topic are each one plain argument. All but "[2024]
    Christmas" are controls.

    Regression: what follows a list was ignored, so "[2024] Christmas" ran
    the command with 2024. Fixed by c08e591d5e.
    """
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        got = _Recorder("command/run")
        time.sleep(0.5)
        publish("set/command/All Lights Off", "[draft] one")
        publish("set/command/All Lights Off", "[2024] Christmas")
        publish("set/command/All Lights Off", '{"a": 1}')
        publish("set/command/All Lights Off/first", '["a","b"]')
        publish("set/command/All Lights Off/{Payload}/last", '["a","b"]')
        fppd.wait_for(lambda: len(got.got) >= 5, timeout=5, what="the five commands")
        ran = [json.loads(p)["args"] for _, _, p in got.stop()]
        log = fppd.log()
    assert ran == [["[draft] one"], ["[2024] Christmas"], ['{"a": 1}'], ["first", '["a","b"]'], ['["a","b"]', "last"]]
    assert "Error parsing JSON" not in log


def playing(fppd):
    return status(fppd).get("current_playlist", {}).get("playlist")


@pytest.mark.parametrize("name", ["Rudolphs Show", "Rudolph's Show", "'Twas Rudolph's", "Kids' Show"])
def test_a_playlist_with_an_apostrophe_starts_over_mqtt(fppd, name):
    """A playlist whose name has an apostrophe is started by a set/command
    topic. "Rudolphs Show" is the control.

    Regression: the apostrophe opened a quoted text that ran to the end of
    the topic, so FPP looked for "Rudolph's Show/true/false". Fixed by
    b544d17644.
    """
    fppd.write(f"playlists/{name}.json", playlist(name, [pause(120)]))
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        publish(f"set/command/Set Variable/Heard/Value/{name}/1/0/100")
        fppd.wait_for(lambda: variable(fppd, "Heard"), timeout=5, what="the variable")
        assert variable(fppd, "Heard") == name
        publish(f"set/command/Start Playlist/{name}/true/false")
        fppd.wait_for(lambda: playing(fppd) == name, timeout=5, what=f"{name} to play")


@pytest.mark.parametrize("env, want", [
    ("WHO=Ann,MODE=2", "Ann|2"),
    ('"WHO=Ann, Bob",MODE=2', "Ann, Bob|2"),
    ("WHO='Ann, Bob',MODE=2", "'Ann, Bob'|2"),
    ('WHO="Ann, Bob"by,MODE=2', '"Ann, Bob"by|2'),
    ("WHO=it's,MODE=2", "it's|2"),
    ("WHO=Ann's,MODE=Bob's", "Ann's|Bob's"),
], ids=["plain", "quoted entry", "quoted value", "letter after quotes", "apostrophe", "two apostrophes"])
def test_quotes_in_run_scripts_environment(fppd, env, want):
    """Run Script's Environment Variables: a comma between quotes doesn't
    split, and an apostrophe is an ordinary letter. The first three are the
    controls; the fourth passes on master.

    Regression: an apostrophe opened a quoted text, so WHO=it's,MODE=2 set
    only WHO. Fixed by b544d17644, which took the second quote of "Ann, Bob"by
    for an apostrophe as well. Fixed by 455d865e17.
    """
    fppd.write("scripts/env.sh", f'#!/bin/bash\necho "$WHO|$MODE" > {fppd.media}/env.out\n')
    os.chmod(os.path.join(fppd.media, "scripts", "env.sh"), 0o755)
    fppd.start()
    fppd.command("Run Script", "env.sh", "", env)
    out = os.path.join(fppd.media, "env.out")
    fppd.wait_for(lambda: os.path.exists(out) and os.path.getsize(out), what="the script")
    with open(out) as f:
        assert f.read().strip() == want


@pytest.mark.parametrize("playlist_every", [pytest.param("0", id="status only"), pytest.param("4", id="both")])
def test_the_slower_of_two_publish_frequencies_is_kept(fppd, playlist_every):
    """MQTTStatusFrequency 5, alone (the control) and with MQTTFrequency 4:
    the status is published every 5 s.

    Regression: the thread that publishes both slept for the shorter
    frequency, so the status came every 8 s. Fixed by 905651b6d2.
    """
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST,
                  MQTTFrequency=playlist_every, MQTTStatusFrequency="5")
    with broker():
        fppd.start()
        _connected(fppd)
        got = _Recorder("fppd_status")
        time.sleep(26)
        times = [t for t, _, _ in got.stop()]
    gaps = [round(b - a, 1) for a, b in zip(times, times[1:])]
    assert len(gaps) >= 2 and sorted(gaps)[len(gaps) // 2] < 6.5, f"seconds between statuses: {gaps}"


def test_a_slow_publish_is_followed_by_a_pause(fppd):
    """With MQTTStatusFrequency 1 and a status that takes 1.2 s to publish, as
    on a loaded small device, the thread still sleeps between two of them.

    Regression: the next status was always due already, so the thread went on
    without a pause (the time measured is what collecting the status takes).
    Before 905651b6d2 it always slept one period. Fixed by 29f8a08802.
    """
    load_publish_plugin(fppd)
    fppd.settings(MQTTStatusFrequency="1")
    fppd.start()

    def pauses():
        return [int(ms) for ms in str(fppd.command("Status Publish Pauses")).split(",") if ms]
    fppd.wait_for(lambda: len(pauses()) >= 3, timeout=30, what="four statuses")
    assert min(pauses()) >= 950, f"milliseconds between statuses: {pauses()}"
