"""wpa_supplicant@'s reload as FPP installs the unit: the stock unit's
ExecReload as the tree's drop-ins (etc/systemd/wpa_supplicant@.service.d)
leave it, run against a supplicant that has only just started -- as the
network setup does when it takes WiFi out of access-point mode (it starts
the supplicant, then reloads it after restarting networkd).

There is no systemd here: the reload command is run the way systemd runs
it, with $MAINPID and %I filled in, straight after the supplicant is
started, as systemd does for a Type=simple unit it counts as started at
the fork. The supplicant runs with the wired driver on a dummy interface in
a network namespace of its own; the reload doesn't care which driver.
"""

import os
import shlex
import subprocess

import pytest

UNIT = "/usr/lib/systemd/system/wpa_supplicant@.service"
IFACE = "fpptest0"


def exec_reload(tree):
    """The unit's ExecReload lines after its drop-ins, in systemd's order: an
    empty ExecReload= clears what came before."""
    lines = []

    def take(path):
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line.startswith("ExecReload="):
                    value = line[len("ExecReload="):]
                    if value:
                        lines.append(value)
                    else:
                        lines.clear()

    take(UNIT)
    d = os.path.join(tree, "etc", "systemd", "wpa_supplicant@.service.d")
    for name in sorted(os.listdir(d)) if os.path.isdir(d) else []:
        if name.endswith(".conf"):
            take(os.path.join(d, name))
    return lines


def test_a_reload_right_after_start_leaves_the_supplicant_running(tmp_path):
    """Started and reloaded at once, five times over, the supplicant is still
    running each time; reloaded again once it has settled, it re-reads its
    config (the reload succeeds) and keeps running.

    Regression: fpp 325549b8e. The stock reload is "kill -HUP $MAINPID",
    which killed a supplicant that hadn't yet installed its SIGHUP handler,
    and systemd counts death by SIGHUP as a clean exit, so the player came
    out of access-point mode with no WiFi client."""
    if not os.path.exists(UNIT):
        pytest.skip(f"no {UNIT} (wpasupplicant not installed)")
    tree = os.environ.get("FPP_TREE")
    assert tree, "FPP_TREE not set"
    reload = exec_reload(tree)
    assert reload, "the unit has no ExecReload"
    conf = tmp_path / "wpa.conf"
    conf.write_text("ctrl_interface=/var/run/wpa_supplicant\nap_scan=0\n")

    def reload_cmd():
        # systemd's specifiers and variables, as it fills them for this unit
        return " && ".join(r.lstrip("-@:+!").replace("%I", IFACE).replace("%i", IFACE)
                           .replace("$MAINPID", "$pid").replace("${MAINPID}", "$pid") for r in reload)

    script = f"""
set -u
ip link add {IFACE} type dummy && ip link set {IFACE} up || {{ echo NOIFACE; exit 0; }}
for i in 1 2 3 4 5; do
    wpa_supplicant -Dwired -i {IFACE} -c {shlex.quote(str(conf))} >/dev/null 2>&1 &
    pid=$!
    {reload_cmd()} >/dev/null 2>&1
    sleep 2
    if kill -0 $pid 2>/dev/null; then echo alive; else echo dead; fi
    if [ $i -eq 5 ] && kill -0 $pid 2>/dev/null; then
        {reload_cmd()} >/dev/null 2>&1; echo "settled-reload $?"
        sleep 1
        if kill -0 $pid 2>/dev/null; then echo settled-alive; fi
    fi
    kill $pid 2>/dev/null; wait $pid 2>/dev/null
    rm -f /var/run/wpa_supplicant/{IFACE}
done
"""
    r = subprocess.run(["unshare", "--net", "sh", "-c", script], capture_output=True, text=True, timeout=120)
    if "NOIFACE" in r.stdout or (r.returncode and "unshare" in r.stderr):
        pytest.skip(f"cannot make a dummy interface here: {(r.stdout + r.stderr)[-300:]}")
    runs = [l for l in r.stdout.split() if l in ("alive", "dead")]
    assert runs == ["alive"] * 5, \
        f"reload {reload!r} straight after start left the supplicant {runs}\n{r.stderr[-1000:]}"
    assert "settled-reload 0" in r.stdout and "settled-alive" in r.stdout, \
        f"a reload of the running supplicant failed or stopped it:\n{r.stdout}\n{r.stderr[-1000:]}"
