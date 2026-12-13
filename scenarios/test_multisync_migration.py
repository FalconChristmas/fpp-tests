"""How an existing MultiSync master keeps the send method it had when FPP 10
changed the default to unicast-to-all-known-remotes: config upgrades 122 and
132 for an in-place upgrade, and fppinit's own migration on the first boot
after an FPPOS reflash (which runs no upgrade scripts), in the fppinit
sandbox (fppinit.py).
"""

from fppinit import MEDIA, fppinit  # noqa: F401 -- the fixture
from test_fppinit_migrations import assert_clean, media_settings

METHODS = ("MultiSyncMulticast", "MultiSyncBroadcast", "MultiSyncUnicast")


def methods(sb):
    s = media_settings(sb)
    return {k: s[k] for k in METHODS if k in s}


def first_boot(sb, reflash=None, restored=False):
    """postNetwork with /fppos_upgraded holding `reflash` (None: no reflash)
    and /fpp_restored there or not."""
    sb.root_file("/fppos_upgraded", reflash)
    sb.root_file("/fpp_restored", "" if restored else None)
    r = sb._run(["/opt/fpp/src/fppinit", "postNetwork"], timeout=300, media_home=True)
    assert_clean(r)


def after_reflash(sb, prev="102"):
    """The first postNetwork after an FPPOS reflash from a system at config
    version `prev` (102: FPP 9.5), which upgradeOS-part2.sh writes into the
    marker; "" for the blank marker of a part2 before 5b3b9ff5f."""
    first_boot(sb, reflash=prev + "\n" if prev else "")


def after_restore(sb):
    """The first postNetwork after a backup restore."""
    first_boot(sb, restored=True)


def upgrade(sb, n):
    """Config upgrade n, on the sandbox's settings file (scripts/common
    otherwise finds the media directory from the tree's media_root.txt)."""
    r = sb._run(["env", f"CFGFILE={MEDIA}/settings", f"/opt/fpp/upgrade/{n}/upgrade.sh"])
    assert r.returncode == 0, f"{n} exited {r.returncode}:\n{(r.stdout + r.stderr)[-3000:]}"


def test_a_reflash_keeps_a_master_with_no_send_method_on_multicast(fppinit):
    """A MultiSync master that never recorded a send method (multicast was
    the implicit default) is pinned to multicast on the first boot after an
    FPPOS reflash, unicast off; a method the user chose is left alone.

    Regression: 8f4ab3338. Before it only upgradeOS-part1.sh did this, from
    the old image's copy, and fppinit nothing: the reflashed box read the
    new default and switched to unicast.
    """
    fppinit.settings(MultiSyncEnabled="1")
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncUnicast = "1"\n')
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncUnicast": "1"}, fppinit.media_file("settings")


def test_a_reflash_pins_an_unrecorded_unicast_setting_off(fppinit):
    """A master that chose multicast but has no MultiSyncUnicast key gets
    one, 0, on the first boot after a reflash: absent, the UI and fppd read
    the new default (1) and unicast every sync packet to every known remote
    on top of the multicast. An explicit 1 is the user's and stays.

    Regression: 90e09a36f. The migration wrote MultiSyncUnicast only when no
    method at all was set, so a master that had picked multicast kept the
    key absent.
    """
    fppinit.settings(MultiSyncEnabled="1", MultiSyncMulticast="1")
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncBroadcast = "1"\nMultiSyncUnicast = "1"\n')
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncBroadcast": "1", "MultiSyncUnicast": "1"}, \
        fppinit.media_file("settings")


def test_upgrade_132_pins_an_unrecorded_unicast_setting_off(fppinit):
    """Upgrade 132 does the same for an in-place upgrade: a master on
    multicast with no MultiSyncUnicast key gets 0; an explicit 1 stays, and
    a box with MultiSync off is not touched.

    Regression: 90e09a36f, which added it (weak: red on the parent because
    the script isn't there; it guards what it writes).
    """
    fppinit.settings(MultiSyncEnabled="1", MultiSyncMulticast="1")
    upgrade(fppinit, 132)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncMulticast = "1"\nMultiSyncUnicast = "1"\n')
    upgrade(fppinit, 132)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "1"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncMulticast = "1"\n')
    upgrade(fppinit, 132)
    assert methods(fppinit) == {"MultiSyncMulticast": "1"}, fppinit.media_file("settings")


def test_upgrade_122_keeps_a_master_with_no_send_method_on_multicast(fppinit):
    """Upgrade 122: a MultiSync master with no send method recorded is
    pinned to multicast, unicast off, when it upgrades to FPP 10; one that
    chose broadcast, or has MultiSync off, is left as it is.

    Regression: e177436bc, which changed the default for new users to
    unicast and added this so existing ones keep multicast (weak: red on the
    parent because the script isn't there).
    """
    fppinit.settings(MultiSyncEnabled="1")
    upgrade(fppinit, 122)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncBroadcast = "1"\n')
    upgrade(fppinit, 122)
    assert methods(fppinit) == {"MultiSyncBroadcast": "1"}, fppinit.media_file("settings")

    fppinit.write("settings", 'fppMode = "player"\n')
    upgrade(fppinit, 122)
    assert methods(fppinit) == {}, fppinit.media_file("settings")


