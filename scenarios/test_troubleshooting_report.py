"""The Troubleshooting commands' output that a Diagnostic Report carries
(www/troubleshootingText.php --manual-crash-report, which
scripts/generate_crash_report runs and redacts into
logs/troubleshootingCommands.log). It is run here straight from the tree,
the way generate_crash_report runs it, with no web server on the box --
which is when a report is most needed."""

import json
import os
import re
import shutil
import subprocess

import pytest

from test_crash_reports import private_fppdir


def _opt_fpp():
    """What is at /opt/fpp before the run, for the log."""
    p = "/opt/fpp"
    if not os.path.lexists(p):
        return "absent"
    if os.path.islink(p):
        return f"a symlink to {os.readlink(p)}" + ("" if os.path.exists(p) else " (dangling)")
    if os.path.isdir(p):
        return f"a directory: {sorted(os.listdir(p))[:20]}"
    return "a file"


def troubleshooting_text(fppd):
    view = os.path.join(fppd.media, "tmp", "fppdir")
    if not os.path.isdir(view):
        view = private_fppdir(fppd.tree, fppd.media)
    env = dict(os.environ)
    env.pop("LD_PRELOAD", None)
    # short_open_tag: config.php needs it, and FPP_Install.sh turns it on.
    php = ["php", "-d", "short_open_tag=1", os.path.join(view, "www", "troubleshootingText.php"),
           "--manual-crash-report"]
    # The command list is read from /opt/fpp/www/troubleshoot-commands.json,
    # wherever the tree is; point /opt/fpp at this one for the run. Whatever
    # is there already is not necessarily this tree: in a scenario container
    # an earlier scenario can have left a partial /opt/fpp behind (seen in CI:
    # "error no troubleshoot-commands.json"), so that is covered with the view
    # in a mount namespace of the run's own rather than used as it is.
    before = _opt_fpp()
    print(f"/opt/fpp before the run: {before}")
    linked = False
    if os.path.lexists("/opt/fpp") and os.path.realpath("/opt/fpp") == os.path.realpath(fppd.tree):
        pass  # the tree under test is /opt/fpp (run-local.sh on a device)
    elif not os.path.lexists("/opt/fpp"):
        os.makedirs("/opt", exist_ok=True)
        os.symlink(view, "/opt/fpp")
        linked = True
    elif os.path.isdir("/opt/fpp") and shutil.which("unshare"):
        php = ["unshare", "--mount", "--propagation", "private", "sh", "-c",
               'mount --bind "$1" /opt/fpp && shift && exec "$@"', "sh", view, *php]
    else:
        pytest.fail(f"/opt/fpp is {before}, not the tree under test, and cannot be covered with it")
    try:
        r = subprocess.run(php, capture_output=True, text=True, timeout=300, env=env, cwd=fppd.media)
    finally:
        if linked:
            os.unlink("/opt/fpp")
    assert r.returncode == 0, f"rc {r.returncode}:\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}"
    assert "error no troubleshoot-commands.json" not in r.stdout, \
        f"/opt/fpp (before the run: {before}) gave no command list:\n{r.stdout[:2000]}"
    return r.stdout


def section(out, title):
    """The output printed under one command's header, up to the next one."""
    m = re.search(r"^Title  : " + re.escape(title) + r"\n(.*?)(?=^Title  : |^=====|\Z)", out, re.S | re.M)
    assert m, f"no '{title}' command in the output:\n{out[:3000]}"
    return m.group(1)


def test_commands_run_in_process_and_get_their_variables(fppd):
    """Each command is run by troubleshootingText.php itself and its output
    printed under it: Kernel Version prints uname -a's line. A command's
    [[name]] placeholders are filled in first: the RTC command reads
    /dev/rtc0 off a Pi or a Beagle without a cape clock, and no command line
    is left with a placeholder in it.

    Regression: dd4228704. Each command was fetched from
    http://localhost/troubleshootingHelper.php, so with no web server
    answering there (or one that refused the request) every command came
    back empty, and the printed command lines still carried their [[...]]
    placeholders, which only the helper filled in.
    """
    out = troubleshooting_text(fppd)
    uname = subprocess.run(["uname", "-a"], capture_output=True, text=True).stdout.strip()
    kernel = section(out, "Kernel Version")
    assert uname in kernel, f"Kernel Version printed no uname -a output:\n{kernel}"
    rtc = section(out, "RTC")
    assert "Command: hwclock -v -r -f /dev/rtc0\n" in rtc, f"the RTC device was not filled in:\n{rtc}"
    left = [l for l in out.splitlines() if l.startswith("Command: ") and "[[" in l]
    assert not left, f"command lines still carry placeholders: {left}"


def test_the_command_list_is_the_trees_own_wherever_it_is(tmp_path):
    """LoadTroubleShootingCommands() reads the troubleshoot-commands.json
    beside the common.php it is in, here a copy of www/ outside /opt/fpp with
    a list of its own.

    Regression: 22d8488d5. The path was /opt/fpp/www's, so on an install
    anywhere else (a Mac's) the Troubleshooting page had no commands and its
    script failed.
    """
    if not shutil.which("php"):
        pytest.skip("no php-cli")
    tree = os.environ["FPP_TREE"]
    www = tmp_path / "fpp" / "www"
    www.mkdir(parents=True)
    for entry in os.listdir(tree):
        if entry != "www":
            os.symlink(os.path.join(tree, entry), www.parent / entry)
    # Copies, not links: PHP's __DIR__ is where the real file is.
    for entry in os.listdir(os.path.join(tree, "www")):
        path = os.path.join(tree, "www", entry)
        if os.path.isfile(path) and entry.endswith((".php", ".inc", ".json")):
            shutil.copy(path, www / entry)
        elif os.path.isdir(path):
            os.symlink(path, www / entry)
    media = tmp_path / "media"
    (media / "config").mkdir(parents=True)
    (www / "media_root.txt").write_text(str(media))
    commands = json.loads((www / "troubleshoot-commands.json").read_text())
    groups = commands["CommandGroups"]
    name = next(iter(groups))
    groups[name + "FppTests"] = groups[name]
    (www / "troubleshoot-commands.json").write_text(json.dumps(commands))

    r = subprocess.run(["php", "-d", "short_open_tag=1", "-r",
                        'chdir($argv[1]); $skipJSsettings = 1; require "config.php"; require_once "common.php"; '
                        'LoadTroubleShootingCommands(); echo "\n@@", json_encode(array_keys((array)$troubleshootingCommandGroups));',
                        "--", str(www)], capture_output=True, text=True, timeout=60)
    assert "@@" in r.stdout, r.stdout[-2000:] + r.stderr[-2000:]
    loaded = json.loads(r.stdout.rsplit("@@", 1)[1])
    assert name + "FppTests" in loaded, (loaded, r.stdout[-500:])
