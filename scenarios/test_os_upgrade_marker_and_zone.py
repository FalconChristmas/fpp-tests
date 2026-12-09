"""What a failed or interrupted FPPOS copy leaves behind, and the time zone the
running system keeps while the image is copied over it: steps of
SD/upgradeOS-part2.sh run on their own against scratch trees, as
test_os_upgrade_steps.py runs the others.

part2 runs chrooted in the new image with the running system at /mnt, and
the running fppd keeps scheduling from /mnt/etc/localtime throughout. A copy
that fails is not rebooted, so whatever zone the copy left in place is the
zone the show runs on.

Regression: 2a3572aa8 and dba012480. On a player upgraded to an image whose
copy failed partway, the root rsync replaced /etc/localtime with the image's
Europe/London, the scheduler ran 6 hours off for 32 hours, and nothing in
the UI said the OS was half copied.
"""

import os
import subprocess

import pytest

from test_os_upgrade_copy_checks import finish
from test_os_upgrade_steps import between, part2, root_rsync, write

MARKER = "etc/fpp/fppos_copy_failed"


def run(script, cwd):
    r = subprocess.run(["bash", "-c", script], cwd=cwd, capture_output=True, text=True, timeout=60)
    return r.returncode, r.stdout + r.stderr


def rsync_into(tmp_path, image, root):
    line = root_rsync()
    assert line, "no root rsync in upgradeOS-part2.sh"
    cmd = line.replace(" /mnt ", f" {root} ").replace("${SKIPFPP}", "").replace("-aAXxv", "-av") \
        .replace("/tmp/rsync-", f"{tmp_path}/rsync-")
    rc, out = run(f"cd {image} && {cmd}", image)
    assert rc == 0, out
    return out


def image_and_root(tmp_path):
    image, root = tmp_path / "image", tmp_path / "root"
    for d in ("bin", "lib", "opt", "root", "sbin", "usr", "var"):
        (image / d).mkdir(parents=True)
    write(str(image / "etc" / "new"), "image\n")
    write(str(root / "etc" / "stale"), "gone\n")
    return image, root


def test_the_root_rsync_keeps_the_running_systems_time_zone(tmp_path):
    """The root rsync leaves the running system's /etc/localtime and
    /etc/timezone alone: the image's Europe/London (what Pi OS images ship)
    never reaches a box whose show runs in Chicago. An /etc/timezone deeper
    in the tree is still copied: the excludes are anchored at the root.

    Regression: 2a3572aa8. The rsync copied both, and the running fppd's
    scheduler followed /etc/localtime live, 6 hours off."""
    image, root = image_and_root(tmp_path)
    os.symlink("/usr/share/zoneinfo/Europe/London", image / "etc" / "localtime")
    write(str(image / "etc" / "timezone"), "Europe/London\n")
    write(str(image / "var" / "x" / "etc" / "timezone"), "image\n")
    os.symlink("/usr/share/zoneinfo/America/Chicago", root / "etc" / "localtime")
    write(str(root / "etc" / "timezone"), "America/Chicago\n")
    write(str(root / "var" / "x" / "etc" / "timezone"), "running\n")
    rsync_into(tmp_path, image, root)
    assert (root / "etc" / "new").exists(), "the rsync copied nothing"
    assert not (root / "etc" / "stale").exists(), "the rsync deleted nothing (the control)"
    assert os.readlink(root / "etc" / "localtime") == "/usr/share/zoneinfo/America/Chicago"
    assert (root / "etc" / "timezone").read_text() == "America/Chicago\n"
    assert (root / "var" / "x" / "etc" / "timezone").read_text() == "image\n", \
        "an etc/timezone below the root was kept: the exclude is not anchored"


def test_the_root_rsync_keeps_the_failed_copy_marker(tmp_path):
    """The marker part2 writes before it copies survives the copy of etc,
    whose --delete-during would otherwise remove it as a file the image lacks.

    Feature: dba012480."""
    image, root = image_and_root(tmp_path)
    write(str(root / MARKER), "v\tinterrupted\tboot\t1\n")
    rsync_into(tmp_path, image, root)
    assert not (root / "etc" / "stale").exists(), "the rsync deleted nothing (the control)"
    assert (root / MARKER).read_text() == "v\tinterrupted\tboot\t1\n"


def marker_step(tmp_path, before=None):
    """part2's marker set-up, with /mnt under tmp_path and an earlier run's
    marker if given; returns (script, marker path)."""
    marker = tmp_path / "mnt" / MARKER
    if before is not None:
        write(str(marker), before)
    step = between("COPY_FAILED_MARKER=", "\n# What rsync prints").replace("/mnt/", f"{tmp_path}/mnt/")
    return step, marker


def test_the_marker_says_interrupted_until_the_copy_ends(tmp_path):
    """Before copying anything part2 writes "<image version>\\t
    interrupted\\t<boot_id>\\t<its pid>", so a copy cut short by a power cut
    or a kill still leaves the banner, and the UI can tell a part2 that is
    still running from one that is not, and this boot from a later one.

    Feature: dba012480."""
    step, marker = marker_step(tmp_path)
    rc, out = run(step + '\necho "PID=$$"\n', tmp_path)
    assert rc == 0, out
    fields = marker.read_text().rstrip("\n").split("\t")
    assert len(fields) == 4, fields
    assert fields[1] == "interrupted", fields
    with open("/proc/sys/kernel/random/boot_id") as f:
        assert fields[2] == f.read().strip(), fields
    assert f"PID={fields[3]}" in out, (fields, out)


@pytest.mark.parametrize("before", [None, "v2026-12\troot filesystem\told-boot\t123\n"])
def test_an_upgrade_that_stops_before_copying_puts_back_what_it_found(tmp_path, before):
    """part2's one exit before it copies anything (no old boot partition
    found) leaves the marker as an earlier run left it: an earlier failed
    copy is still reported, and a box that had none gets none.

    Feature: dba012480."""
    step, marker = marker_step(tmp_path, before)
    restore = between("# nothing was copied", "exit 1").replace("/mnt/", f"{tmp_path}/mnt/")
    rc, out = run(step + "\n" + restore + "\nexit 1\n", tmp_path)
    assert rc == 1, out
    if before is None:
        assert not marker.exists(), "left an \"interrupted\" marker though nothing was copied"
    else:
        assert marker.read_text() == before, "an earlier failed copy's marker was lost"


def test_a_failed_copy_leaves_what_failed_in_the_marker(tmp_path):
    """A failed copy rewrites the marker with what failed, for the banner.

    Feature: dba012480."""
    rc, out = finish(tmp_path, "boot partition, root filesystem", parent_checks_rc=True)
    assert rc == 2, out
    fields = (tmp_path / "mnt" / MARKER).read_text().rstrip("\n").split("\t")
    assert fields[1] == "boot partition, root filesystem", fields


def test_a_good_copy_removes_the_marker(tmp_path):
    """Only a copy that succeeds takes the banner down.

    Feature: dba012480."""
    write(str(tmp_path / "mnt" / MARKER), "v2026-06\troot filesystem\told-boot\t1\n")
    rc, out = finish(tmp_path, "", parent_checks_rc=True)
    assert rc == 0, out
    assert not (tmp_path / "mnt" / MARKER).exists(), "a good copy left the failed-copy banner up"
