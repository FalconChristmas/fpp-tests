"""What the Plugin Manager's load and unload of a plugin leave in a running
fppd: the commands of a plugin that has only commands, and the warning about
a plugin that could not be loaded."""

import json
import os
import shutil
import urllib.error

import pytest

import plugin_build
from test_plugin_scripts import plugin

NAME = "fpp-cmdonly"
BAD = "fpp-badnative"


def commands_plugin(fppd, callbacks):
    """A plugin with one command, a script, and with or without a callbacks
    script; returns its directory."""
    d = plugin(fppd, name=NAME, extra={
        "commands/descriptions.json": [{"name": "CmdOnly Hello", "script": "hello.sh", "args": []}],
        "commands/hello.sh": "#!/bin/sh\necho ran > \"$(dirname \"$0\")/hello.out\"\n"})
    if not callbacks:
        os.unlink(os.path.join(d, "callbacks.sh"))
    return d


def names(fppd):
    return [c["name"] for c in fppd.get("/commands") if c["name"].startswith("CmdOnly")]


def lifecycle(fppd, name, action):
    r = fppd.post(f"/fppd/plugin/{name}/{action}", {}, timeout=40)
    assert r["Status"] == "OK", r


with_and_without = pytest.mark.parametrize("callbacks", [True, False],
                                           ids=["with_callbacks", "commands_only"])


@with_and_without
def test_a_plugin_loaded_at_runtime_brings_its_commands(fppd, callbacks):
    """A plugin installed while fppd runs has its commands at once, whether
    or not it also has a callbacks script (the control).

    Regression: 8046af18ed (fpp#3357). Loading stopped at a plugin without
    callbacks, before its commands were read, and they were missing until
    fppd was restarted."""
    fppd.start()
    d = commands_plugin(fppd, callbacks)
    lifecycle(fppd, NAME, "load")
    assert names(fppd) == ["CmdOnly Hello"]
    fppd.command("CmdOnly Hello")
    fppd.wait_for(lambda: os.path.exists(os.path.join(d, "commands", "hello.out")),
                  what="the command's script to run")


@with_and_without
def test_a_plugin_unloaded_at_runtime_takes_its_commands_along(fppd, callbacks):
    """A plugin that was there when fppd started has its commands listed, and
    they go when it is uninstalled.

    Regression, without a callbacks script: 8046af18ed (fpp#3357). Unloading
    did nothing for such a plugin, and its commands stayed, with no script
    behind them, until fppd was restarted."""
    commands_plugin(fppd, callbacks)
    fppd.start()
    assert names(fppd) == ["CmdOnly Hello"]
    lifecycle(fppd, NAME, "unload")
    assert names(fppd) == []


@with_and_without
def test_an_upgraded_plugin_has_the_commands_of_its_new_version(fppd, callbacks):
    """After an upgrade the Plugin Manager unloads the plugin and loads it
    again: the commands are the new version's, and the ones it dropped are
    gone.

    Regression, without a callbacks script: 8046af18ed (fpp#3357). The old
    version's commands stayed."""
    d = commands_plugin(fppd, callbacks)
    fppd.start()
    with open(os.path.join(d, "commands", "descriptions.json"), "w") as f:
        json.dump([{"name": "CmdOnly Goodbye", "script": "hello.sh", "args": []}], f)
    lifecycle(fppd, NAME, "unload")
    lifecycle(fppd, NAME, "load")
    assert names(fppd) == ["CmdOnly Goodbye"]


def test_loading_a_plugin_again_replaces_its_commands(fppd):
    """A load with no unload before it, of a plugin that has only commands:
    the ones in its descriptions.json now, not also those from before.

    Regression: 8046af18ed (fpp#3357). The old version's commands stayed."""
    d = commands_plugin(fppd, callbacks=False)
    fppd.start()
    assert names(fppd) == ["CmdOnly Hello"]
    with open(os.path.join(d, "commands", "descriptions.json"), "w") as f:
        json.dump([{"name": "CmdOnly Goodbye", "script": "hello.sh", "args": []}], f)
    lifecycle(fppd, NAME, "load")
    assert names(fppd) == ["CmdOnly Goodbye"]


