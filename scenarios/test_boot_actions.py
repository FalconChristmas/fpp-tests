"""The boot action scripts/handle_boot_actions runs after an FPPOS upgrade:
it re-applies the settings that live outside the media directory (the UI
and OS passwords, the screen blanking, the content security policy, the
local MQTT broker), in the fppinit sandbox (fppinit.py).

The script is run as the boot runs it, with BootActions=settings. PHP is
told to accept the "<?" tags config.php uses, as the PHP FPP installs is.
"""

import os
import subprocess
import time

import pytest

from fppinit import fppinit  # noqa: F401 -- the fixture
from test_upgrade_steps import media_settings


def boot_actions(sb, timeout=180, **settings):
    sb.settings(BootActions="settings", **settings)
    r = sb._run(["php", "-d", "short_open_tag=1", "/opt/fpp/scripts/handle_boot_actions"],
                timeout=timeout, media_home=True)
    out = r.stdout + r.stderr
    assert r.returncode == 0 and "Performing boot action: settings" in out, out[-3000:]
    assert "BootActions" not in media_settings(sb), "the action was not consumed"
    return out


def test_an_upgrade_turns_the_ui_password_off_when_the_setting_is_gone(fppinit):
    """After an FPPOS upgrade, a UI password that is no longer enabled in the
    settings is switched off in Apache's config too; with it enabled, the
    config asks for a valid user.

    Regression: 2ece8c9cc. The reflash kept the old Apache config and the
    settings said otherwise, so the UI asked for a password nobody had set."""
    fppinit.write("config/ui-password-config.conf",
                  "<RequireAny>\n  <RequireAll>\n    Require valid-user\n  </RequireAll>\n</RequireAny>\n")
    boot_actions(fppinit)
    conf = fppinit.media_file("config/ui-password-config.conf")
    assert "valid-user" not in conf and "Require all granted" in conf.replace("Allow from All", "Require all granted"), conf

    boot_actions(fppinit, passwordEnable="1", osPasswordEnable="1")
    assert "Require valid-user" in fppinit.media_file("config/ui-password-config.conf")
    assert any(c.startswith("chpasswd") for c in fppinit.calls()), fppinit.calls()


def test_an_upgrade_restores_the_screen_blanking_setting(fppinit):
    """The screensaver setting is put back into the Pi's cmdline.txt after
    an FPPOS upgrade (consoleblank=<minutes>).

    Regression: 994b836ad. The reflash replaced cmdline.txt and the setting
    was never applied again.
    Also 89bbc576c: the minutes come from the screensaverTimeout setting
    (7 here), not a fixed one."""
    fppinit.root_file("/etc/fpp/platform", "Raspberry Pi\n")
    with open(os.path.join(fppinit.boot, "cmdline.txt"), "w") as f:
        f.write("console=tty1 root=/dev/mmcblk0p2 rootwait\n")
    boot_actions(fppinit, screensaver="1", screensaverTimeout="7")
    assert "consoleblank=7" in fppinit.boot_file("cmdline.txt"), fppinit.boot_file("cmdline.txt")


def test_an_upgrade_regenerates_the_content_security_policy(fppinit):
    """The boot action regenerates Apache's content security policy, so what
    plugins added is allowed again.

    Regression: 3e66a0f54. The reflash's policy listed nothing a plugin had
    added, and the plugin's pages stopped loading."""
    out = boot_actions(fppinit)
    assert "CSP header generated" in out, out[-2000:]
    assert fppinit.media_exists("config/csp_allowed_domains.json")


def test_an_upgrade_sets_the_local_mqtt_broker_back_up(fppinit):
    """With the local broker setting on, the boot action writes the broker's
    config again (listener on 1883, a password file); with it off it removes
    the config and stops the service.

    Regression: 34b4bd1f1. The broker settings did not survive a reflash."""
    fppinit.root_file("/usr/bin/mosquitto_passwd", "#!/bin/sh\nexit 0\n")
    fppinit.root_file("/etc/mosquitto/conf.d/.keep", "")
    boot_actions(fppinit, Service_MQTT_localbroker="1")
    conf = fppinit.written("/etc/mosquitto/conf.d/fpp_local_broker.conf") or ""
    assert "listener 1883" in conf and "password_file /etc/mosquitto/passwd" in conf, conf


