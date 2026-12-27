import { test, expect } from './fixtures';
import { container } from './container';
import {
  CONFIG, MEDIA, PluginRepo, clearPluginSourceSettings, exists, installPlugin, readFile, routePluginList, sh, writeFile,
} from './plugin-backfill';
import { restoreState, saveState } from './plugin-repo';
import { blockA, blockB } from './plugin-page-flow';
import { snapshotSettings } from './settings-file';

// The files the Plugin Manager keeps its own state in, damaged or not
// writable: what was accepted of each plugin's privacy disclosure
// (config/pluginPrivacyAccepted.json) and what is known of its updates
// (cache/plugin_updates.json).

test.skip(!container, 'damages files inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const PLUGIN = 'fpp-tests-damaged';
const ACCEPTED = `${CONFIG}/pluginPrivacyAccepted.json`;
const UPDATES = `${MEDIA}/cache/plugin_updates.json`;
const repo = new PluginRepo(PLUGIN);
let restoreSettings: () => void;
test.beforeEach(() => { saveState(); restoreSettings = snapshotSettings(); });
test.afterEach(() => {
  sh(`rm -rf ${UPDATES}*`);
  repo.remove();
  restoreState([PLUGIN]);
  sh(`rm -f ${ACCEPTED}.*.bak`);
  clearPluginSourceSettings();
  restoreSettings();
});
const status = async (request: any) => (await request.get('/api/plugin/updateStatus')).json();
// The background check has ended.
const swept = (request: any) => expect.poll(async () => (await status(request)).sweep.result, { timeout: 60_000 }).not.toBe('in-progress');

test('with the record of accepted disclosures cut short, an update asks again, and the damaged file is kept', async ({ request }) => {
  repo.init({ privacy: blockA });
  expect((await installPlugin(request, repo.info({ privacy: blockA, privacyAccepted: blockA }))).Status).toBe('OK');
  const v1 = repo.installedHead();
  repo.setInfo({ privacy: blockB }, 'v2');
  // A power cut in the middle of a write.
  const whole = readFile(ACCEPTED);
  const cut = whole.slice(0, whole.length - 20);
  writeFile(ACCEPTED, cut);
  const upgrade = async (body: unknown) =>
    (await request.post(`/api/plugin/${PLUGIN}/upgrade`, { data: JSON.stringify(body), timeout: 120_000 })).json();
  const refused = await upgrade({});
  expect(refused, JSON.stringify(refused)).toMatchObject({ Status: 'Error', Code: 'PrivacyMismatch' });
  expect(repo.installedHead(), 'a disclosure nobody accepted was installed').toBe(v1);

  const done = await upgrade({ privacyAccepted: blockB });
  expect(done.Status, JSON.stringify(done)).toBe('OK');
  expect(JSON.parse(readFile(ACCEPTED)).plugins[PLUGIN].privacy).toEqual(blockB);
  expect(readFile(`${ACCEPTED}.bad.bak`)).toBe(cut);
});

for (const [what, content] of [
  ['cut short', '{"version": 1, "plugins": {"fpp-tests-damaged": {"upd'],
  ['of another layout', JSON.stringify({ version: 99, plugins: { [PLUGIN]: { updates: true, checkedAt: Math.floor(Date.now() / 1000), error: '' } }, sweep: {} })],
  ['with no record of the last check', JSON.stringify({ version: 1, plugins: {} })],
] as [string, string][]) {
  test(`a plugin update record ${what} is started again by the next check`, async ({ request }) => {
    repo.init();
    expect((await installPlugin(request, repo.info())).Status).toBe('OK');
    writeFile(UPDATES, content);
    const s = await status(request);
    expect(s.plugins ?? [], 'an update was announced from it').toEqual([]);
    await swept(request);
    const now = JSON.parse(readFile(UPDATES));
    expect(now.version).toBe(1);
    expect(now.plugins[PLUGIN], JSON.stringify(now)).toMatchObject({ updates: false, error: '' });
  });
}

test('a last check dated in the future does not hold off the next', async ({ request }) => {
  // A player with no clock of its own, set back since.
  repo.init();
  expect((await installPlugin(request, repo.info())).Status).toBe('OK');
  const day = 24 * 3600;
  const now = Math.floor(Date.now() / 1000);
  const record = (startedAt: number) => writeFile(UPDATES, JSON.stringify({
    version: 1, plugins: {}, sweep: { startedAt, finishedAt: startedAt, retryAt: startedAt + 3 * 3600, result: 'ok' },
  }));
  record(now - 60);
  expect((await status(request)).sweep.result, 'the control: one just made is not repeated').toBe('ok');
  record(now + 30 * day);
  await status(request);
  await expect.poll(() => JSON.parse(readFile(UPDATES)).sweep.startedAt, { timeout: 30_000 }).toBeLessThan(now + day);
  await swept(request);
});

test('Check for Updates says when the check could not be started', async ({ page, request }) => {
  repo.init();
  expect((await installPlugin(request, repo.info())).Status).toBe('OK');
  await routePluginList(page);
  await page.goto('/plugins.php');
  await expect(page.locator(`[id="row-${PLUGIN}"]`).first()).toBeAttached({ timeout: 20_000 });
  await swept(request);
  await page.locator('#pluginTopTabs .nav-link[data-top-tab="installed"]').click();
  // Where the check records itself cannot be written (root can write to any
  // file, so there is a folder in its place).
  sh(`rm -f ${UPDATES}.lock; mkdir -p ${UPDATES}.lock`);
  try {
    const r = await (await request.post('/api/plugin/updateStatus/refresh')).json();
    expect(r).toEqual({ status: 'ERROR', started: false, message: 'could not start the check; see the FPP log' });
    await page.locator('#checkAllUpdatesBtn').click();
    await expect(page.locator('#jGrowl')).toContainText('Could not check for plugin updates');
    await expect(page.locator('#checkAllUpdatesBtn')).toBeEnabled();
  } finally {
    sh(`rm -rf ${UPDATES}.lock /tmp/fpp-plugin-update-state.warned`);
  }
  // The control: with the file back it starts.
  expect(await (await request.post('/api/plugin/updateStatus/refresh')).json()).toMatchObject({ status: 'OK' });
  await swept(request);
});

test('with no plugins installed there is nothing to check', async ({ request }) => {
  const names = await (await request.get('/api/plugin')).json();
  test.skip(names.length > 0, `this player has plugins: ${names}`);
  const before = exists(UPDATES) ? readFile(UPDATES) : '';
  expect(await (await request.post('/api/plugin/updateStatus/refresh')).json())
    .toEqual({ status: 'OK', started: false, message: 'no plugins installed' });
  expect(exists(UPDATES) ? readFile(UPDATES) : '').toBe(before);
});