def test_a_reflash_from_fpp_10_leaves_the_send_method_alone(fppinit):
    """A reflash from an FPP 10 system (config version 165, 10.5) changes no
    send method: multicast unticked to sync only to selected unicast remotes
    stays unticked, and a box on the defaults (no method recorded,
    unicast-to-all) stays on them.

    Regression: 5b3b9ff5f (#3242). The FPP 9 migration ran on every reflash
    and set multicast on whenever no method was 1, so every 10.x -> 10.x OS
    update re-ticked it, and moved the default boxes to multicast.
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncMulticast = "0"\n'
                  'MultiSyncRemotes = "192.168.1.50,192.168.1.51"\n')
    after_reflash(fppinit, prev="165")
    assert methods(fppinit) == {"MultiSyncMulticast": "0"}, fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\n')
    after_reflash(fppinit, prev="165")
    assert methods(fppinit) == {}, fppinit.media_file("settings")


def test_a_reflash_from_fpp_9_keeps_an_unticked_multicast_off(fppinit):
    """From FPP 9 (102), only a MISSING multicast key means it was on (FPP 9
    defaulted it to 1); one the user set to 0 stays 0, and the unrecorded
    unicast is still pinned off.

    Regression: 5b3b9ff5f (#3242). The migration tested "!= 1" and turned
    an explicit 0 into 1.
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncMulticast = "0"\n')
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "0", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")


def test_a_reflash_counts_a_legacy_master_as_multisync_on(fppinit):
    """An FPP 9 box still in the legacy fppMode "master" (fppd converts it
    to MultiSyncEnabled only after these migrations run) is migrated like
    any MultiSync master.

    Regression: 5b3b9ff5f. Such boxes were skipped and lost multicast.
    """
    fppinit.write("settings", 'fppMode = "master"\n')
    after_reflash(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")


def test_a_reflash_from_a_10_0_beta_only_pins_unicast(fppinit):
    """From a 10.0 beta (config 122-131), which already had unicast but not
    upgrade 132, only the unicast pin runs: multicast is not added.

    Regression: 5b3b9ff5f (weak: with broadcast chosen the parent gives the
    same result; this guards the < 132 gate).
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncBroadcast = "1"\n')
    after_reflash(fppinit, prev="128")
    assert methods(fppinit) == {"MultiSyncBroadcast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")


def test_a_blank_reflash_marker_runs_no_version_gated_migration(fppinit):
    """A blank marker comes from an image older than 5b3b9ff5f, whose own
    fppinit already ran its migrations: nothing is changed.

    Regression: 5b3b9ff5f (#3242).
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\n')
    after_reflash(fppinit, prev="")
    assert methods(fppinit) == {}, fppinit.media_file("settings")


def test_a_restore_still_migrates_but_keeps_an_unticked_multicast(fppinit):
    """A restore carries no config version, so it runs the migrations as it
    always has: settings with no method recorded (an FPP 9 backup) get
    multicast, unicast off; an explicit 0 stays 0.

    Regression: 5b3b9ff5f (#3242). The restore turned the explicit 0 into 1.
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\n')
    after_restore(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")

    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncMulticast = "0"\n')
    after_restore(fppinit)
    assert methods(fppinit) == {"MultiSyncMulticast": "0", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")


def test_upgrade_122_keeps_an_unticked_multicast_off_and_counts_a_legacy_master(fppinit):
    """Upgrade 122 follows the same rules in place: an explicit multicast 0
    stays, and fppMode "master" counts as MultiSync on.

    Regression: 5b3b9ff5f (#3242).
    """
    fppinit.write("settings", 'MultiSyncEnabled = "1"\nMultiSyncMulticast = "0"\n')
    upgrade(fppinit, 122)
    assert methods(fppinit) == {"MultiSyncMulticast": "0"}, fppinit.media_file("settings")

    fppinit.write("settings", 'fppMode = "master"\n')
    upgrade(fppinit, 122)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")


def test_upgrade_132_counts_a_legacy_master(fppinit):
    """Upgrade 132 pins an unrecorded unicast off on an fppMode "master" box
    too.

    Regression: 5b3b9ff5f.
    """
    fppinit.write("settings", 'fppMode = "master"\nMultiSyncMulticast = "1"\n')
    upgrade(fppinit, 132)
    assert methods(fppinit) == {"MultiSyncMulticast": "1", "MultiSyncUnicast": "0"}, \
        fppinit.media_file("settings")
