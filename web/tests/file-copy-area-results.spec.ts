import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { MEDIA, exists, putFile, readFile, snapshotSettings } from './settings-file';

// What copystorage.php says of a File Copy restore of one settings area, when
// it did not simply work: an area that could not be written, one the backup
// does not hold, and a copy it refuses.  (file-copy-config-area.spec.ts: the
// restores that work.)  rsync is a stand-in that fills the stage only.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const MARK = 'fpp-tests-rsync-results-stub';
const RSYNC = '/usr/local/bin/rsync';
const FOLDER = 'fpp-tests-filecopy-results';
const SOURCE = `${MEDIA}/backups/${FOLDER}`;
const SCHEDULE = `${MEDIA}/config/schedule.json`;
const RAN = '/tmp/fpp-tests-rsync-results-ran';

test.beforeEach(() => {
  const real = inPlayer('sh', '-c', `test -e ${RSYNC} && ! grep -q ${MARK} ${RSYNC} && echo real || true`).trim();
  if (real === 'real') throw new Error(`${RSYNC} is a real program in the player; not replacing it`);
  putFile(RSYNC, `#!/bin/sh
# ${MARK}
touch ${RAN}
src=; dst=
for a in "$@"; do src=$dst; dst=$a; done
case "$dst" in
  */tmp/filecopy-stage*/) for f in settings config; do [ -e "$src$f" ] && cp -a "$src$f" "$dst"; done ;;
esac
exit 0
`);
  inPlayer('sh', '-c', `chmod 755 ${RSYNC}; rm -rf ${RAN} ${SOURCE}; mkdir -p ${SOURCE}/config; echo 'HostName = "fpp-tests"' > ${SOURCE}/settings`);
});

test.afterEach(() => {
  inPlayer('sh', '-c', `grep -q ${MARK} ${RSYNC} 2>/dev/null && rm -f ${RSYNC}; rm -rf ${RAN} ${SOURCE} ${MEDIA}/tmp/filecopy-stage* ` +
    `${MEDIA}/logs/fpp_backup_filecopy_fpptests* /fpp_restored; true`);
});

const copy = async (request: APIRequestContext, area: string, direction = 'FROMLOCAL', keep = 'yes') =>
  (await request.get(`/copystorage.php?wrapped=1&keepNetwork=${keep}&direction=${direction}&path=${FOLDER}&flags=Configuration` +
    `&configArea=${encodeURIComponent(area)}&storageLocation=none&remoteStorage=none&delete=no&compress=no`, { timeout: 120_000 })).text();

test('a settings area whose file cannot be written is FAILED, and so is the copy', async ({ request }) => {
  // A schedule taken for restored is a show that doesn't start.
  putFile(`${SOURCE}/config/schedule.json`, '[]');
  const before = exists(SCHEDULE) ? readFile(SCHEDULE) : null;
  const restoreSettings = snapshotSettings();
  try {
    inPlayer('sh', '-c', `rm -f ${SCHEDULE} && mkdir ${SCHEDULE}`);
    const out = await copy(request, 'show_setup/schedule');
    expect(out).toContain('show_setup/schedule: FAILED');
    expect(out).toContain('BACKUP FAILED');
    expect(out).not.toContain('BACKUP COMPLETE');
  } finally {
    inPlayer('rm', '-rf', SCHEDULE);
    if (before !== null) putFile(SCHEDULE, before);
    restoreSettings();
  }
});

test('a settings area the backup does not hold restores nothing, and says why', async ({ request }) => {
  const before = exists(SCHEDULE) ? readFile(SCHEDULE) : null;
  const out = await copy(request, 'show_setup/schedule');
  expect(out).toContain('Nothing restored: the backup has nothing for that area');
  expect(out).not.toContain(': restored');
  expect(exists(SCHEDULE) ? readFile(SCHEDULE) : null).toBe(before);
});

