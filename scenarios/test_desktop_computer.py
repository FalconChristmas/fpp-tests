"""What FPP must not do to the computer it runs on as a desktop app (FPP 11,
macOS and Windows): shut it down, or damage its own settings file with a
tool that isn't GNU's. Run from the tree, no fppd."""

import json
import os
import shutil
import subprocess

import pytest

TREE = os.environ.get("FPP_TREE", "")


# The apps are FPP 11's.
pytestmark = pytest.mark.fpp11


@pytest.mark.parametrize("call, option", [("RebootDevice", "-r"), ("SystemShutdownOS", "-h")])
def test_the_api_reboots_a_player_but_not_the_users_computer(tmp_path, call, option):
    """/api/system/reboot and /shutdown answer 400 and run nothing on a
    desktop. The UI hides the buttons there, but other players, MQTT and
    scripts reach the API as well.

    Regression: ab8e17c40. They ran "shutdown" without sudo, which Windows finds
    in System32."""
    php = shutil.which("php")
    if not php:
        pytest.skip("no php-cli here")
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
    assert ran == [] and code == 400, (answer, code, ran)
    # the control: a player does it
    answer, code, ran = run("player")
    assert answer == {"status": "OK"} and len(ran) == 1 and f"shutdown {option} now" in ran[0], (answer, ran)


def test_a_script_saving_a_setting_on_windows_leaves_the_others_alone(tmp_path):
    """setSetting in scripts/common changes the one setting it is given.

    Regression: cc65d9031. It then stripped NULs from the file with sed's \\x0,
    which to busybox's sed (Windows) is the text "x0", so that went from
    every value: a password, a "0x0F"."""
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


@pytest.mark.parametrize("folder", ["media", "FPP media"])
def test_a_plugins_scripts_run_with_a_space_in_the_media_folders_name(tmp_path, folder):
    """A plugin's install, upgrade and uninstall scripts run in the plugin's
    folder wherever the media folder is, though most start with an unquoted
    cd $(dirname $0).

    Regression: 020d0fe90. With a space they ended up in another folder and
    failed."""
    media, work = tmp_path / folder, tmp_path / "work"
    for d in ("plugins", "logs", "config", "tmp"):
        (media / d).mkdir(parents=True)
    (media / "settings").write_text("")
    bindir = tmp_path / "app"
    bindir.mkdir()
    (bindir / "uname").write_text("#!/bin/sh\necho Darwin\n")  # which has no use for sudo
    (bindir / "uname").chmod(0o755)
    (work / "scripts").mkdir(parents=True)
    for name in ("install", "upgrade", "uninstall"):
        f = work / f"scripts/fpp_{name}.sh"
        f.write_text(f'#!/bin/bash\nset -e\nBASEDIR=$(dirname $0)\ncd $BASEDIR\ncd ..\n'
                     f'echo "{name} $(cat release)" >> "{tmp_path}/ran.txt"\n')
        f.chmod(0o755)
    git = ["git", "-C", str(work), "-c", "user.name=t", "-c", "user.email=t@example.com"]

    def release(number):
        (work / "release").write_text(f"{number}\n")
        subprocess.run(git + ["add", "-A"], check=True)
        subprocess.run(git + ["commit", "-q", "-m", "t"], check=True)

    path = f"{bindir}:/usr/bin:/bin"
    env = {"PATH": path, "FPP_DESKTOP_PATH": path, "FPP_DESKTOP": "1", "FPPDIR": TREE,
           "FPP_MEDIA_DIR": str(media), "HOME": str(tmp_path)}

    def plugin(script, *args):
        r = subprocess.run([os.path.join(TREE, "scripts", script), "p", *args], env=env, capture_output=True,
                           text=True, timeout=60)
        return r.stdout + r.stderr

    subprocess.run(git + ["init", "-q", "-b", "master"], check=True)
    release(1)
    out = plugin("install_plugin", f"file://{work}", "master", "")
    release(2)
    out += plugin("upgrade_plugin")
    out += plugin("uninstall_plugin")
    ran = (tmp_path / "ran.txt").read_text().split("\n") if (tmp_path / "ran.txt").exists() else []
    assert ran == ["install 1", "upgrade 2", "uninstall 2", ""], out
    assert not (media / "plugins/p").exists(), out


