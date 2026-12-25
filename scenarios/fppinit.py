"""Run one fppinit action against a throwaway copy of the system.

fppinit is FPP's boot-time setup tool: it reads /home/fpp/media and writes
/etc, /boot/firmware and the media config, and runs systemctl, modprobe,
amixer, reboot and the like. A sandbox runs the real binary from the tree
under test with none of that reaching the machine:

- the root filesystem is an overlay whose writes land in a scratch upper
  directory -- read back with written();
- the media directory is one the scenario fills, passed in FPP_MEDIA_DIR
  (so /home/fpp/media is never touched), and /boot/firmware is another;
- /dev holds only null/zero/random/urandom/full, /sys is read-only, /run
  and /tmp are empty, and the action runs in its own PID namespace, so it
  can't see a disk, a bus or another process;
- commands with side effects outside the filesystem are stubs that record
  their arguments (calls()) and succeed; mount and umount among them, which
  also say on stderr that nothing was mounted (unstub() gives a scenario
  the real one, its mounts confined to the sandbox's mount namespace);
- sudo runs its command as is (the sandbox is root already), so a
  script's "$SUDO rm ..." does what it says rather than failing to find
  sudo -- the scenario image has none;
- the capabilities to load a module, reboot, set the clock or do raw I/O
  are dropped, so a command missing from the stub list fails instead.

Needs root and mount/PID namespaces: run-local.sh has both. Skipped where
they can't be made (a container without CAP_SYS_ADMIN).

Some boot steps are compiled in for one kind of board only. A test marked
fppinit_board("pi"), "bb64" or "bbb" gets that board's fppinit in the sandbox:
on the board the tree's own, and in the container the tree's boot sources
built once more with the board's PLATFORM_ define (platform_fppinit()). What
such a build reads of the board itself (its /proc/device-tree) is still the
machine's.
"""

import concurrent.futures
import contextlib
import fcntl
import glob
import json
import os
import shlex
import shutil
import subprocess
import tempfile

import pytest

# Run for their effect on the system, not the filesystem: stubbed.
STUBS = [
    "systemctl", "journalctl", "modprobe", "rmmod", "insmod", "depmod", "reboot", "shutdown",
    "poweroff", "halt", "amixer", "aplay", "arecord", "alsactl", "udevadm", "pkill", "killall",
    "timedatectl", "hostnamectl", "hostname", "nmcli", "iw", "iwconfig", "wpa_cli", "ifup",
    "ifdown", "dhclient", "rfkill", "hwclock", "i2cdetect", "i2cget", "i2cset", "fdisk", "sfdisk",
    "parted", "resize2fs", "growpart", "mount", "umount", "pw-cli", "pw-dump", "pactl", "wpctl",
    "vcgencmd", "raspi-config", "rpi-eeprom-config", "apt-get", "dpkg", "update-rc.d",
    "a2enmod", "a2dismod", "apachectl", "ssh-keygen", "chpasswd", "setfont",
    "dpkg-reconfigure", "systemd-run",
]

# Stubs whose no-op changes what the filesystem looks like afterwards, so a
# scenario that relied on one would otherwise go on with a filesystem the
# script never had: these say so as well as recording the call.
LOUD_STUBS = {"mount", "umount"}

DEVICES = ["null", "zero", "random", "urandom", "full"]

MEDIA = "/fpp-test-media"  # where the media directory appears to fppinit


def _stub(log, loud=False):
    # Prints /fppinit-state/<command>.<argument>.out for the first argument
    # that has one (stub_output()), so a scenario can give a verb its output;
    # called with no arguments (pw-dump), /fppinit-state/<command>..out.
    note = ("echo \"fppinit sandbox: $(basename \"$0\") is a stub, nothing done: $*\" >&2\n"
            if loud else "")
    return ("#!/bin/sh\n"
            f"printf '%s\\n' \"$(basename \"$0\") $*\" >> {log}\n"
            + note +
            "if [ $# -eq 0 ] && [ -f \"/fppinit-state/$(basename \"$0\")..out\" ]; then\n"
            "    cat \"/fppinit-state/$(basename \"$0\")..out\"\n"
            "fi\n"
            "for a in \"$@\"; do\n"
            "    f=\"/fppinit-state/$(basename \"$0\").$a.out\"\n"
            "    if [ -f \"$f\" ]; then cat \"$f\"; break; fi\n"
            "done\n"
            "exit 0\n")


