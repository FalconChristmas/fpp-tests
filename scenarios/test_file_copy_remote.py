"""File Copy to and from another player (copy_settings_to_storage.sh,
TOREMOTE / FROMREMOTE): the receiving end is the other player's rsync
daemon, run here from the tree's own etc/rsyncd.conf (its [media] module,
as FPP_Install.sh installs it) on 127.0.0.1 in a network namespace of the
scenario's own.

The script copies from /home/fpp/media, so it runs in a private mount
namespace with the scenario's "local" media directory bound there; the
"remote" player's media directory is another of the scenario's. Needs
root, rsync and an fpp user: run with run-local.sh on a device (the
scenario image has no rsync). web/tests/file-copy-finish-and-eeprom.spec.ts
checks the same copies through copystorage.php with a stand-in rsync.

The tests at the end, on what each item carries, run both ways: to and
from the other player, and to and from this player's own backups/ folder
(TOLOCAL / FROMLOCAL), which takes the plain-path side of the same rsyncs.
"""

import os
import pwd
import shutil
import subprocess
import tempfile

import pytest
from pathlib import Path

RUN = r"""
set -e
TREE=$1; LOCAL=$2; REMOTEHOME=$3; DIRECTION=$4; shift 4
ip link set lo up
sed -e "s#FPPHOME#$REMOTEHOME#g" -e "s#FPPUSER#fpp#g" "$TREE/etc/rsyncd.conf" > "$REMOTEHOME/rsyncd.conf"
DAEMON=
if [ -n "$DENY" ]; then sed -i "s#^hosts allow.*#hosts allow = 203.0.113.0/24#" "$REMOTEHOME/rsyncd.conf"; fi
if [ -n "$NO_DRIVES" ]; then sed -i "/^.remote_filecopy.$/,\$d" "$REMOTEHOME/rsyncd.conf"; fi
if [ -z "$NO_RSYNCD" ]; then
    rsync --daemon --no-detach --address=127.0.0.1 --config="$REMOTEHOME/rsyncd.conf" &
    DAEMON=$!
    n=0; until (echo > /dev/tcp/127.0.0.1/873) 2>/dev/null; do n=$((n+1)); [ $n -lt 50 ] || exit 3; sleep 0.1; done
fi
mkdir -p /home/fpp/media
mount --bind "$LOCAL" /home/fpp/media
mount -t tmpfs tmpfs /run
# scripts/common takes the media directory from this file if there is one, and
# a scenario that ran fppd before leaves its own, gone by now: the settings
# the script then sets went nowhere.
if [ -e "$TREE/www/media_root.txt" ]; then
    echo /home/fpp/media > /run/media_root.txt
    mount --bind /run/media_root.txt "$TREE/www/media_root.txt"
fi
rm -f /tmp/fpp-tests-posts
if [ -n "$STORE" ]; then
    # The other player's USB device, where its mount API puts it (on a
    # private /mnt), and that API answering that it mounted it.
    mount -t tmpfs tmpfs /mnt
    mkdir /mnt/remote_filecopy
    mount --bind "$STORE" /mnt/remote_filecopy
    python3 -c 'import http.server as h
class R(h.BaseHTTPRequestHandler):
    def do_POST(self):
        open("/tmp/fpp-tests-posts", "a").write(self.path + "\n")
        self.send_response(200); self.end_headers()
        self.wfile.write(b"{\"Status\": \"OK\", \"Message\": \"mounted\"}")
h.HTTPServer(("127.0.0.1", 80), R).serve_forever()' > /dev/null 2>&1 &
    SERVER=$!
    n=0; until (echo > /dev/tcp/127.0.0.1/80) 2>/dev/null; do n=$((n+1)); [ $n -lt 50 ] || exit 4; sleep 0.1; done
fi
cd /tmp
set +e
set -- 127.0.0.1 "${FOLDER-fpp-test}" "$DIRECTION" "${RSTORAGE:-none}" no "${DELETE:-no}" "$@"
if [ -z "$KILL" ]; then
    bash "$TREE/scripts/copy_settings_to_storage.sh" "$@"
    echo "SCRIPT-RC=$?"
else
    # Once its $KILL_AT-th copy runs (a stand-in that never ends), end the
    # script and it, as systemd does, with nothing left to read the output.
    mkdir /run/bin
    cat > /run/bin/rsync <<'STUB'
#!/bin/bash
case "$*" in *--progress*)
    echo x >> /run/copies
    if [ "$(wc -l < /run/copies)" = "${KILL_AT:-1}" ]; then touch /run/stuck; exec -a fpp-tests-end''less sleep 60; fi ;;
esac
exec /usr/bin/rsync "$@"
STUB
    chmod 755 /run/bin/rsync
    PATH="/run/bin:$PATH" bash "$TREE/scripts/copy_settings_to_storage.sh" "$@" > >(exec -a fpp-tests-end''less cat) 2>&1 &
    PID=$!
    n=0; until [ -e /run/stuck ]; do n=$((n+1)); [ $n -lt 300 ] || break; sleep 0.1; done
    kill -$KILL $PID
    pkill -f '[f]pp-tests-endless'
    wait $PID
    echo "SCRIPT-RC=$?"
fi
[ ! -e /tmp/fpp-tests-posts ] || sed 's/^/ASKED /' /tmp/fpp-tests-posts
[ ! -e /fpp_restored ] || { echo RESTORED-MARKER; rm -f /fpp_restored; }
[ -z "$DAEMON$SERVER" ] || kill $DAEMON ${SERVER:-}
"""

EEPROM = b"FPP02fpp-tests remote eeprom" + bytes(100)


