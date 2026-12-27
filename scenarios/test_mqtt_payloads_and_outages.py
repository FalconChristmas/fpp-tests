"""MQTT: what a set/command message may carry, what is sent once the broker
is back after an outage, and two publish frequencies at once."""

import json
import os
import subprocess
import threading
import time

import pytest

from show import status
from test_conditions import set_variable, variable
from test_mqtt_broker_state import BASE, connected, through_relay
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
        # The retries are up to 32 s apart by now.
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


def test_a_message_sent_in_a_short_drop_arrives(fppd):
    """A control: what an MQTT command sends while the connection is briefly
    down goes out when it is back, the newest one for its topic last."""
    with through_relay(fppd) as relay:
        relay.cut()
        fppd.wait_for(lambda: not connected(fppd), timeout=15, what="fppd to see the drop")
        got = _Recorder("lamp", "bell")
        fppd.command("MQTT", f"{BASE}/lamp", "ON", "true")
        fppd.command("MQTT", f"{BASE}/lamp", "OFF", "true")
        fppd.command("MQTT", f"{BASE}/bell", "ring", "false")
        time.sleep(1)
        relay.restore()
        fppd.wait_for(lambda: connected(fppd), timeout=30, interval=0.2, what="fppd to reconnect")
        time.sleep(1)
        heard = got.stop()
    assert [p for _, topic, p in heard if topic == "lamp"][-1:] == ["OFF"]
    assert [p for _, topic, p in heard if topic == "bell"] == ["ring"]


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


def test_payloads_that_are_not_a_list_stay_one_argument(fppd):
    """A control: a payload that only looks like a list, a JSON object, and a
    list next to arguments in the topic are each one plain argument."""
    fppd.settings(MQTTHost="127.0.0.1", MQTTPort=PORT, HostName=HOST)
    with broker():
        fppd.start()
        _connected(fppd)
        got = _Recorder("command/run")
        time.sleep(0.5)
        publish("set/command/All Lights Off", "[draft] one")
        publish("set/command/All Lights Off", '{"a": 1}')
        publish("set/command/All Lights Off/first", '["a","b"]')
        publish("set/command/All Lights Off/{Payload}/last", '["a","b"]')
        fppd.wait_for(lambda: len(got.got) >= 4, timeout=5, what="the four commands")
        ran = [json.loads(p)["args"] for _, _, p in got.stop()]
    assert ran == [["[draft] one"], ['{"a": 1}'], ["first", '["a","b"]'], ['["a","b"]', "last"]]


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
    ("WHO=it's,MODE=2", "it's|2"),
    ("WHO=Ann's,MODE=Bob's", "Ann's|Bob's"),
], ids=["plain", "quoted entry", "quoted value", "apostrophe", "two apostrophes"])
def test_quotes_in_run_scripts_environment(fppd, env, want):
    """Run Script's Environment Variables: a comma between quotes doesn't
    split, and an apostrophe is an ordinary letter. The first three are the
    controls.

    Regression: an apostrophe opened a quoted text, so WHO=it's,MODE=2 set
    only WHO. Fixed by b544d17644.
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