# systemctl answers from, and updates, a state directory: is-active and
# is-enabled report what a scenario set with service() (or what an earlier
# call in the run changed), so fppinit's decisions can be steered and its
# stop/start/enable calls checked in order.
SYSTEMCTL = r"""#!/bin/sh
printf '%s\n' "systemctl $*" >> /fppinit-calls.log
S=/fppinit-state
verb=
rc=0
noblock=
for a in "$@"; do
    case "$a" in
        --no-block) noblock=1; continue ;;
        -*) continue ;;
    esac
    if [ -z "$verb" ]; then verb=$a; continue; fi
    n=${a%.service}
    case "$verb" in
        is-active)
            st=$(cat "$S/$n.active" 2>/dev/null || echo inactive); echo "$st"
            [ "$st" = active ] || rc=3 ;;
        is-enabled)
            st=$(cat "$S/$n.enabled" 2>/dev/null || echo disabled); echo "$st"
            [ "$st" = enabled ] || rc=1 ;;
        stop|kill)
            # a stop that never returns (stop_hang()); the unit stays active
            if [ "$verb" = stop ] && [ -f "$S/$n.stophang" ]; then exec sleep "$(cat "$S/$n.stophang")"; fi
            echo inactive > "$S/$n.active" ;;
        start|restart|reload-or-restart|try-restart)
            # a start job waiting on its device, or on a unit ordered after the
            # caller (start_delay()); --no-block queues the job and returns at
            # once, as the real systemctl does
            if [ -f "$S/$n.startdelay" ] && [ -n "$noblock" ]; then
                (sleep "$(cat "$S/$n.startdelay")"; echo active > "$S/$n.active") >/dev/null 2>&1 &
                continue
            fi
            if [ -f "$S/$n.startdelay" ]; then sleep "$(cat "$S/$n.startdelay")"; fi
            echo active > "$S/$n.active" ;;
        enable) echo enabled > "$S/$n.enabled" ;;
        disable|mask) echo disabled > "$S/$n.enabled" ;;
    esac
done
exit $rc
"""


# sudo, which the scenario image doesn't have: options are dropped (-u fpp
# runs as root here, as everything in the sandbox does) and the command run
# through env, so "sudo VAR=value cmd" works as it does with the real one.
# A command that isn't there fails, as it would.
SUDO = """#!/bin/sh
while [ $# -gt 0 ]; do
    case "$1" in
        -u|-g|-p|-C|-h|-r|-t|-U) shift 2 ;;
        --) shift; break ;;
        -*) shift ;;
        *) break ;;
    esac
done
exec env "$@"
"""


# The boards fppinit is built for: the define, and what the board's device
# tree calls it.
PLATFORMS = {"pi": ("PLATFORM_PI", ("Raspberry Pi",)),
             "bb64": ("PLATFORM_BB64", ("BeagleBoard.org PocketBeagle2", "BeagleBoard.org BeaglePlay")),
             "bbb": ("PLATFORM_BBB", ("TI AM335x",))}
_built = {}


def _board():
    try:
        with open("/proc/device-tree/model") as f:
            model = f.read()
    except OSError:
        return None
    return next((p for p, (_, names) in PLATFORMS.items() if model.startswith(names)), None)