def test_an_upgrade_starts_the_services_it_enables_right_away(fppinit):
    """The settings restored after an FPPOS upgrade enable rsync with
    --now, so the service is running as well as enabled.

    Regression: 084cecf54. The services were enabled for the next boot
    only, and rsync did not answer until then.

    Also 1d7a4152e (the rsync/smb/vsftp settings applied after an upgrade) and ec1493fc5 (their enable and disable through ApplyServiceSetting).
    """
    import time
    out = boot_actions(fppinit, Service_rsync="1")
    deadline = time.time() + 20
    while time.time() < deadline and not any("--now" in c for c in fppinit.calls()):
        time.sleep(1)
    calls = fppinit.calls()
    assert any("enable" in c and "--now" in c and "rsync" in c for c in calls), calls + [out[-1500:]]


def test_an_upgrade_does_not_wait_for_chrony_it_restarts(fppinit):
    """Restoring the NTP server after an FPPOS upgrade queues chrony's
    restart instead of waiting for it, so the boot action finishes and
    fppinit goes on to set up the network.

    The boot action runs inside `fppinit start`, and chrony is ordered after
    fpp_postnetwork (fpp-defer.conf from FPP_Install.sh), which is ordered
    after fppinit: at that point chrony's restart can't run until fppinit is
    done. Here chrony's start job is held the same way (start_delay).

    Regression: ed2524cd0. A blocking `systemctl restart chrony` held fppinit
    until systemd killed it at its 90 s start timeout, so setupNetwork() never
    ran on the first boot after an upgrade: a WiFi-only player stayed off the
    network until it was power-cycled."""
    fppinit.root_file("/etc/chrony/chrony.conf",
                      "pool 2.debian.pool.ntp.org iburst\n"
                      "driftfile /var/lib/chrony/chrony.drift\n"
                      "makestep 1 3\n")
    fppinit.start_delay("chrony", 300)
    t0 = time.time()
    try:
        boot_actions(fppinit, timeout=60, ntpServer="10.0.0.1")
    except subprocess.TimeoutExpired:
        pytest.fail("the boot action was still waiting for chrony's restart after 60 s: "
                    + "; ".join(c for c in fppinit.calls() if "chrony" in c))
    took = time.time() - t0
    assert took < 30, f"the boot action took {took:.0f} s"
    assert any("restart" in c and "chrony" in c for c in fppinit.calls()), fppinit.calls()
    conf = fppinit.written("/etc/chrony/chrony.conf") or ""
    assert "server 10.0.0.1 iburst" in conf, conf


def test_a_restore_that_hangs_is_cut_short_and_tried_once_more_next_boot(fppinit):
    """A settings restore with a step that never returns (here the time
    zone's) gives up within its time limit, so fppinit can go on to set up
    the network; it stays queued as settings-retry for the next boot, and a
    retry that hangs as well is not queued again.

    Regression: d0d1713ef. The restore ran with no limit inside `fppinit
    start`, so a blocking step held fppinit until systemd killed it at its
    90 s start timeout, before setupNetwork(); and the action came off
    BootActions before it ran, so the settings after the step that hung
    were never applied."""
    hang = "#!/bin/sh\nexec sleep 300\n"
    for path in ("/usr/bin/timedatectl", "/usr/sbin/dpkg-reconfigure", "/usr/bin/dpkg-reconfigure"):
        fppinit.root_file(path, hang)
    fppinit.settings(BootActions="settings", TimeZone="America/New_York")

    def run():
        t0 = time.time()
        try:
            r = fppinit._run(["php", "-d", "short_open_tag=1", "/opt/fpp/scripts/handle_boot_actions"],
                             timeout=100, media_home=True)
        except subprocess.TimeoutExpired:
            pytest.fail("the restore was still waiting on the step that hangs after 100 s")
        return time.time() - t0, r.stdout + r.stderr

    took, out = run()
    assert took < 80, f"the restore took {took:.0f} s"
    assert "timed out" in out, out[-3000:]
    assert media_settings(fppinit).get("BootActions") == "settings-retry", media_settings(fppinit)

    took, out = run()
    assert "Performing boot action: settings-retry" in out, out[-3000:]
    assert "BootActions" not in media_settings(fppinit), media_settings(fppinit)


