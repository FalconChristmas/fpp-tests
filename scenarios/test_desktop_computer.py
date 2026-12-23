"""What FPP must not do to the computer it runs on as a desktop app (FPP 11,
macOS and Windows): shut it down, or damage its own settings file with a
tool that isn't GNU's. Run from the tree, no fppd."""

import json
import os
import shutil
import subprocess

import pytest

TREE = os.environ.get("FPP_TREE", "")


def needs(path, text):
    with open(os.path.join(TREE, path)) as f:
        if text not in f.read():
            pytest.skip("this tree has no desktop app")


@pytest.mark.parametrize("call, option", [("RebootDevice", "-r"), ("SystemShutdownOS", "-h")])
def test_the_api_reboots_a_player_but_not_the_users_computer(tmp_path, call, option):
    """/api/system/reboot and /shutdown answer 403 and run nothing on a
    desktop. The UI hides the buttons there, but other players, MQTT and
    scripts reach the API as well.

    Regression: ab8e17c40. They ran "shutdown" without sudo, which Windows finds
    in System32."""
    php = shutil.which("php")
    if not php:
        pytest.skip("no php-cli here")
    needs("www/common.php", "function PlatformIsDesktopOS(")
    with open(os.path.join(TREE, "www/api/controllers/system.php")) as f:
        src = f.read()
    funcs = src[src.index("function RebootDevice()"):src.index(" * Start fppd\n")]
    funcs = funcs[:funcs.rindex("/**")]
    # exec() only records: nothing here can reach a real shutdown.
    script = tmp_path / "t.php"
    script.write_text("<?php\nfunction exec($c) { global $ran; $ran[] = $c; return ''; }\n"
                      "function json($o) { return $o; }\n"
                      "function file_exists($f) { return false; }\n"
                      "function PlatformIsDesktopOS() { global $argv; return $argv[1] == 'desktop'; }\n"
                      "$ran = array(); $SUDO = ''; $settings = array();\n" + funcs +
                      f"\n$r = {call}();\necho json_encode(array($r, http_response_code(), $ran));\n")

    def run(where):
        r = subprocess.run([php, "-d", "short_open_tag=1", "-d", "disable_functions=exec,file_exists",
                            str(script), where], capture_output=True, text=True, timeout=30)
        assert r.returncode == 0, r.stdout + r.stderr
        return json.loads(r.stdout)

    answer, code, ran = run("desktop")
    assert ran == [] and code == 403, (answer, code, ran)
    # the control: a player does it
    answer, code, ran = run("player")
    assert answer == {"status": "OK"} and len(ran) == 1 and f"shutdown {option} now" in ran[0], (answer, ran)


def test_a_script_saving_a_setting_on_windows_leaves_the_others_alone(tmp_path):
    """setSetting in scripts/common changes the one setting it is given.

    Regression: cc65d9031. It then stripped NULs from the file with sed's \\x0,
    which to busybox's sed (Windows) is the text "x0", so that went from
    every value: a password, a "0x0F"."""
    needs("scripts/common", '"Windows"')
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for name, body in {
            "uname": "echo Windows_NT\n",
            # busybox's reading of \x0; its grep has no --binary-files
            "sed": "n=$#; i=0\nwhile [ $i -lt $n ]; do a=$1; shift; i=$((i+1))\n"
                   "  case $a in 's/\\x0//g') a='s/x0//g' ;; esac; set -- \"$@\" \"$a\"; done\n"
                   "exec /usr/bin/sed \"$@\"\n",
    }.items():
        (bindir / name).write_text("#!/bin/sh\n" + body)
        (bindir / name).chmod(0o755)
    media = tmp_path / "media"
    media.mkdir()
    (media / "settings").write_text('fppMode = "player"\nMQTTPassword = "ab0x0Fx01"\n')
    env = dict(os.environ, FPPDIR=TREE, FPP_DESKTOP="1", FPP_MEDIA_DIR=str(media),
               FPP_DESKTOP_PATH=f"/nothing:{bindir}:/usr/bin:/bin")  # common puts "dir;" before the first
    r = subprocess.run(["bash", os.path.join(TREE, "scripts/common"), "setSetting", "fppMode", "remote"],
                       env=env, capture_output=True, text=True, timeout=30)
    assert sorted((media / "settings").read_text().split("\n")) == \
        ["", 'MQTTPassword = "ab0x0Fx01"', 'fppMode = "remote"'], r.stdout + r.stderr