@pytest.fixture
def players(tmp_path):
    """(local media, remote home): the remote's media is <home>/media."""
    tree = os.environ.get("FPP_TREE", "")
    if os.geteuid() != 0 or not os.path.exists(os.path.join(tree, "etc", "rsyncd.conf")):
        pytest.skip("needs root and an fpp tree")
    for tool in ("rsync", "unshare", "ip"):
        if not shutil.which(tool):
            pytest.skip(f"no {tool}")
    try:
        fpp = pwd.getpwnam("fpp")
    except KeyError:
        pytest.skip("no fpp user")
    local = tmp_path / "local"
    # Not under pytest's tmp_path, whose parents are root's alone (0700):
    # the daemon reaches the module as fpp.
    remote_dir = tempfile.mkdtemp(prefix="fpp-tests-remote-", dir="/tmp")
    os.chmod(remote_dir, 0o755)
    remote = Path(remote_dir) / "home"
    for d in (local / "config", local / "tmp", remote / "media" / "backups", remote / "media" / "logs"):
        d.mkdir(parents=True)
    (local / "config" / "cape-eeprom.bin").write_bytes(EEPROM)
    (local / "settings").write_text('HostName = "fpp-tests-local"\n')
    # The daemon's [media] module runs as fpp; so must what it writes to be.
    for root, dirs, files in os.walk(remote):
        for n in dirs + files:
            os.chown(os.path.join(root, n), fpp.pw_uid, fpp.pw_gid)
    os.chown(remote, fpp.pw_uid, fpp.pw_gid)
    try:
        yield local, remote
    finally:
        shutil.rmtree(remote_dir, ignore_errors=True)


def copy(players, direction, *flags, env=None):
    local, remote = players
    r = subprocess.run(["unshare", "--mount", "--net", "--propagation", "private", "bash", "-c", RUN,
                        "bash", os.environ["FPP_TREE"], str(local), str(remote), direction, *flags],
                       capture_output=True, text=True, timeout=180, env=dict(os.environ, **(env or {})))
    out = r.stdout + r.stderr
    assert "SCRIPT-RC=" in out, out[-3000:]
    return out


def remote_eeprom(players):
    return players[1] / "media" / "backups" / "fpp-test" / "config" / "cape-eeprom.bin"


def test_a_backup_to_remote_puts_the_cape_eeprom_in_the_backups_config_folder(players):
    """A Backup to Remote of Configuration and EEPROM -- the order the
    Backup page sends them in -- leaves the cape EEPROM, byte for byte, in
    the other player's backups/<folder>/config/, and says it is complete.

    Regression: cf08d1cd9 (#2219). The EEPROM was copied with cp, onto
    "127.0.0.1::media/backups/<folder>/config/", which is no path here:
    cp failed and the other player never got it.
    """
    out = copy(players, "TOREMOTE", "Configuration", "EEPROM")
    assert "SCRIPT-RC=0" in out and "BACKUP COMPLETE" in out, out[-3000:]
    eeprom = remote_eeprom(players)
    assert eeprom.is_file(), f"no {eeprom}:\n{out[-3000:]}"
    assert eeprom.read_bytes() == EEPROM


def test_a_backup_to_remote_with_the_path_slash_goes_into_the_backups_folder_itself(players):
    # Regression: fpp c59d0f7cc.
    """The Backup page sends "/" for an empty path. With no folder to make on
    the other player the script asked rsync for a file called "*", and said
    the backup failed when everything had been copied."""
    out = copy(players, "TOREMOTE", "Configuration", env={"FOLDER": "/"})
    assert "SCRIPT-RC=0" in out and "BACKUP COMPLETE" in out, out[-3000:]
    assert (players[1] / "media" / "backups" / "settings").is_file(), out[-3000:]


@pytest.mark.parametrize("folder", ["Dad's Show (2025)", "Lights & Music, a+b #1/two  spaces"])
def test_a_folder_name_with_spaces_and_punctuation_goes_there_and_back(players, folder):
    # Regression: fpp 9ae1f7098.
    """Through the other player's rsync daemon, the way a remote File Copy
    goes: the backup is in that very folder, and a restore reads it back."""
    local, remote = players
    out = copy(players, "TOREMOTE", "EEPROM", "Configuration", env={"FOLDER": folder})
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert (remote / "media" / "backups" / folder / "config" / "cape-eeprom.bin").read_bytes() == EEPROM
    assert (remote / "media" / "backups" / folder / "settings").is_file(), out[-3000:]
    (local / "settings").unlink()
    out = copy(players, "FROMREMOTE", "Configuration", env={"FOLDER": folder})
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert "fpp-tests-local" in (local / "settings").read_text()


@pytest.mark.parametrize("direction", ["TOREMOTE", "FROMREMOTE"])
def test_a_copy_with_a_player_whose_rsync_is_off_is_refused_at_once(players, direction):
    # Regression: fpp 25e3e4963.
    """Nothing was copied, so the run ends with the code copystorage.php takes
    as that (91): with rsync's own, a restore asked for a reboot and a plugin
    reinstall. It is said once, not for each item."""
    out = copy(players, direction, "Configuration", "Plugins", "Playlists", env={"NO_RSYNCD": "1"})
    assert "SCRIPT-RC=91" in out and "Nothing was copied" in out, out[-3000:]
    assert out.count("Could not reach rsync on 127.0.0.1") == 1, out[-3000:]
    assert "Copying Configuration" not in out, out[-3000:]


