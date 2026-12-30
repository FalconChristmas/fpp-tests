import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { restoreOnPage } from './backup-page';
import { BACKUPS, MEDIA, deviceUUID, exists, putFile, readFile, snapshotSettings } from './settings-file';

// A settings restore that cannot write some of its files (here a directory is
// in the way; on a player it is a full or read-only card).  The rest is
// restored, and the page and the API name each area that was not: a restore
// taken for whole is a show with its old outputs or schedule.

test.skip(!container, 'seeds and checks files inside the run-web.sh container');

const CONFIG = `${MEDIA}/config`;
// Area, its file, the file's content as backed up, and as the page names it.
const AREAS = [
  { key: 'outputProcessors', file: `${CONFIG}/outputprocessors.json`, label: 'OutputProcessors',
    text: '{"outputProcessors":[{"type":"Brightness","active":1,"description":"fpp-tests","start":1,"count":3,"brightness":50,"gamma":1}]}' },
  { key: 'channelmemorymaps', file: `${MEDIA}/channelmemorymaps`, label: 'Channelmemorymaps', text: 'fpp-tests,1,3,horizontal,TL,1,1' },
  { key: 'model-overlays', file: `${CONFIG}/model-overlays.json`, label: 'Model-overlays',
    text: '{"models":[{"Name":"fpp-tests-restored","Type":"Channel","StartChannel":1,"ChannelCount":3,"ChannelCountPerNode":3,"Orientation":"horizontal","StartCorner":"TL","StringCount":1,"StrandsPerString":1}]}' },
  { key: 'virtualdisplaymap', file: `${CONFIG}/virtualdisplaymap`, label: 'Virtualdisplaymap', text: '# fpp-tests\n10,10,0' },
  { key: 'gpio-input', file: `${CONFIG}/gpio.json`, label: 'Gpio-input', text: '[{"pin":"P9-12","enabled":false,"desc":"fpp-tests"}]' },
  { key: 'show_setup', file: `${CONFIG}/schedule.json`, label: 'Schedule',
    text: '[{"enabled":0,"day":7,"playlist":"fpp-tests","startTime":"19:00:00","endTime":"20:00:00","repeat":0,"startDate":"2026-01-01","endDate":"2026-01-02","stopType":0}]' },
];
const same = (file: string, a: string, b: string) => (file.endsWith('.json')
  ? expect(JSON.parse(a)).toEqual(JSON.parse(b)) : expect(a.trim()).toBe(b.trim()));

// Runs fn with a file of the player's kept, and put back after.
async function keeping(files: string[], fn: () => Promise<void>) {
  const before = files.map((f) => (exists(f) ? readFile(f) : null));
  const restoreSettings = snapshotSettings();
  try {
    await fn();
  } finally {
    files.forEach((f, i) => {
      inPlayer('rm', '-rf', f);
      if (before[i] !== null) {
        putFile(f, before[i]!);
        inPlayer('chown', '--reference', `${MEDIA}/settings`, f);
      }
    });
    restoreSettings();
    inPlayer('rm', '-f', '/fpp_restored');
  }
}
const block = (file: string) => inPlayer('sh', '-c', `rm -rf '${file}' && mkdir '${file}'`);

// A backup of everything in AREAS, as the player itself makes it.
async function backup(request: APIRequestContext): Promise<string> {
  for (const a of AREAS) putFile(a.file, a.text);
  const dl = await request.post('/backup.php', { form: { btnDownloadConfig: '1', backuparea: 'all' } });
  const all = await dl.json();
  const kept: Record<string, unknown> = { fpp_backup_version: all.fpp_backup_version };
  for (const a of AREAS) kept[a.key] = a.key === 'show_setup' ? { schedule: all.show_setup.schedule } : all[a.key];
  return JSON.stringify(kept);
}

for (const [name, blocked] of [['the first half', AREAS.slice(0, 3)], ['the second half', AREAS.slice(3)]] as const) {
  test(`areas whose file cannot be written are shown as failed, and the others are restored: ${name}`, async ({ page, request }) => {
    await keeping(AREAS.map((a) => a.file), async () => {
      const file = await backup(request);
      for (const a of AREAS) {
        if (blocked.includes(a)) block(a.file);
        else putFile(a.file, a.file.endsWith('.json') ? '[]' : '');
      }
      await restoreOnPage(page, 'fpp-tests-all.json', file);
      const shown = (await page.locator('#restoreSuccessFlag span.callout').allInnerTexts()).map((t) => t.trim()).sort();
      expect(shown).toEqual(AREAS.map((a) => `${a.label} - ${blocked.includes(a) ? 'Failed' : 'Success'}`).sort());
      for (const a of AREAS) if (!blocked.includes(a)) same(a.file, readFile(a.file), a.text);
    });
  });
}