# chpasswd's own stub notes only that it was called, not for which password.
CHPASSWD = "#!/bin/sh\ncat >> /var/tmp/fpp-tests-chpasswd\n"


def run_actions(sb, actions, **settings):
    """The boot with `actions` queued. Returns the passwords it set."""
    sb.settings(BootActions=actions, **settings)
    sb.root_file("/usr/sbin/chpasswd", CHPASSWD)
    r = sb._run(["php", "-d", "short_open_tag=1", "/opt/fpp/scripts/handle_boot_actions"], timeout=180, media_home=True)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "BootActions" not in media_settings(sb), "the action was not consumed"
    return (sb.written("/var/tmp/fpp-tests-chpasswd") or "").splitlines()


def test_an_upgrade_sets_the_os_password_the_user_chose(fppinit):
    """After an FPPOS upgrade the fpp user's password is the one in the
    settings, shell characters and all. With none chosen, or the password
    turned off, it is the default one.

    Coverage, not a red check: no fix is behind it."""
    password = "it's $HOME & \\more"
    assert run_actions(fppinit, "settings", osPasswordEnable="1", osPassword=password) == [f"fpp:{password}"]
    assert run_actions(fppinit, "settings", osPasswordEnable="0", osPassword=password) == ["fpp:falcon"]
    assert run_actions(fppinit, "settings") == ["fpp:falcon"]


def test_a_repaired_restore_leaves_the_passwords_nobody_set_alone(fppinit):
    """The restore upgrade 165 queues on a player that has run for a while
    applies the settings the user saved, and doesn't reset an OS or UI
    password that isn't in them: it may have been changed by hand. A password
    that is in them is set.

    Coverage, not a red check: no fix is behind it."""
    conf = "<RequireAny>\n  <RequireAll>\n    Require valid-user\n  </RequireAll>\n</RequireAny>\n"
    fppinit.write("config/ui-password-config.conf", conf)
    fppinit.root_file("/etc/fpp/platform", "Raspberry Pi\n")
    with open(os.path.join(fppinit.boot, "cmdline.txt"), "w") as f:
        f.write("console=tty1 root=/dev/mmcblk0p2 rootwait\n")
    assert run_actions(fppinit, "settings-repair", screensaver="1", screensaverTimeout="7") == []
    assert fppinit.media_file("config/ui-password-config.conf") == conf
    assert "consoleblank=7" in fppinit.boot_file("cmdline.txt"), "the saved settings were not applied"
    assert run_actions(fppinit, "settings-repair", osPasswordEnable="1", osPassword="mine") == ["fpp:mine"]


def test_an_upgrade_restores_the_forced_hdmi_output(fppinit):
    """Force HDMI and its two resolutions are back in the Pi's cmdline.txt
    after an FPPOS upgrade, once each however often the restore runs, and
    the options the kernel needs to boot are still there.

    Coverage, not a red check: no fix is behind it."""
    fppinit.root_file("/etc/fpp/platform", "Raspberry Pi\n")
    boot = "console=tty1 root=/dev/mmcblk0p2 rootwait"
    with open(os.path.join(fppinit.boot, "cmdline.txt"), "w") as f:
        f.write(boot + "\n")
    for _ in range(2):
        run_actions(fppinit, "settings", ForceHDMI="1", ForceHDMIResolution="1920x1080@60",
                    ForceHDMIResolutionPort2="1280x720@60")
        text = fppinit.boot_file("cmdline.txt")
        words = text.split()
        assert len(text.splitlines()) == 1 and set(boot.split()) <= set(words), text
        assert [w for w in words if w.startswith("vc4.force_hotplug=")] == ["vc4.force_hotplug=0x03"], text
        assert sorted(w for w in words if w.startswith("video=")) == \
            ["video=HDMI-A-1:1920x1080@60", "video=HDMI-A-2:1280x720@60"], text