@pytest.mark.parametrize("direction", ["TOREMOTE", "FROMREMOTE"])
def test_a_copy_with_a_player_that_does_not_allow_this_one_is_refused_at_once(players, direction):
    # Regression: fpp 25e3e4963.
    """Its rsyncd.conf allows only private addresses: rsync answers, and says no."""
    out = copy(players, direction, "Configuration", "Plugins", env={"DENY": "1"})
    assert "SCRIPT-RC=91" in out and "Nothing was copied" in out, out[-3000:]
    assert out.count("rsync on 127.0.0.1 refused the connection") == 1, out[-3000:]


@pytest.mark.parametrize("direction", ["TOREMOTE", "FROMREMOTE"])
@pytest.mark.parametrize("folder", ["My media", "My media/2025", "Xmas remote_filecopy"])
def test_a_folder_name_rsync_would_split_is_refused(players, direction, folder):
    # Regression: fpp 9ae1f7098.
    """" media/" in a remote path starts a second path to rsync: a backup with
    the EEPROM failed, and before rsync 3.2.4 a restore could bring the other
    player's live files."""
    out = copy(players, direction, "Configuration", "EEPROM", env={"FOLDER": folder})
    assert "SCRIPT-RC=91" in out and "Nothing was copied" in out, out[-3000:]


def test_a_backup_to_the_other_players_usb_device_lands_on_it(players):
    """A Backup to Remote naming one of the other player's storage devices
    has that player mount it at /mnt/remote_filecopy and rsyncs to its
    [remote_filecopy] module: the backup is on the device, not in the
    other player's media/backups.

    Regression: 3011c43ef ("Updated \\etc\\rsync.conf template"). The
    template had no [remote_filecopy] module, so a player installed from it
    refused the copy (unknown module) and nothing reached the device.
    """
    store = Path(tempfile.mkdtemp(prefix="fpp-tests-usb-", dir="/tmp"))
    try:
        fpp = pwd.getpwnam("fpp")
        os.chmod(store, 0o755)
        os.chown(store, fpp.pw_uid, fpp.pw_gid)
        out = copy(players, "TOREMOTE", "Configuration", "EEPROM",
                   env={"STORE": str(store), "RSTORAGE": "sda1"})
        eeprom = store / "fpp-test" / "config" / "cape-eeprom.bin"
        assert eeprom.is_file(), f"no {eeprom}:\n{out[-3000:]}"
        assert eeprom.read_bytes() == EEPROM
        assert "SCRIPT-RC=0" in out, out[-3000:]
        assert not remote_eeprom(players).exists(), "the backup went to media/backups, not the device"
    finally:
        shutil.rmtree(store, ignore_errors=True)


def test_a_backup_to_remote_of_the_eeprom_alone_puts_it_in_the_config_folder(players):
    """A Backup to Remote of the EEPROM alone leaves it in the other
    player's backups/<folder>/config/.

    Regression: f2d8517ff. The script made the config folder with a local
    mkdir of "<host>::media/backups/<folder>/config", which made nothing on
    the other player, and its rsync to ".../config" (no trailing slash)
    saved the EEPROM as a file named config."""
    out = copy(players, "TOREMOTE", "EEPROM")
    eeprom = remote_eeprom(players)
    folder = eeprom.parent.parent
    there = sorted((p.name + ("/" if p.is_dir() else "")) for p in folder.iterdir()) if folder.is_dir() else []
    assert eeprom.is_file(), f"no {eeprom}; the backup folder holds {there}:\n{out[-3000:]}"
    assert eeprom.read_bytes() == EEPROM


def test_a_restore_from_remote_brings_the_cape_eeprom_back(players):
    """The other half of cf08d1cd9 (#2219): a Restore From Remote of the
    EEPROM fetches it from the other player's backup folder.

    Regression: f2d8517ff. The script checked [ -f "$SOURCE/config/
    cape-eeprom.bin" ] with $SOURCE a <host>::media path, so it always said
    the EEPROM did not exist, never ran the rsync, and reported success."""
    out = copy(players, "TOREMOTE", "Configuration", "EEPROM")
    assert remote_eeprom(players).is_file(), out[-3000:]
    local = players[0] / "config" / "cape-eeprom.bin"
    local.unlink()
    out = copy(players, "FROMREMOTE", "EEPROM")
    assert local.is_file(), f"the EEPROM was not restored:\n{out[-3000:]}"
    assert local.read_bytes() == EEPROM


def test_a_restore_from_remote_of_a_backup_without_an_eeprom_is_not_a_failure(players):
    """A Restore From Remote with the EEPROM from a backup that has none (a
    player with no cape EEPROM was backed up) copies none and still
    reports the backup complete, as the local directions do with "nothing
    to copy" -- and leaves no EEPROM behind.

    Since f2d8517ff the remote case is one rsync with --ignore-missing-args
    (rsync 3.1+ on both players); without it a missing source is rsync's
    exit 23 and the restore would report BACKUP FAILED.
    """
    local = players[0] / "config" / "cape-eeprom.bin"
    local.unlink()
    out = copy(players, "TOREMOTE", "Configuration")
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert not remote_eeprom(players).exists()
    out = copy(players, "FROMREMOTE", "Configuration", "EEPROM")
    assert "SCRIPT-RC=0" in out and "BACKUP COMPLETE" in out, out[-3000:]
    assert "BACKUP FAILED" not in out, out[-3000:]
    assert not local.exists(), out[-3000:]


# --- What each item carries (#3157) -----------------------------------------
#
# Each is (backup direction, restore direction, the backup folder's path
# relative to the local media directory or the remote's home).
ROUND_TRIPS = {
    "remote": ("TOREMOTE", "FROMREMOTE", "remote", "media/backups/fpp-test"),
    "local": ("TOLOCAL", "FROMLOCAL", "local", "backups/fpp-test"),
}