test("the network area takes the backup's own extra interfaces, and leaves this player's others alone", async ({ request }) => {
  const at = (dir: string, n: number) => `${dir}/config/interface.fpptest${n}`;
  const restoreSettings = snapshotSettings();
  putFile(at(SOURCE, 5), 'INTERFACE=fpptest5\nPROTO=dhcp\n');
  putFile(at(MEDIA, 6), 'INTERFACE=fpptest6\nPROTO=dhcp\n');
  putFile(`${SOURCE}/config/interface.wlan0`, 'INTERFACE=wlan0\nPROTO=dhcp\nSSID="fpp-tests-net"\n');
  const wlan0 = `${MEDIA}/config/interface.wlan0`;
  const before = exists(wlan0) ? readFile(wlan0) : null;
  try {
    const out = await copy(request, 'network', 'FROMLOCAL', 'no');
    expect(out).toContain('network/interface.fpptest5: restored');
    expect(out).toContain('BACKUP COMPLETE');
    expect(out).not.toContain('fpptest6');
    // Once: wlan0 is the area's WiFi network, not an extra interface too.
    expect(out).toContain('network/wifi_network: restored');
    expect(out).not.toContain('network/interface.wlan0');
    expect(readFile(at(MEDIA, 5))).toContain('INTERFACE=fpptest5');
    expect(readFile(at(MEDIA, 6))).toBe('INTERFACE=fpptest6\nPROTO=dhcp\n');
  } finally {
    inPlayer('rm', '-f', at(MEDIA, 5), at(MEDIA, 6), wlan0);
    if (before !== null) putFile(wlan0, before);
    restoreSettings();
  }
});

test("the other config files of a backup are restored without its plugins' settings", async ({ request }) => {
  const own = (n: string) => `${MEDIA}/config/${n}`;
  const restoreSettings = snapshotSettings();
  putFile(`${SOURCE}/config/fpp-tests-other.json`, '{"fpp-tests":1}');
  putFile(`${SOURCE}/config/plugin.fpp-tests-elsewhere.json`, '{"fpp-tests":2}');
  try {
    expect(await copy(request, 'misc_configs/configs')).toContain('misc_configs/configs: restored');
    expect(JSON.parse(readFile(own('fpp-tests-other.json')))).toEqual({ 'fpp-tests': 1 });
    expect(exists(own('plugin.fpp-tests-elsewhere.json'))).toBe(false);
  } finally {
    inPlayer('rm', '-f', own('fpp-tests-other.json'), own('plugin.fpp-tests-elsewhere.json'));
    restoreSettings();
  }
});

test("another player's plugin privacy answers are not restored, and this is no failure", async ({ request }) => {
  const own = `${MEDIA}/config/pluginPrivacyAccepted.json`;
  const before = exists(own) ? readFile(own) : null;
  const restoreSettings = snapshotSettings();
  putFile(`${SOURCE}/config/pluginPrivacyAccepted.json`, JSON.stringify({ uuid: 'M1-0123456789abcdef', plugins: { 'fpp-tests': { date: '2026-01-01' } } }));
  putFile(`${SOURCE}/settings`, `HostName = "fpp-tests"\nprivacyConsent = ${JSON.stringify({ uuid: 'M1-0123456789abcdef', settings: {} })}\n`);
  try {
    const out = await copy(request, 'settings/pluginPrivacyAccepted');
    expect(out).toContain("settings/pluginPrivacyAccepted: not restored (another player's; this player's own kept)");
    expect(out).toContain('BACKUP COMPLETE');
    expect(exists(own) ? readFile(own) : null).toBe(before);
  } finally {
    restoreSettings();
  }
});

test('a copy in no direction there is, is refused before anything is copied', async ({ request }) => {
  for (const direction of ['', 'TOLOCAL;reboot', 'fromlocal']) {
    const out = await copy(request, 'everything', encodeURIComponent(direction));
    expect(out, `"${direction}"`).toBe('Invalid direction\n');
  }
  expect(exists(RAN), 'the copy script ran').toBe(false);
});

test('progress feeds of copies killed days ago are removed, and those of today kept', async ({ request }) => {
  const feed = (n: string) => `${MEDIA}/logs/fpp_backup_filecopy_fpptests${n}.log`;
  inPlayer('sh', '-c', `echo old > ${feed('old')}; touch -d '2 days ago' ${feed('old')}; echo live > ${feed('live')}`);
  putFile(`${SOURCE}/config/schedule.json`, '[]');
  await copy(request, 'show_setup/schedule');
  expect(exists(feed('old'))).toBe(false);
  expect(exists(feed('live')), 'a feed that may be a running copy\'s').toBe(true);
});