def platform_fppinit(tree, platform):
    """The path of `tree`'s fppinit as built for `platform`, compiled here on
    first use with the flags of the run's flavor (what fppinit.mk builds,
    with the board's define in place of the container's). None where the
    tree's own is that already."""
    if _board() == platform:
        return None
    if not os.path.exists("/etc/fpp/container"):
        pytest.skip(f"needs a {platform} build of fppinit: that board, or the container, which builds one")
    if (tree, platform) in _built:
        return _built[tree, platform]
    flavor = os.environ.get("FPP_FLAVOR", "")
    flags = {"asan": ["-O1", "-fsanitize=address", "-fno-omit-frame-pointer"],
             "tsan": ["-O1", "-fsanitize=thread", "-fno-omit-frame-pointer"],
             "coverage": ["-O0", "--coverage"]}.get(flavor, ["-O1"])
    src = os.path.join(tree, "src")
    if flavor == "coverage":
        # In the tree, as its own objects are: the counts land beside them,
        # where scripts/coverage-report.sh looks.
        out = os.path.join(src, f"fppinit-{platform}")
        os.makedirs(out, exist_ok=True)
    else:
        out = tempfile.mkdtemp(prefix=f"fppinit-{platform}-")
    exe = os.path.join(out, "fppinit")
    cxx = (["ccache"] if shutil.which("ccache") else []) + ["g++"]
    sources = ["boot/FPPINIT.cpp", "boot/FPPINIT_Config.cpp", "boot/FPPINIT_Network.cpp",
               "boot/FPPINIT_Audio.cpp", "common_mini.cpp"]

    def compile_one(rel):
        obj = os.path.join(out, os.path.basename(rel)[:-4] + ".o")
        r = subprocess.run([*cxx, "-std=gnu++23", "-g", "-Wno-psabi", "-DNOPCH", *flags,
                            f"-D{PLATFORMS[platform][0]}", "-DCAPEDETECT=1", "-I", src,
                            "-I", "/usr/include/jsoncpp", "-c", os.path.join(src, rel), "-o", obj],
                           capture_output=True, text=True, timeout=600)
        assert r.returncode == 0, f"{rel} does not build for {platform}:\n{r.stderr[-4000:]}"
        return obj

    with open(os.path.join(out, "lock"), "w") as lock:
        # Runs of one commit share the tree: one builds, the others use it.
        fcntl.flock(lock, fcntl.LOCK_EX)
        newest = max(os.path.getmtime(os.path.join(src, r)) for r in sources)
        if not os.path.exists(exe) or os.path.getmtime(exe) < newest:
            with concurrent.futures.ThreadPoolExecutor(3) as pool:
                objs = list(pool.map(compile_one, sources))
            r = subprocess.run(["g++", *flags, *objs, "-ljsoncpp", "-lsystemd", "-lgpiodcxx", "-lgpiod",
                                "-lpthread", "-o", exe + ".new"], capture_output=True, text=True, timeout=600)
            assert r.returncode == 0, f"fppinit does not link for {platform}:\n{r.stderr[-4000:]}"
            os.rename(exe + ".new", exe)
    _built[tree, platform] = exe
    return exe


class Link:
    """A symlink in a directory given to fake_path(), to `target` -- say a
    /sys/class/net/<if>/device link into a USB device's tree."""

    def __init__(self, target):
        self.target = target