@pytest.fixture(params=sorted(ROUND_TRIPS))
def trip(request, players):
    """(backup direction, restore direction, backup folder, local media)."""
    to, frm, side, rel = ROUND_TRIPS[request.param]
    local, remote = players
    return to, frm, (remote if side == "remote" else local) / rel, local


# The run's stage, as copystorage.php names it (the media directory is bound
# at /home/fpp/media inside the run).
STAGE_FLAG = "Stage:/home/fpp/media/tmp/filecopy-stage-"


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def test_a_plugins_round_trip_brings_back_each_plugins_settings(players, trip):
    """A backup of Configuration and Plugins, restored with Plugins, brings
    back each plugin's settings in config/plugin.<name>[.json] -- a file or
    a folder -- with the plugin itself.  pluginPrivacyAccepted.json (and
    pluginHistory.jsonl) stay this player's own.

    Regression: #3157. Configuration's unanchored --exclude=plugin* drops
    config/plugin.* too, and Plugins only took the top-level plugins/ and
    plugindata/, so no item copied a plugin's settings: a restored plugin
    came back unconfigured. Fixed by 941f54ad1.
    """
    to, frm, folder, local = trip
    write(local / "plugins" / "fpp-test-plugin" / "plugin.json", "{}")
    write(local / "config" / "plugin.fpp-test-plugin.json", '{"color": "red"}')
    write(local / "config" / "plugin.fpp-test-dir" / "state", "kept")
    write(local / "config" / "pluginPrivacyAccepted.json", '{"fpp-test-plugin": true}')
    out = copy(players, to, "Configuration", "Plugins")
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert (folder / "config" / "plugin.fpp-test-plugin.json").is_file(), f"not in the backup:\n{out[-3000:]}"

    for p in ("plugins", "config/plugin.fpp-test-plugin.json", "config/plugin.fpp-test-dir",
              "config/pluginPrivacyAccepted.json"):
        shutil.rmtree(local / p) if (local / p).is_dir() else (local / p).unlink()
    out = copy(players, frm, "Plugins")
    assert "SCRIPT-RC=0" in out and "BACKUP COMPLETE" in out, out[-3000:]
    assert (local / "plugins" / "fpp-test-plugin" / "plugin.json").is_file(), out[-3000:]
    assert (local / "config" / "plugin.fpp-test-plugin.json").read_text() == '{"color": "red"}', out[-3000:]
    assert (local / "config" / "plugin.fpp-test-dir" / "state").read_text() == "kept", out[-3000:]
    assert not (local / "config" / "pluginPrivacyAccepted.json").exists(), out[-3000:]


def test_a_configuration_backup_leaves_out_crash_reports_uploads_and_tmp(players, trip):
    """A Configuration backup holds no crash reports, upload leftovers or
    scratch files (crashes/, upload/, tmp/ at the top of the media
    directory), and still takes a config/ subfolder that happens to be
    named tmp.

    Regression: #3157 follow-up. Configuration copies all it does not
    exclude, and these were not excluded, so a restore put the old
    player's crash reports on the new one. Fixed by 941f54ad1.
    """
    to, _, folder, local = trip
    write(local / "crashes" / "fpp-crash.zip", "crash")
    write(local / "upload" / "partial.bin", "upload")
    write(local / "tmp" / "scratch", "scratch")
    write(local / "config" / "tmp" / "keep", "config")
    out = copy(players, to, "Configuration")
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert (folder / "settings").is_file(), out[-3000:]
    assert (folder / "config" / "tmp" / "keep").is_file(), out[-3000:]
    for p in ("crashes/fpp-crash.zip", "upload/partial.bin", "tmp/scratch"):
        assert not (folder / p).exists(), f"{p} is in the backup"


def test_a_settings_area_restore_stages_what_the_areas_read_and_nothing_else(players, trip):
    """A restore of Configuration by settings area (copystorage.php's
    configArea) copies the backup's settings, config/, playlists/ and
    scripts/ into the run's own tmp/filecopy-stage-<id>/ -- what backup.php
    reads the areas from -- and puts nothing in place: the media
    directory's own files, and another run's stage, are untouched.  The backup's JSON backups (config/backups/), its cape EEPROM
    (the EEPROM item restores that) and media stay out, and the script
    leaves the end of the run to copystorage.php.

    Regression: #3157. File Copy could only restore all of Configuration;
    the areas the JSON settings restore offers were not available.  (The
    first version shared one tmp/filecopy-stage/ between runs, so two at
    once removed each other's.)  Fixed by 701370118.
    """
    to, frm, folder, local = trip
    write(local / "settings", 'HostName = "backed-up"\n')
    write(local / "config" / "schedule.json", '{"s": "backed up"}')
    write(local / "config" / "backups" / "settings-backup.json", "{}")
    write(local / "playlists" / "show.json", "{}")
    write(local / "scripts" / "lights.sh", "#!/bin/sh\n")
    write(local / "music" / "song.mp3", "mp3")
    out = copy(players, to, "Configuration", "EEPROM", "Playlists", "Scripts", "Music")
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert (folder / "config" / "cape-eeprom.bin").is_file(), out[-3000:]
    (folder / "config" / "backups").mkdir(parents=True, exist_ok=True)
    write(folder / "config" / "backups" / "settings-backup.json", "{}")

    write(local / "settings", 'HostName = "this-player"\n')
    write(local / "config" / "schedule.json", '{"s": "this player"}')
    # A stage left by another run: this run's own must not touch it.
    write(local / "tmp" / "filecopy-stage-other" / "settings", "another run's")
    out = copy(players, frm, STAGE_FLAG + "run1")
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert "restoring the chosen settings areas next" in out, out[-3000:]
    assert "BACKUP COMPLETE" not in out and "BACKUP FAILED" not in out, out[-3000:]
    assert (local / "tmp" / "filecopy-stage-other" / "settings").read_text() == "another run's"
    stage = local / "tmp" / "filecopy-stage-run1"
    staged = sorted(str(p.relative_to(stage)) for p in stage.rglob("*") if p.is_file())
    assert staged == ["config/schedule.json", "playlists/show.json", "scripts/lights.sh", "settings"], staged
    assert (stage / "settings").read_text() == 'HostName = "backed-up"\n'
    assert (local / "settings").read_text() == 'HostName = "this-player"\n'
    assert (local / "config" / "schedule.json").read_text() == '{"s": "this player"}'


