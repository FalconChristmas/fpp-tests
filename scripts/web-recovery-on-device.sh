#!/bin/sh
# Run the recovery tests (web/tests/recovery-without-fppd.spec.ts) against a
# real FPP device instead of a second player in Docker: its own Apache, PHP,
# systemd and hardware, which is where a time limit that holds in Docker can
# still be too short (a single-core BeagleBone).
#
#   scripts/web-recovery-on-device.sh SSH-TARGET [playwright args...]
#   scripts/web-recovery-on-device.sh root@fppbbb -g wedged
#
# The tests stop, freeze and crash the device's fppd, so use a player kept for
# testing: they refuse one that is not idle. What they change is put back
# afterwards (web/tests/recovery-target.ts): the settings file, the overlay
# models, the backups, crash reports, files and plugins they made, and fppd is
# started again. No crash report of theirs is sent: ShareCrashData is 0 while
# they run.
#
# Needs ssh to SSH-TARGET as root with a key, the device's setup wizard
# finished, and its /opt/fpp at the commit to test (www changes need no build).
# The browser runs here and opens the device's pages over HTTP. Results go to
# artifacts/web-device-<host>/.
set -e
if [ $# -lt 1 ]; then
    echo "usage: $0 SSH-TARGET [playwright args...]" >&2
    exit 2
fi
target=$1
shift
host=${target#*@}
cd "$(dirname "$0")/../web"
[ -d node_modules ] || npm ci
export FPP_TESTS_DEVICE="$target"
export PLAYWRIGHT_BASE_URL="http://$host"
export FPP_TESTS_WEB_ARTIFACTS="$(cd .. && pwd)/artifacts/web-device-$host"
# Each test puts back what it changed, but the suite's page fixture writes a
# setting before a test starts (themeOverride), which makes FPP take a
# settings backup, and a backup can prune an old one past FPP's limit. So the
# settings file and the whole backups folder are kept for the run as well, and
# put back when it ends, however it ends.
keep=/tmp/fpp-tests-recovery-run
media=/home/fpp/media
ssh -o BatchMode=yes "$target" "rm -rf $keep && mkdir -p $keep && cp -p $media/settings $keep/ && \
    cp -a $media/config/backups $keep/backups 2>/dev/null; true"
restore() {
    ssh -o BatchMode=yes "$target" "cp -p $keep/settings $media/settings && \
        if [ -d $keep/backups ]; then \
            for f in $media/config/backups/*; do [ -e \"$keep/backups/\${f##*/}\" ] || rm -f \"\$f\"; done; \
            cp -an $keep/backups/. $media/config/backups/; \
        fi; rm -rf $keep" || echo "could not put $target's settings and backups back: see $keep there" >&2
}
trap restore EXIT
trap 'exit 130' INT TERM
# The device is on a real network, show controllers possibly included, and
# nothing guards it as run-web.sh's container is (scripts/net_guard.py): for
# the run it sends MultiSync nowhere (put back with the settings file above),
# and the suite is told it is on a real network (web/tests/real-network.ts).
for k in MultiSyncEnabled MultiSyncUnicast MultiSyncMulticast MultiSyncBroadcast; do
    curl -sf -X PUT --data-binary 0 "http://$host/api/settings/$k" > /dev/null
done
for k in MultiSyncRemotes MultiSyncExtraRemotes; do
    curl -sf -X PUT --data-binary '' "http://$host/api/settings/$k" > /dev/null
done
export FPP_TESTS_REAL_NETWORK=1
# --no-deps: the setup project would walk the device's setup wizard again.
npx playwright test tests/recovery-without-fppd.spec.ts --project chromium-light --no-deps "$@"