@pytest.mark.parametrize("script", ["install_plugin", "uninstall_plugin", "upgrade_plugin", "fpp_tree_guard",
                                    "eventScript", "installScript"])
def test_the_scripts_a_desktop_runs_have_nothing_only_bash_can_parse(script):
    """busybox's sh, which runs these on Windows, stops at the first array or
    <<<. dash stands in for it.

    Regression: 11e14bd04. fpp_tree_guard had both, and install_plugin and
    uninstall_plugin read it, so no plugin could be installed or removed."""
    r = subprocess.run(["dash", "-n", os.path.join(TREE, "scripts", script)],
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr


@pytest.mark.parametrize("shell", ["bash", "dash"])
def test_the_tree_guard_names_each_file_a_plugin_changed(tmp_path, shell):
    """A plugin's install script that edits FPP's own files is reported file
    by file, names with spaces and globs included, and the edits are kept as a
    patch; an update then sets them aside.

    For 11e14bd04, which rewrote how the list is taken apart: bash does the same
    before and after it."""
    tree, logs = tmp_path / "fpp", tmp_path / "logs"
    tree.mkdir()
    logs.mkdir()
    names = ["a b.txt", "plain", "star *"]
    for n in names + ["untouched"]:
        (tree / n).write_text("one\n")
    git = ["git", "-C", str(tree), "-c", "user.name=t", "-c", "user.email=t@example.com"]
    subprocess.run(git + ["init", "-q"], check=True)
    subprocess.run(git + ["add", "-A"], check=True)
    subprocess.run(git + ["commit", "-q", "-m", "t"], check=True)
    with open(os.path.join(TREE, "scripts/fpp_tree_guard")) as f:
        guard = f.read().replace(":0:10}", "}")  # dash has no substrings; busybox does
    (tmp_path / "guard").write_text(guard)
    edit = "; ".join(f"echo two >> '{tree}/{n}'" for n in names)
    (tmp_path / "t.sh").write_text(f"FPPDIR='{tree}'; LOGDIR='{logs}'; MEDIADIR='{tmp_path}'; SUDO=\n"
                                   "FPPPLATFORM=MacOS\n"  # git as this user, no sudo -u fpp
                                   f". '{tmp_path}/guard'\nfppTreeGuardBegin\n{edit}\n"
                                   "fppTreeGuardEnd install some-plugin\necho ==UPDATE\nfppTreeStashLocalChanges\n")
    r = subprocess.run([shell, str(tmp_path / "t.sh")], capture_output=True, text=True, timeout=60, cwd=str(tmp_path))
    out = r.stdout + r.stderr
    warned, stashed = out.split("==UPDATE")
    for n in names:
        assert f"\n    {n}\n" in warned, out
        assert f"    {n}   (last changed by plugin some-plugin)" in stashed, out
        assert (tree / n).read_text() == "one\n", out
    assert "untouched" not in out, out
    patches = [p for p in tmp_path.rglob("*some-plugin-install.patch")]
    assert len(patches) == 1 and patches[0].read_text().count("+two") == 3, out


@pytest.mark.parametrize("system, script, runs", [
    ("Windows_NT", "a.ps1", "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File {} one two words"),
    ("Windows_NT", "a.php", "php {} one two words"),
    ("Windows_NT", "a.py", "python {} one two words"),
    ("Darwin", "a.php", "php {} one two words"),
    ("Windows_NT", "a.pl", None),
])
def test_eventscript_finds_what_runs_a_script_on_a_desktop(tmp_path, system, script, runs):
    """scripts/eventScript, behind the File Manager's Run button, runs each
    kind of script with the desktop's own interpreter, and says so on stdout
    (all the page shows) when there is none.

    Regression: 772776cda. It ran /usr/bin/php and /usr/bin/python3, which are
    not there, so nothing happened, and refused .ps1."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for tool in ("basename", "bash", "cat", "cut", "dirname", "grep", "head", "id", "ls", "sed", "sh", "tr", "whoami", "awk"):
        os.symlink(shutil.which(tool), bindir / tool)
    for name in ("powershell.exe", "php", "python"):
        (bindir / name).write_text(f'#!/bin/sh\necho "{name} $*"\n')
        (bindir / name).chmod(0o755)
    (bindir / "uname").write_text(f"#!/bin/sh\necho {system}\n")
    (bindir / "uname").chmod(0o755)
    # scripts/common looks in the tree's scripts folder before /usr/bin, where
    # this container, unlike a Mac, has a php.
    tree = tmp_path / "fpp"
    shutil.copytree(os.path.join(TREE, "scripts"), tree / "scripts", symlinks=True)
    if system == "Darwin":
        shutil.copy(bindir / "php", tree / "scripts/php")
        shutil.copy(bindir / "uname", tree / "scripts/desktop-bin/uname")
    target = tmp_path / script
    target.write_text("")
    env = {"FPPDIR": str(tree), "FPP_DESKTOP": "1", "MEDIADIR": str(tmp_path), "HOME": str(tmp_path), "PATH": str(bindir)}
    if system == "Windows_NT":
        env["FPP_DESKTOP_PATH"] = f"/nothing:{bindir}"
    r = subprocess.run(["bash", str(tree / "scripts/eventScript"), str(target), "one", "two words"],
                       env=env, capture_output=True, text=True, timeout=30)
    if runs:
        assert r.stdout.strip() == runs.format(target), r.stdout + r.stderr
    else:
        assert r.returncode == 127 and "perl is not installed" in r.stdout, r.stdout + r.stderr


@pytest.mark.parametrize("system, name, kind", [
    ("Windows", "a.ps1", True), ("Windows", "a.CMD", True), ("Windows", "a.bat", True), ("Windows", "a.sh", True),
    ("Linux", "a.sh", True), ("Linux", "a.PY", True), ("Linux", "a.ps1", False), ("Windows", "ps1", False),
    ("Windows", "a.fseq", False)])
def test_an_uploaded_windows_script_goes_in_the_scripts_folder(tmp_path, system, name, kind):
    """What a file is taken for when it is uploaded.

    Regression: 772776cda. PowerShell and cmd scripts were unknown files, left in
    the upload folder."""
    php = shutil.which("php")
    if not php:
        pytest.skip("no php-cli here")
    with open(os.path.join(TREE, "www/common.php")) as f:
        src = f.read()
    with open(os.path.join(TREE, "www/api/controllers/files.php")) as f:
        files = f.read()
    a = src.find("function ScriptFileKinds()")
    funcs = "" if a < 0 else src[a:src.index("/**", a)].replace("PHP_OS_FAMILY", f"'{system}'")
    b = files.index("function MapExtention(")
    funcs += files[b:files.index("\n}\n", b) + 3]
    script = tmp_path / "t.php"
    script.write_text("<?php\nfunction GetDirSetting($d) { return $d; }\n" + funcs + "\necho MapExtention($argv[1]);\n")
    r = subprocess.run([php, str(script), name], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stdout + r.stderr
    assert (r.stdout == "scripts") == kind, r.stdout


def test_the_windows_app_has_the_program_that_reads_sequences():
    """The web pages run src/fsequtils for a sequence's details and frame rate.

    Regression: 48b6ee8c2. The Windows build left it out, so both were blank."""
    for path, text in (("src/win32/CMakeLists.txt", "fpp_program(fsequtils"),
                       ("SD/Windows-App/build-app.ps1", "'fsequtils.exe'")):
        with open(os.path.join(TREE, path)) as f:
            assert text in f.read(), path