def test_stage_is_refused_for_a_backup(players):
    """Stage only means something for a restore: a backup asked to stage
    copies nothing and fails, rather than writing a stage on the other side
    (701370118)."""
    out = copy(players, "TOREMOTE", STAGE_FLAG + "run1")
    assert "Stage is only for a restore" in out and "SCRIPT-RC=0" not in out, out[-3000:]


@pytest.mark.parametrize("stage", ["/home/fpp/media/config", "/home/fpp/media/tmp/filecopy-stage-../../config",
                                   "/home/fpp/media/tmp/filecopy-stage-", "tmp/filecopy-stage-run1"])
def test_stage_is_refused_anywhere_but_a_stage_folder(players, stage):
    """The script runs as root and empties its stage first, so it takes only
    a tmp/filecopy-stage-<id> folder: anything else is refused, and the
    folder it names is left alone (701370118)."""
    local, remote = players
    write(local / "config" / "keep", "kept")
    (remote / "media" / "backups" / "fpp-test").mkdir(parents=True, exist_ok=True)
    out = copy(players, "FROMREMOTE", "Stage:" + stage)
    assert "Invalid stage folder" in out and "SCRIPT-RC=0" not in out, out[-3000:]
    assert (local / "config" / "keep").read_text() == "kept"


@pytest.mark.parametrize("rc,expect", [("0", "BACKUP COMPLETE"), ("1", "BACKUP FAILED (rc=1)")])
def test_the_banner_is_printed_on_its_own_for_copystorage(rc, expect):
    """copystorage.php ends a settings-area restore with the script's own
    banner (--banner <rc>), so the banner text is in one place (701370118)."""
    tree = os.environ.get("FPP_TREE", "")
    script = os.path.join(tree, "scripts", "copy_settings_to_storage.sh")
    if not os.path.exists(script):
        pytest.skip("needs an fpp tree")
    r = subprocess.run(["bash", script, "--banner", rc], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0 and expect in r.stdout and "You may now close this window." in r.stdout, r.stdout + r.stderr
    r = subprocess.run(["bash", script, "--banner", "x; true"], capture_output=True, text=True, timeout=30)
    assert r.returncode != 0 and "BACKUP" not in r.stdout


RUN_USB = r"""
set -e
TREE=$1; LOCAL=$2; DRIVE=$3; BIN=$4; DIRECTION=$5; FOLDER=$6
mkdir -p /home/fpp/media
mount --bind "$LOCAL" /home/fpp/media
mount -t tmpfs tmpfs /tmp
export DRIVE PATH="$BIN:$PATH"
cd /
set +e
copy() { bash "$TREE/scripts/copy_settings_to_storage.sh" sdz9 "$FOLDER" "$DIRECTION" none no no Configuration; }
await() { n=0; until [ -e "$1" ]; do n=$((n+1)); [ $n -lt 100 ] || break; sleep 0.1; done; sleep 0.3; }
if [ -n "$STALE" ]; then mkdir /tmp/smnt; /bin/mount --bind /etc /tmp/smnt; fi
if [ -z "$KILL" ]; then
    copy
    echo "SCRIPT-RC=$?"
else
    # Once its $AT (a stand-in: a mount that is slow, or an rsync that never
    # ends) runs, end the script and the rsync, as systemd does.
    bash "$TREE/scripts/copy_settings_to_storage.sh" sdz9 "$FOLDER" "$DIRECTION" none no no Configuration &
    PID=$!
    await "/tmp/$AT-runs"
    if [ -n "$SECOND" ]; then
        copy
        echo "SECOND-RC=$?"
    fi
    mountpoint -q /tmp/smnt && echo WAS-MOUNTED
    kill -$KILL $PID
    pkill -f '[f]pp-tests-endless'
    wait $PID
    echo "SCRIPT-RC=$?"
    # A mount that outlived the script has ended by then.
    [ "$AT" != mount ] || sleep 1.5
fi
mountpoint -q /tmp/smnt && echo STILL-MOUNTED || echo NOT-MOUNTED
"""


@pytest.fixture
def usb(players, tmp_path):
    """run(direction, folder, kill="", at="rsync", **env): a File Copy with a "USB drive", a
    folder bound to /tmp/smnt by a mount in the script's PATH, holding
    good/ and off, a link that leads off it."""
    # Not under /tmp, which the run covers.
    base = Path(tempfile.mkdtemp(prefix="fpp-tests-usb-", dir="/var/tmp"))
    (base / "tree" / "scripts").mkdir(parents=True)
    shutil.copy(os.path.join(os.environ["FPP_TREE"], "scripts", "copy_settings_to_storage.sh"), base / "tree" / "scripts")
    (base / "drive" / "good").mkdir(parents=True)
    (base / "drive" / "good" / "settings").write_text("")
    (base / "drive" / "off").symlink_to("/etc")
    (base / "bin").mkdir()

    def tool(name, text):
        (base / "bin" / name).write_text("#!/bin/bash\n" + text)
        (base / "bin" / name).chmod(0o755)
    tool("mount", '[ "$AT" != mount ] || { touch /tmp/mount-runs; sleep 1; }\nexec /bin/mount --bind "$DRIVE" /tmp/smnt\n')

    def run(direction, folder, kill="", at="rsync", **env):
        if kill:
            tool("rsync", "touch /tmp/rsync-runs; exec -a fpp-tests-endless sleep 60\n")
        r = subprocess.run(["unshare", "--mount", "--propagation", "private", "bash", "-c", RUN_USB, "bash",
                            str(base / "tree"), str(players[0]), str(base / "drive"), str(base / "bin"), direction, folder],
                           capture_output=True, text=True, timeout=120, env=dict(os.environ, KILL=kill, AT=at, **env))
        return r.stdout + r.stderr
    try:
        yield run
    finally:
        shutil.rmtree(base, ignore_errors=True)


@pytest.mark.parametrize("direction", ["TOUSB", "FROMUSB"])
def test_a_usb_folder_that_leads_off_the_drive_is_refused_and_the_drive_let_go(usb, direction):
    # Regression: fpp 8010b9db9.
    # Regression: fpp feaa4d318.
    """A folder that is a link to somewhere off the USB drive is refused, and
    the drive the script mounted for it is unmounted again."""
    out = usb(direction, "off")
    assert "path: off" in out and "SCRIPT-RC=0" not in out, out[-3000:]
    assert "NOT-MOUNTED" in out, out[-3000:]
    # The control: a folder on the drive is copied to or from.
    out = usb(direction, "good")
    assert "SCRIPT-RC=0" in out and "NOT-MOUNTED" in out, out[-3000:]


def test_a_restore_from_a_usb_folder_that_is_not_there_is_refused(usb):
    # Regression: fpp 8010b9db9.
    out = usb("FROMUSB", "gone")
    assert 'There is no folder "gone"' in out and "SCRIPT-RC=91" in out, out[-3000:]
    assert "NOT-MOUNTED" in out, out[-3000:]


@pytest.mark.parametrize("direction", ["FROMREMOTE", "FROMLOCAL"])
def test_a_restore_from_a_folder_that_is_not_there_is_refused(players, direction):
    # Regression: fpp 8010b9db9.
    """Nothing was copied, so it ends with the code copystorage.php takes as
    that (91). rsync's own, 23, is a restore that got partway too, and asked
    for a reboot and a plugin reinstall."""
    out = copy(players, direction, "Configuration", "Plugins", env={"FOLDER": "gone"})
    assert 'There is no folder "gone"' in out and "SCRIPT-RC=91" in out, out[-3000:]


def test_a_restore_from_a_remote_drive_without_the_folder_is_refused_and_the_drive_let_go(players, tmp_path):
    # Regression: fpp 8010b9db9.
    store = Path(tempfile.mkdtemp(prefix="fpp-tests-usb-", dir="/tmp"))
    try:
        os.chmod(store, 0o755)
        out = copy(players, "FROMREMOTE", "Configuration", env={"FOLDER": "gone", "STORE": str(store), "RSTORAGE": "sda1"})
        assert 'There is no folder "gone" that can be read on the drive sda1 of 127.0.0.1' in out and "SCRIPT-RC=91" in out, out[-3000:]
        assert out.count("Remote Host: 127.0.0.1 reported") == 2, "mounted and unmounted: " + out[-3000:]
    finally:
        shutil.rmtree(store, ignore_errors=True)


@pytest.mark.parametrize("sig", ["TERM", "HUP"])
def test_a_usb_copy_that_is_killed_lets_go_of_the_drive(usb, sig):
    # Regression: fpp b67b276c6.
    """The drive stayed mounted at /tmp/smnt, where File Copy did not list it
    and the Storage tab could not unmount it, until a reboot."""
    out = usb("TOUSB", "good", kill=sig)
    assert "WAS-MOUNTED" in out and "SCRIPT-RC=0" not in out, out[-3000:]
    assert "NOT-MOUNTED" in out, out[-3000:]


def test_a_usb_copy_that_is_killed_as_it_mounts_lets_go_of_the_drive(usb):
    # Regression: fpp 82a8495a4.
    """Killed before the mount had ended, it left the drive mounted."""
    out = usb("TOUSB", "good", kill="TERM", at="mount")
    assert "WAS-MOUNTED" not in out and "SCRIPT-RC=143" in out, out[-3000:]
    assert "NOT-MOUNTED" in out, out[-3000:]


def test_a_second_usb_copy_is_refused_and_leaves_the_firsts_drive_alone(usb):
    # Regression: fpp 845c6b6fb.
    """Both mount at /tmp/smnt: the second mounted its drive over the first's."""
    out = usb("TOUSB", "good", kill="TERM", SECOND="1")
    assert "SECOND-RC=91" in out and "Another USB File Copy is still running" in out, out[-3000:]
    assert "WAS-MOUNTED" in out and "NOT-MOUNTED" in out, out[-3000:]


def test_a_drive_left_by_a_killed_copy_is_let_go_by_the_next(usb):
    # Regression: fpp 845c6b6fb.
    out = usb("TOUSB", "good", STALE="1")
    assert "SCRIPT-RC=0" in out and "NOT-MOUNTED" in out, out[-3000:]


def test_a_restore_from_a_player_with_no_rsync_module_for_its_drives_is_refused(players, tmp_path):
    # Regression: fpp 78c666886.
    """One set up before 2023: its media folder answers, its drive does not.
    Nothing was copied, so it ends with 91, not rsync's 5."""
    store = Path(tempfile.mkdtemp(prefix="fpp-tests-usb-", dir="/tmp"))
    try:
        os.chmod(store, 0o755)
        (store / "fpp-test").mkdir()
        (store / "fpp-test" / "settings").write_text("")
        env = {"STORE": str(store), "RSTORAGE": "sda1"}
        out = copy(players, "FROMREMOTE", "Configuration", env={**env, "NO_DRIVES": "1"})
        assert "refused the connection" in out and "SCRIPT-RC=91" in out, out[-3000:]
        assert out.count("Remote Host: 127.0.0.1 reported") == 2, "mounted and unmounted: " + out[-3000:]
        # The control: with the module, the same restore works.
        out = copy(players, "FROMREMOTE", "Configuration", env=env)
        assert "SCRIPT-RC=0" in out, out[-3000:]
    finally:
        shutil.rmtree(store, ignore_errors=True)


@pytest.mark.parametrize("direction", ["TOREMOTE", "FROMREMOTE"])
@pytest.mark.parametrize("sig", ["TERM", "HUP"])
def test_a_killed_copy_lets_go_of_the_other_players_drive(players, direction, sig):
    # Regression: fpp 07f4ba973.
    """The other player was never asked to unmount it."""
    store = Path(tempfile.mkdtemp(prefix="fpp-tests-usb-", dir="/tmp"))
    try:
        os.chmod(store, 0o777)
        (store / "fpp-test" / "config").mkdir(parents=True)
        (store / "fpp-test" / "settings").write_text("")
        out = copy(players, direction, "Configuration", env={"STORE": str(store), "RSTORAGE": "sda1", "KILL": sig})
        assert "SCRIPT-RC=0" not in out, out[-3000:]
        asked = [line.split("/")[-3:] for line in out.splitlines() if line.startswith("ASKED ")]
        assert asked == [["mount", "sda1", "remote_filecopy"], ["unmount", "sda1", "remote_filecopy"]], out[-3000:]
    finally:
        shutil.rmtree(store, ignore_errors=True)


def killed_restore(players, direction, *flags, **env):
    local, remote = players
    home = (remote / "media") if direction == "FROMREMOTE" else local
    folder = home / "backups" / "fpp-test"
    write(folder / "settings", 'HostName = "backed-up"\n')
    write(folder / "config" / "schedule.json", "[]")
    write(folder / "music" / "song.mp3", "mp3")
    write(folder / "plugins" / "p" / "a", "a")
    out = copy(players, direction, *flags, env={"KILL": "TERM", **env})
    assert "SCRIPT-RC=143" in out, out[-3000:]
    return out, (local / "settings").read_text()


@pytest.mark.parametrize("direction", ["FROMREMOTE", "FROMLOCAL"])
def test_a_restore_killed_partway_asks_for_the_reboot(players, direction):
    # Regression: fpp 56aa93d56.
    """What it had restored by then (Configuration; it is killed in Music) is
    the fpp user's and asks for the reboot, which copystorage.php, killed with
    it, does after a restore that ends."""
    out, settings = killed_restore(players, direction, "Configuration", "Music", KILL_AT="2")
    assert 'HostName = "backed-up"' in settings, settings
    assert "RESTORED-MARKER" in out, out[-3000:]
    assert 'rebootFlag = "1"' in settings and 'BootActions = "settings"' in settings, settings
    assert "pluginReinstall" not in settings, settings
    assert (players[0] / "config" / "schedule.json").stat().st_uid == pwd.getpwnam("fpp").pw_uid


def test_a_restore_of_plugins_killed_partway_asks_for_their_reinstall(players):
    # Regression: fpp 56aa93d56.
    out, settings = killed_restore(players, "FROMLOCAL", "Plugins", "Music", KILL_AT="2")
    assert "RESTORED-MARKER" in out and 'pluginReinstallNeededAfterOS = "1"' in settings, settings


@pytest.mark.parametrize("direction,flags", [("FROMLOCAL", ["Music"]), ("FROMLOCAL", [STAGE_FLAG + "run1"]), ("TOLOCAL", ["Configuration"])])
def test_a_killed_copy_that_restored_no_setup_asks_for_no_reboot(players, direction, flags):
    # Regression: fpp 56aa93d56.
    """Media, a settings-area restore (nothing is in place yet), and a backup."""
    out, settings = killed_restore(players, direction, *flags)
    assert "RESTORED-MARKER" not in out and "rebootFlag" not in settings, out[-3000:] + settings


def test_a_restore_marks_the_reboot_itself(players):
    # Regression: fpp 56aa93d56.
    """copystorage.php can have been killed while this ran on."""
    local, _ = players
    write(local / "backups" / "fpp-test" / "settings", "")
    out = copy(players, "FROMLOCAL", "Configuration")
    assert "SCRIPT-RC=0" in out and "RESTORED-MARKER" in out, out[-3000:]
    assert 'rebootFlag = "1"' in (local / "settings").read_text()


# What a backup folder has, and an item it has none of
LACKS = [("music/a.mp3", "Configuration"), ("config/plugin.x", "Configuration"), ("config/backups/a.json", "Configuration"),
         ("config/cape-eeprom.bin", "Configuration"), ("config/schedule.json", "Plugins"), ("config/schedule.json", "EEPROM"),
         ("config/schedule.json", "JsonBackups"), ("music/a.mp3", "Videos"), ("backups/a/settings", "All"), ("", "All"),
         ("System Volume Information/a", "All"), ("System Volume Information/a", "Configuration"), ("._x", "Configuration"),
         ("photos/a.jpg", "Configuration"), ("photos/a.jpg", "All"), ("MyShow/config/a", "Configuration"), ("MyShow/config/a", "All"),
         ("Plugins/x/a", "Plugins"), ("Config/schedule.json", "Configuration")]  # not what its rsync filters match
HAS = [("settings", "Configuration"), ("config/schedule.json", "Configuration"), ("config/my file.json", "Configuration"),
       ("config/plugin.x", "Plugins"), ("plugins/x/a", "Plugins"), ("plugindata/a", "Plugins"), ("config/cape-eeprom.bin", "EEPROM"),
       ("config/backups/a.json", "JsonBackups"), ("music/a.mp3", "Music"), ("music/a.mp3", "All"), ("scripts/a.sh", "Scripts"),
       ("Music/a.mp3", "Music"), ("Config/Backups/a.json", "JsonBackups")]  # as a FAT drive finds them


@pytest.mark.parametrize("direction", ["FROMREMOTE", "FROMLOCAL"])
def test_a_restore_of_items_the_backup_lacks_is_refused(players, direction):
    # Regression: fpp 779824618.
    """Its rsync ended with 23, a partial copy's code too, so it asked for a
    reboot.  An item that is there is restored, alone or with one that isn't."""
    local, remote = players
    folder = ((remote / "media") if direction == "FROMREMOTE" else local) / "backups" / "fpp-test"
    wrong = []
    for path, item in LACKS + HAS:
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir(parents=True)
        if path:
            write(folder / path, "x")
        out = copy(players, direction, item)
        refused = "has none of the chosen items" in out and "SCRIPT-RC=91" in out
        if refused != ((path, item) in LACKS) or ("SCRIPT-RC=91" in out) != refused:
            wrong.append((path, item, out[-400:]))
    assert not wrong, wrong
    shutil.rmtree(folder)
    write(folder / "scripts" / "b.sh", "x")
    out = copy(players, direction, "Videos", "Scripts")
    assert "none of the chosen items" not in out and (local / "scripts" / "b.sh").is_file(), out[-3000:]


def test_a_restore_with_delete_extras_of_an_empty_folder_deletes_nothing(players):
    # Regression: fpp 779824618.
    local, _ = players
    (local / "backups" / "fpp-test").mkdir(parents=True)
    write(local / "music" / "song.mp3", "mp3")
    out = copy(players, "FROMLOCAL", "All", env={"DELETE": "yes"})
    assert "SCRIPT-RC=91" in out, out[-3000:]
    assert (local / "settings").is_file() and (local / "config" / "cape-eeprom.bin").is_file()


@pytest.mark.parametrize("direction", ["FROMREMOTE", "FROMLOCAL"])
def test_a_restore_with_delete_extras_leaves_alone_what_the_backup_has_none_of(players, direction):
    # Regression: fpp 779824618.
    """Configuration and Plugins from a backup of only music deleted this
    player's settings and plugins, and said it had worked."""
    local, remote = players
    folder = ((remote / "media") if direction == "FROMREMOTE" else local) / "backups" / "fpp-test"
    write(folder / "music" / "new.mp3", "mp3")
    write(local / "music" / "old.mp3", "mp3")
    write(local / "plugins" / "p" / "a", "a")
    out = copy(players, direction, "Configuration", "Plugins", "Music", env={"DELETE": "yes"})
    assert "SCRIPT-RC=0" in out, out[-3000:]
    assert "The backup has no Configuration" in out and "The backup has no Plugins" in out, out[-3000:]
    assert (local / "settings").is_file() and (local / "config" / "cape-eeprom.bin").is_file() and (local / "plugins" / "p" / "a").is_file()
    # The control: Delete extras did delete, in the item that is there.
    assert (local / "music" / "new.mp3").is_file() and not (local / "music" / "old.mp3").exists()


@pytest.mark.parametrize("direction", ["FROMREMOTE", "FROMLOCAL"])
@pytest.mark.parametrize("item,path", [("All", "music/new.mp3"), ("All", "photos/a.jpg"), ("Configuration", "MyShow/config/a"),
                                       ("Plugins", "Plugins/x/a")])
def test_a_restore_with_delete_extras_of_a_folder_without_the_settings_is_refused(players, direction, item, path):
    # Regression: fpp 5c17fbd8a.
    """Any name in the folder counted as the item, and Delete extras then
    deleted this player's."""
    local, remote = players
    folder = ((remote / "media") if direction == "FROMREMOTE" else local) / "backups" / "fpp-test"
    write(folder / path, "x")
    write(local / "plugins" / "p" / "a", "a")
    out = copy(players, direction, item, env={"DELETE": "yes"})
    assert "SCRIPT-RC=91" in out and "RESTORED-MARKER" not in out, out[-3000:]
    assert (local / "settings").is_file() and (local / "config" / "cape-eeprom.bin").is_file() and (local / "plugins" / "p" / "a").is_file()


def test_a_restore_of_all_without_delete_extras_takes_a_backup_of_only_music(players):
    # Regression: fpp 5c17fbd8a.
    local, _ = players
    write(local / "backups" / "fpp-test" / "music" / "new.mp3", "mp3")
    out = copy(players, "FROMLOCAL", "All")
    assert "none of the chosen items" not in out and (local / "music" / "new.mp3").is_file(), out[-3000:]


def test_a_skipped_item_asks_for_no_reboot_and_the_banner_does_not_claim_it(players):
    # Regression: fpp 5c17fbd8a.
    local, _ = players
    write(local / "backups" / "fpp-test" / "music" / "new.mp3", "mp3")
    out = copy(players, "FROMLOCAL", "Music", "Plugins", "Configuration")
    assert "SCRIPT-RC=0" in out and "The backup has no Plugins" in out, out[-3000:]
    assert "All selected items" not in out and "that the backup has have been successfully copied" in out, out[-3000:]
    assert "RESTORED-MARKER" not in out and "rebootFlag" not in (local / "settings").read_text(), out[-3000:]