// Each plugin's config files are written in turn, under one result.
for (const [which, blocked] of [['last', 'plugin.fpp-tests-b'], ['first', 'plugin.fpp-tests-a']] as const) {
  test(`a plugin with two config files, the ${which} of which cannot be written, is reported as failed`, async ({ request }) => {
    // Regression: 288b2d9a7, for the first one: only the last file written counted.
    const files = ['plugin.fpp-tests-a', 'plugin.fpp-tests-b'];
    const NAME = 'fpp-tests-plugin-files_20260101000000.json';
    await keeping(files.map((f) => `${CONFIG}/${f}`), async () => {
      try {
        putFile(`${BACKUPS}/${NAME}`, JSON.stringify({ fpp_backup_version: '8.0',
          plugins: { 'fpp-tests': Object.fromEntries(files.map((f) => [f, [[`from = "${f}"`]]])) } }));
        block(`${CONFIG}/${blocked}`);
        const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${NAME}`, { data: 'plugins' });
        const reply = await r.json();
        expect(reply.Message.plugins['fpp-tests'].ATTEMPT, JSON.stringify(reply)).toBe(true);
        const other = files.find((f) => f !== blocked)!;
        expect(readFile(`${CONFIG}/${other}`)).toBe(`from = "${other}"`);
        expect(reply.Message.plugins['fpp-tests'].SUCCESS, JSON.stringify(reply)).toBe(false);
      } finally {
        inPlayer('rm', '-f', `${BACKUPS}/${NAME}`);
      }
    });
  });
}

// So are the files of an area that is a folder.
for (const [which, blocked] of [['last', 'fpp-tests-b.sh'], ['first', 'fpp-tests-a.sh']] as const) {
  test(`a restore of two scripts, the ${which} of which cannot be written, is reported as failed`, async ({ request }) => {
    // Regression: 288b2d9a7, for the first one.
    const files = ['fpp-tests-a.sh', 'fpp-tests-b.sh'];
    const SCRIPTS = '/home/fpp/media/scripts';
    const NAME = 'fpp-tests-script-files_20260101000000.json';
    await keeping(files.map((f) => `${SCRIPTS}/${f}`), async () => {
      try {
        putFile(`${BACKUPS}/${NAME}`, JSON.stringify({ fpp_backup_version: '8.0',
          show_setup: { scripts: Object.fromEntries(files.map((f) => [f, ['#!/bin/sh', `# ${f}`]])) } }));
        block(`${SCRIPTS}/${blocked}`);
        const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${NAME}`, { data: 'show_setup/scripts' });
        const reply = await r.json();
        const other = files.find((f) => f !== blocked)!;
        expect(readFile(`${SCRIPTS}/${other}`)).toBe(`#!/bin/sh\n# ${other}`);
        expect(reply.Message.show_setup.scripts, JSON.stringify(reply)).toMatchObject({ ATTEMPT: true, SUCCESS: false });
      } finally {
        inPlayer('rm', '-f', `${BACKUPS}/${NAME}`);
      }
    });
  });
}

test("this player's own record of accepted plugin disclosures is restored", async ({ request }) => {
  const RECORD = `${CONFIG}/pluginPrivacyAccepted.json`;
  const NAME = 'fpp-tests-plugin-privacy_20260101000000.json';
  const accepted = { plugins: { 'fpp-tests-plugin': { accepted: true } } };
  await keeping([RECORD], async () => {
    try {
      inPlayer('rm', '-f', RECORD);
      putFile(`${BACKUPS}/${NAME}`, JSON.stringify({ fpp_backup_version: '8.0', settings: {
        system_settings: [{ privacyConsent: JSON.stringify({ settings: {}, version: 1, uuid: deviceUUID() }) }],
        pluginPrivacyAccepted: [accepted],
      } }));
      const r = await request.post(`/api/backups/configuration/restore/JsonBackups/${NAME}`, { data: 'settings' });
      const reply = await r.json();
      expect(reply.Message.settings.pluginPrivacyAccepted, JSON.stringify(reply)).toMatchObject({ ATTEMPT: true, SUCCESS: true });
      expect(JSON.parse(readFile(RECORD))).toEqual(accepted);
    } finally {
      inPlayer('rm', '-f', `${BACKUPS}/${NAME}`);
    }
  });
});
