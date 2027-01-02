"""An FPPOS upgrade whose browser goes away: SD/upgradeOS-part2.sh copies on,
and leaves word that a finished copy still has to be restarted into. Its steps
are run on their own against scratch trees, as in test_os_upgrade_steps.py;
web/tests/fppos-copied-banner.spec.ts has the banner.

part2 comes from the new image, so it runs under the upgrade page of the FPP
being replaced. Before FPP 10.2 that page dies when its browser disconnects.

Regression: 8a3039f2f. part2 wrote to the dead page's pipe, so the copy
stopped half way (rsync's exit code 13); one that did finish was never
rebooted into, with nothing to say so.
"""

import os
import subprocess
import time

from test_os_upgrade_copy_checks import finish
from test_os_upgrade_steps import between, write

COPIED = "etc/fpp/fppos_copied"


def output_steps():
    """How part2 sets its output up, before it copies anything."""
    return between("\ncd /\n", "\n# Refuse an image built for a different CPU")


def boot_id():
    with open("/proc/sys/kernel/random/boot_id") as f:
        return f.read()


def test_the_copy_goes_on_once_its_output_has_nowhere_to_go(tmp_path):
    """The reader of part2's output goes away after the first line. What part2
    runs next, which writes more than a pipe holds, still ends well."""
    script = (output_steps() + "\necho started\nread -r _\n"
              f"seq 200000; echo $? > {tmp_path}/copy\necho more\necho done > {tmp_path}/end\n")
    p = subprocess.Popen(["bash", "-c", script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.STDOUT)
    try:
        assert p.stdout.readline() == b"started\n"
        p.stdout.close()
        p.stdin.write(b"\n")
        p.stdin.close()
        p.wait(timeout=30)
    finally:
        p.kill()
        p.wait()
    assert (tmp_path / "copy").exists(), "part2 died with its output"
    assert (tmp_path / "copy").read_text() == "0\n", "the command that wrote to the dead output failed"
    assert (tmp_path / "end").exists(), "part2 died with its output"


def test_part2_ends_only_when_its_output_is_out(tmp_path):
    """With a slow reader, part2 ends after the last of its output is read:
    part1 unmounts the image right after it, and what still passes the output
    on runs from there. Not red on the fix's parent, which had nothing in
    between; it is red without finishOutput."""
    p = subprocess.Popen(["bash", "-c", output_steps() + "\nseq 16000\necho the end\n"],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        time.sleep(1.5)
        assert p.poll() is None, "part2 ended with its output still waiting to be read"
        out = p.stdout.read()
        assert p.wait(timeout=15) == 0
    finally:
        p.kill()
        p.wait()
    assert out.endswith(b"16000\nthe end\n"), out[-200:]


def test_a_complete_copy_leaves_the_boot_it_was_made_in(tmp_path):
    """A copy that succeeds writes this boot's id, which the banner compares
    with the running one, and takes the failed copy's marker away."""
    rc, out = finish(tmp_path, "", parent_checks_rc=True)
    assert rc == 0, out
    assert (tmp_path / "mnt" / COPIED).read_text() == boot_id()
    assert not (tmp_path / "mnt/etc/fpp/fppos_copy_failed").exists()


def test_a_failed_copy_takes_an_earlier_complete_ones_marker_away(tmp_path):
    """A second upgrade before the restart, which fails: the player isn't
    asked to restart into it."""
    write(str(tmp_path / "mnt" / COPIED), boot_id())
    rc, out = finish(tmp_path, "root filesystem", parent_checks_rc=True)
    assert rc == 2, out
    assert not (tmp_path / "mnt" / COPIED).exists()


def test_the_web_server_can_still_reach_media_under_fpps_home(tmp_path):
    """The chown of /home/fpp may give it to a uid the running web server
    doesn't have; a home only its owner can enter is opened for passing
    through, no more."""
    home = tmp_path / "mnt/home/fpp"
    home.mkdir(parents=True)
    os.chmod(home, 0o700)
    step = between("\nchown -R fpp:fpp mnt/home/fpp\n", "# create a file in root")
    r = subprocess.run(["bash", "-c", "chown() { :; }\n" + step], cwd=tmp_path, capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert home.stat().st_mode & 0o777 == 0o711