def test_a_native_plugin_is_not_blamed_for_the_commands_fppd_registered(fppd):
    """A C++ plugin with a descriptions.json too: fppd registers those
    commands and takes them back at the unload. The log doesn't ask the
    plugin to do it in its shutdown().

    Regression: c2f223f750 (fpp#3357)."""
    commands_plugin(fppd, callbacks=False)
    plugin_build.build_and_install(fppd, "abiplugin.cpp", NAME)
    fppd.start()
    assert names(fppd) == ["CmdOnly Hello"]
    lifecycle(fppd, NAME, "unload")
    assert names(fppd) == []
    fppd.wait_for(lambda: f"Unloaded plugin {NAME}" in fppd.log(), what="the unload in the log")
    assert "registered at unload" not in fppd.log()


def load_warnings(fppd):
    return [w for w in fppd.get("/fppd/status").get("warnings", []) if "Could not load plugin" in w]


def start_with_a_broken_plugin(fppd):
    d = plugin(fppd, name=BAD, types="c++")
    with open(os.path.join(d, f"lib{BAD}.so"), "wb") as f:
        f.write(b"this is not a shared library\n")
    fppd.start()
    fppd.wait_for(lambda: load_warnings(fppd), timeout=15, what="the load warning")
    return d


def gone(fppd):
    fppd.wait_for(lambda: not load_warnings(fppd), timeout=8,
                  what=f"the warning to go (still shown: {load_warnings(fppd)})")


@pytest.mark.parametrize("restart", [True, False], ids=["fppd_restarted", "loaded_at_runtime"])
def test_the_load_warning_goes_once_the_plugin_is_repaired(fppd, restart):
    """Reinstalling a plugin that could not be loaded loads it, and its
    warning goes; with a restart in between it does (the control).

    Regression: 4126a9f2c7 (fpp#3386). Nothing took the warning down, and it
    stayed beside the working plugin until fppd was restarted."""
    start_with_a_broken_plugin(fppd)
    os.unlink(os.path.join(fppd.media, "plugins", BAD, f"lib{BAD}.so"))
    plugin_build.build_and_install(fppd, "abiplugin.cpp", BAD)
    if restart:
        assert fppd.stop() == 0
        fppd.start()
    else:
        lifecycle(fppd, BAD, "load")
    assert f"{BAD} Ping" in [c["name"] for c in fppd.get("/commands")], \
        "the repaired plugin does not run, so this proves nothing"
    gone(fppd)


@pytest.mark.parametrize("restart", [True, False], ids=["fppd_restarted", "unloaded_at_runtime"])
def test_the_load_warning_goes_once_the_plugin_is_uninstalled(fppd, restart):
    """Uninstalling a plugin that could not be loaded takes its warning down.

    Regression: 4126a9f2c7 (fpp#3386). The warning named a plugin that was no
    longer there until fppd was restarted."""
    d = start_with_a_broken_plugin(fppd)
    lifecycle(fppd, BAD, "unload")
    shutil.rmtree(d)
    if restart:
        assert fppd.stop() == 0
        fppd.start()
    gone(fppd)


def test_a_plugin_that_still_cannot_be_loaded_keeps_one_warning(fppd):
    """Loading a broken plugin again, still broken, is answered with an error
    and leaves its warning up, and only one."""
    start_with_a_broken_plugin(fppd)
    with pytest.raises(urllib.error.HTTPError):
        fppd.post(f"/fppd/plugin/{BAD}/load", {}, timeout=40)
    fppd.wait_for(lambda: len(load_warnings(fppd)) == 1, timeout=8,
                  what=f"one warning (shown: {load_warnings(fppd)})")