class FppinitSandbox:
    def __init__(self, tree):
        self.tree = os.path.realpath(tree)
        self.dir = tempfile.mkdtemp(prefix="fppinit-")
        self.media = os.path.join(self.dir, "media")
        self.boot = os.path.join(self.dir, "boot")
        for d in ("config", "logs", "tmp", "music", "sequences", "playlists", "plugins",
                  "scripts", "upload", "videos", "images", "effects", "plugindata"):
            os.makedirs(os.path.join(self.media, d))
        os.makedirs(self.boot)
        self.state = os.path.join(self.dir, "state")
        os.makedirs(self.state)
        self.upper = None
        self.root_files = {}
        self.unstubbed = set()
        self.fakes = {}
        self.devices = []
        self.device_files = {}
        self.exe = None
        self.tree_dirs = {}

    def write(self, rel, content):
        """Write a file into the sandbox's media directory (JSON for a dict
        or list)."""
        path = os.path.join(self.media, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(json.dumps(content, indent=2) if isinstance(content, (dict, list)) else content)

    def service(self, name, enabled=None, active=None):
        """The state the stubbed systemctl starts this run with for a unit."""
        for what, value, yes, no in (("enabled", enabled, "enabled", "disabled"),
                                     ("active", active, "active", "inactive")):
            if value is not None:
                with open(os.path.join(self.state, f"{name}.{what}"), "w") as f:
                    f.write((yes if value else no) + "\n")

    def stub_output(self, command, argument, text):
        """What a stubbed command prints when called with `argument` (say
        amixer with scontrols), or with no arguments at all when `argument`
        is "" (pw-dump); otherwise the stubs print nothing. The command is
        stubbed in /usr/bin even where it isn't installed."""
        with open(os.path.join(self.state, f"{command}.{argument}.out"), "w") as f:
            f.write(text)

    def unstub(self, command):
        """Leave a command from the stub list as the system has it for each
        later run. For mount: the sandbox is a mount namespace of its own,
        so what is mounted in it goes no further."""
        assert command in STUBS and command != "systemctl", command
        self.unstubbed.add(command)

    def stub_if_missing(self, *paths):
        """Stub the commands at these absolute paths where the system lacks
        them (the container has no modprobe or hwclock, and fpprtc runs them
        by full path), recording calls like the rest of the stubs."""
        for path in paths:
            if not os.path.exists(path):
                self.root_file(path, _stub("/fppinit-calls.log"))

    def start_delay(self, name, seconds):
        """Make the stubbed systemctl take `seconds` to start or restart this
        unit, as a start job waiting on a device that isn't there does."""
        with open(os.path.join(self.state, f"{name}.startdelay"), "w") as f:
            f.write(f"{seconds}\n")

    def stop_hang(self, name, seconds):
        """Make the stubbed systemctl's stop of this unit take `seconds`
        (it sleeps, as a unit whose stop never finishes does), leaving it
        active; kill still stops it."""
        with open(os.path.join(self.state, f"{name}.stophang"), "w") as f:
            f.write(f"{seconds}\n")

    def root_file(self, path, content):
        """A file at an absolute path outside the media and boot directories
        as each later run starts (a script, from its "#!", is executable),
        or None to remove one the system has. Under /opt/fpp, the tree under
        test, the file is bound over one the tree has: the tree is the real
        one, shared with every other scenario, so nothing may be written or
        removed there."""
        if self._in_tree(path):
            assert content is not None, f"{path}: the tree's files can't be removed"
            assert os.path.isfile(self._tree_path(path)), f"{path}: only a file the tree has can be replaced"
        self.root_files[path] = content

    def clear(self, *patterns):
        """Each later run starts without the machine's own files matching
        these glob patterns: the sandbox is an overlay of its /, so what a
        configured player's /etc holds is otherwise there too. A file the
        scenario has planted stays."""
        for path in (p for pattern in patterns for p in glob.glob(pattern)):
            assert not self._in_tree(path), path
            self.root_files.setdefault(path, None)

    def tree_dir(self, path, files):
        """For each later run, {relative path: content} in place of a
        directory the tree has, named by its /opt/fpp path. It is bound over:
        the tree itself is not written to."""
        assert self._in_tree(path) and os.path.isdir(self._tree_path(path)), path
        self.tree_dirs[path] = files

    def _in_tree(self, path):
        return any(path == d or path.startswith(d + "/") for d in ("/opt/fpp", self.tree))

    def _tree_path(self, path):
        return self.tree + path[len("/opt/fpp"):] if path.startswith("/opt/fpp") else path

    def fake_path(self, path, content):
        """Bind something of the scenario's over a path the kernel provides
        under /proc or /sys, for each later run: a file's content (a str or bytes), or
        a directory given as {relative path: content} -- say /proc/asound
        with a sound card that isn't there, or a connector's status. The
        path must exist on the machine; nothing else in /proc or /sys moves.
        In a directory, a Link() content is a symlink; the files are
        writable, and faked() reads one back after a run."""
        assert path.startswith(("/proc/", "/sys/")), path
        if not os.path.exists(path):
            # Nothing to bind over, and /sys is read-only in the sandbox: a
            # Docker Desktop VM has no /sys/class/thermal, for one.
            pytest.skip(f"no {path} on this machine to fake")
        self.fakes[path] = content

    def device(self, name):
        """Give later runs the machine's /dev/<name> as well -- a gpiochip,
        say, for a step that drives a real line."""
        assert "/" not in name and os.path.exists("/dev/" + name), name
        self.devices.append(name)

    def device_file(self, name, path):
        """Give later runs a /dev/<name> that is the plain file at `path`:
        an eMMC with known contents, with no device behind it."""
        assert "/" not in name and os.path.isfile(path), (name, path)
        self.device_files[name] = path

    def settings(self, **kv):
        with open(os.path.join(self.media, "settings"), "a") as f:
            for k, v in kv.items():
                f.write(f'{k} = "{v}"\n')

    def run(self, action, *args, timeout=120):
        """Run `fppinit <action> <args>` in a fresh sandbox. Returns the
        CompletedProcess; output and exit status are the caller's to judge."""
        return self._run(["/opt/fpp/src/fppinit", action, *args], timeout=timeout)

    def capedetect(self, *args, timeout=120):
        """Run `fppcapedetect <args>` in a fresh sandbox, as fppinit's
        detectCape step does. CapeUtils names /home/fpp/media throughout
        rather than taking FPP_MEDIA_DIR, so for this run the media
        directory is mounted there as well. The sandbox has no i2c device,
        so the only cape found is a virtual one in config/cape-eeprom.bin."""
        if not os.path.exists(os.path.join(self.tree, "src", "fppcapedetect")):
            pytest.skip("no fppcapedetect in the tree under test (not built in a container)")
        return self._run(["/opt/fpp/src/fppcapedetect", *args], timeout=timeout, media_home=True)

    def _run(self, argv, timeout=120, media_home=False):
        run_dir = tempfile.mkdtemp(prefix="run-", dir=self.dir)
        self.upper = os.path.join(run_dir, "upper")
        root = os.path.join(run_dir, "root")
        work = os.path.join(run_dir, "work")
        for d in (self.upper, root, work):
            os.makedirs(d)
        log = "/fppinit-calls.log"
        stub_lines = []
        systemctl = shutil.which("systemctl", path="/usr/bin:/bin") or "/usr/bin/systemctl"
        for name in STUBS:
            if name == "systemctl" or name in self.unstubbed:
                continue
            # The command's own path, not what it links to: on systemd
            # systems reboot/poweroff/halt are links to systemctl.
            path = shutil.which(name, path="/usr/sbin:/usr/bin:/sbin:/bin")
            if not path and any(f.startswith(name + ".") for f in os.listdir(self.state)):
                # not installed here, but given output with stub_output()
                path = "/usr/bin/" + name
            if path:
                stub_lines.append(f"stub {shlex.quote(path)}" + (" loud" if name in LOUD_STUBS else ""))
        roots = os.path.join(run_dir, "root-files")
        root_lines = []
        for i, (path, content) in enumerate(self.root_files.items()):
            dest = '"$R"' + shlex.quote(path)
            if content is None:
                root_lines.append(f"rm -rf {dest}")
                continue
            os.makedirs(roots, exist_ok=True)
            src = os.path.join(roots, str(i))
            with open(src, "w") as f:
                f.write(content)
            mode = "755" if content.startswith("#!") else "644"
            os.chmod(src, int(mode, 8))
            if self._in_tree(path):
                # bound over, not copied: the tree is mounted through
                root_lines.append(f"mount --bind {shlex.quote(src)} {dest}")
            else:
                # rm first: a destination that is an absolute symlink (/usr/bin/php ->
                # /etc/alternatives/php) would otherwise be written through to the
                # machine's own file, since "$R" is not a chroot for this shell.
                root_lines.append(f'mkdir -p "$(dirname {dest})"; rm -f {dest}; cp {shlex.quote(src)} {dest}; chmod {mode} {dest}')
        device_lines = [f'touch "$R/dev/{name}"; mount --bind {shlex.quote(path)} "$R/dev/{name}"'
                        for name, path in self.device_files.items()]
        fake_lines = []
        for i, (path, content) in enumerate(self.fakes.items()):
            src = os.path.join(run_dir, f"fake-{i}")
            if isinstance(content, dict):
                for rel, text in content.items():
                    f = os.path.join(src, rel)
                    os.makedirs(os.path.dirname(f), exist_ok=True)
                    if isinstance(text, Link):
                        os.symlink(text.target, f)
                        continue
                    with open(f, "wb" if isinstance(text, bytes) else "w") as fh:
                        fh.write(text)
                os.makedirs(src, exist_ok=True)
            else:
                with open(src, "wb" if isinstance(content, bytes) else "w") as fh:
                    fh.write(content)
            fake_lines.append(f'mount --bind {shlex.quote(src)} "$R"{shlex.quote(path)}')
        for i, (path, files) in enumerate(self.tree_dirs.items()):
            src = os.path.join(run_dir, f"tree-dir-{i}")
            os.makedirs(src)
            for rel, content in files.items():
                f = os.path.join(src, rel)
                os.makedirs(os.path.dirname(f), exist_ok=True)
                with open(f, "w") as fh:
                    fh.write(json.dumps(content) if isinstance(content, (dict, list)) else content)
            root_lines.append(f'mount --bind {shlex.quote(src)} "$R"{shlex.quote(path)}')
        if self.exe:
            root_lines.append(f'mount --bind {shlex.quote(self.exe)} "$R/opt/fpp/src/fppinit"')
        # A device's coverage run sends the counts outside the tree
        # (GCOV_PREFIX), which needs binding in the same way.
        gcov = ""
        prefix = os.environ.get("GCOV_PREFIX")
        if prefix:
            os.makedirs(prefix, exist_ok=True)
            gcov = f'mkdir -p "$R"{shlex.quote(prefix)}; mount --bind {shlex.quote(prefix)} "$R"{shlex.quote(prefix)}'
        home = ""
        if media_home:
            home = f'mkdir -p "$R/home/fpp/media"; mount --bind {shlex.quote(self.media)} "$R/home/fpp/media"'
            # PHP (www/config.php) takes the tree's www/media_root.txt over
            # /home/fpp/media. Under run.sh that file is a mount of the run's
            # own, which the tree's plain --bind above leaves behind: what is
            # seen here is the empty file Docker made to mount it on, so the
            # media directory would be "" and the settings "/settings".
            # Point it at /home/fpp/media, where the media is for this run.
            root_txt = os.path.join(run_dir, "media_root.txt")
            with open(root_txt, "w") as f:
                f.write("/home/fpp/media\n")
            home += (f'\nif [ -e "$R/opt/fpp/www/media_root.txt" ]; then'
                     f' mount --bind {shlex.quote(root_txt)} "$R/opt/fpp/www/media_root.txt"; fi')
        script = f"""
set -e
R={shlex.quote(root)}
mount -t overlay overlay -o lowerdir=/,upperdir={shlex.quote(self.upper)},workdir={shlex.quote(work)} "$R"
mount -t tmpfs -o mode=755 tmpfs "$R/dev"
for d in {' '.join(DEVICES + self.devices)}; do touch "$R/dev/$d"; mount --bind "/dev/$d" "$R/dev/$d"; done
{chr(10).join(device_lines)}
ln -s /proc/self/fd "$R/dev/fd"
mount -t proc proc "$R/proc"
mount --bind "$R/proc/sys" "$R/proc/sys"; mount -o remount,bind,ro "$R/proc/sys"
[ -e "$R/proc/sysrq-trigger" ] && mount --bind /dev/null "$R/proc/sysrq-trigger"
mount --rbind /sys "$R/sys"; mount -o remount,bind,ro "$R/sys"
{chr(10).join(fake_lines)}
mount -t tmpfs tmpfs "$R/run"
mount -t tmpfs -o mode=1777 tmpfs "$R/tmp"
mkdir -p "$R{MEDIA}" "$R/boot/firmware" "$R/opt/fpp"
mount --bind {shlex.quote(self.media)} "$R{MEDIA}"
mount --bind {shlex.quote(self.boot)} "$R/boot/firmware"
mount --bind {shlex.quote(self.tree)} "$R/opt/fpp"
# Also at its own path, which a coverage build writes its .gcda counts to:
# on the overlay they would be thrown away with the sandbox.
mkdir -p "$R"{shlex.quote(self.tree)}; mount --bind {shlex.quote(self.tree)} "$R"{shlex.quote(self.tree)}
{gcov}
{home}
stub() {{
    rm -f "$R$1"
    if [ "$2" = loud ]; then printf '%s' {shlex.quote(_stub(log, loud=True))} > "$R$1"
    else printf '%s' {shlex.quote(_stub(log))} > "$R$1"; fi
    chmod 755 "$R$1"
}}
mkdir -p "$R/fppinit-state"; cp -a {shlex.quote(self.state)}/. "$R/fppinit-state/"
{chr(10).join(stub_lines)}
rm -f "$R/usr/bin/sudo"; printf '%s' {shlex.quote(SUDO)} > "$R/usr/bin/sudo"; chmod 755 "$R/usr/bin/sudo"
{chr(10).join(root_lines)}
rm -f "$R{systemctl}"; printf '%s' {shlex.quote(SYSTEMCTL)} > "$R{systemctl}"; chmod 755 "$R{systemctl}"
: > "$R{log}"
set +e
chroot "$R" setpriv --bounding-set -sys_module,-sys_boot,-sys_time,-sys_rawio \\
    --inh-caps -sys_module,-sys_boot,-sys_time,-sys_rawio \\
    {' '.join(shlex.quote(a) for a in argv)}
rc=$?
# This shell is PID 1 here, and its exit kills whatever is left in the
# namespace -- including fppinit's log writer (teeOutput), still draining.
# Give the stragglers up to 5 s to finish. Counted with a glob: an ls and
# a grep are processes here too, and made every run take the 5 s.
n=0
while [ $n -lt 100 ]; do
    set -- /proc/[0-9]*
    [ $# -gt 1 ] || break
    sleep 0.05; n=$((n + 1))
done
exit $rc
"""
        probe = subprocess.run(["unshare", "--mount", "--pid", "--fork", "true"],
                               capture_output=True)
        if probe.returncode:
            pytest.skip("cannot make mount/PID namespaces here: "
                        + probe.stderr.decode(errors="replace").strip())
        env = dict(os.environ)
        env.pop("LD_PRELOAD", None)
        env.setdefault("ASAN_OPTIONS", "detect_leaks=0")
        # Scripts take their home directory from it too (scripts/common, since
        # FPP 11), so with the media in its real place it says so.
        env["FPP_MEDIA_DIR"] = "/home/fpp/media" if media_home else MEDIA
        # --kill-child: a timeout kills unshare, and only unshare.  Without
        # it the sandbox's PID 1 and a wedged fppinit/fppcapedetect under it
        # kept spinning after the test had failed (one ran 8 hours).
        return subprocess.run(["unshare", "--mount", "--pid", "--kill-child", "--mount-proc",
                               "--propagation", "private",
                               "sh", "-c", script], capture_output=True, text=True,
                              timeout=timeout, env=env)

    def written(self, path):
        """What the last run left at an absolute path outside the media and
        boot directories (None if it didn't write it)."""
        p = os.path.join(self.upper, path.lstrip("/"))
        if os.path.isfile(p):
            with open(p, errors="replace") as f:
                return f.read()
        return None

    def faked(self, path, rel=""):
        """What a file given with fake_path() held at the end of the last
        run: the file itself, or `rel` inside a faked directory (what
        fppinit wrote to a sysfs attribute, say)."""
        i = list(self.fakes).index(path)
        with open(os.path.join(os.path.dirname(self.upper), f"fake-{i}", rel)) as f:
            return f.read()

    def calls(self):
        """The stubbed commands the last run invoked, one string each."""
        p = os.path.join(self.upper, "fppinit-calls.log")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return [l.rstrip("\n") for l in f if l.strip()]

    def media_file(self, rel):
        with open(os.path.join(self.media, rel)) as f:
            return f.read()

    def media_exists(self, rel):
        return os.path.lexists(os.path.join(self.media, rel))

    def write_bytes(self, rel, data):
        path = os.path.join(self.media, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)

    def boot_file(self, rel):
        with open(os.path.join(self.boot, rel)) as f:
            return f.read()

    def cleanup(self):
        shutil.rmtree(self.dir, ignore_errors=True)


@contextlib.contextmanager
def sandbox(platform=None):
    """A sandbox for one test, with the fppinit of `platform` (pi, bb64 or
    bbb) or the tree's own."""
    tree = os.environ.get("FPP_TREE")
    if not tree or not os.path.exists(os.path.join(tree, "src", "fppinit")):
        pytest.skip("no fppinit in the tree under test")
    if os.geteuid() != 0:
        pytest.skip("fppinit sandbox needs root")
    sb = FppinitSandbox(tree)
    try:
        if platform:
            sb.exe = platform_fppinit(sb.tree, platform)
        yield sb
    finally:
        sb.cleanup()


@pytest.fixture
def fppinit(request):
    """sandbox(), for the board a test is marked with
    (pytest.mark.fppinit_board("pi")) or none."""
    mark = request.node.get_closest_marker("fppinit_board")
    with sandbox(mark.args[0] if mark else None) as sb:
        yield sb
