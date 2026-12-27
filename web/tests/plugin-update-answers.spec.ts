import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, docker } from './container';
import { MEDIA, PLUGINS, PluginRepo, clonePlugin, runUpdateCheck, sh, writeFile } from './plugin-backfill';
import { restoreState, saveState } from './plugin-repo';
import { button, growl, knows, openDetail, openInstalled } from './plugin-page-flow';

// What an update check says when the answer is not simply "an update" or
// "none": nothing new, no answer, an answer that is old, an update that was
// known before the repository went away.  In the plugin's details, on the
// Updates tab and in GET /api/plugin/updateStatus.  (Offline players, and
// naming what could not be checked: plugin-update-offline.spec.ts,
// plugin-updates.spec.ts.)

test.skip(!container, 'installs plugins from repositories inside the run-web.sh container');
test.describe.configure({ timeout: 180_000 });

const STATE = `${MEDIA}/cache/plugin_updates.json`;

const repos: PluginRepo[] = [];
function installed(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  r.init();
  clonePlugin(r);
  return r;
}

test.beforeEach(() => saveState());
test.afterEach(() => {
  const names = repos.map((r) => r.name);
  for (const r of repos.splice(0)) {
    r.remove();
    sh(`rm -rf ${r.src}.git.gone`);
  }
  restoreState(names);
});

// The state file as a check that ended a minute ago left it: no other is due
// for an hour, so what the page shows is $plugins (each checked $at, in
// seconds since 1970).
function checkedBefore(plugins: Record<string, { updates: boolean | null; at: number; error?: string }>) {
  const now = Math.floor(Date.now() / 1000);
  writeFile(STATE, JSON.stringify({
    version: 1,
    sweep: { startedAt: now - 70, finishedAt: now - 60, retryAt: now + 3600, retryAfter: 10800, result: 'ok', message: '',
      lastResult: 'ok', lastMessage: '', trigger: 'background', done: 0, total: 0, forceRequested: false },
    plugins: Object.fromEntries(Object.entries(plugins).map(([n, p]) =>
      [n, { updates: p.updates, checkedAt: p.at, recordedAt: p.at, error: p.error ?? '', source: 'sweep' }])),
  }));
}
const DAY = 86_400;
const nowSecs = () => Math.floor(Date.now() / 1000);
const line = (page: Page) => page.locator('#pluginUpdateStatusLine');
const status = async (request: any) => (await request.get('/api/plugin/updateStatus')).json();

test("a plugin's own Check for Update says there is none, or why it cannot tell", async ({ page, baseURL }) => {
  const none = installed('fpp-tests-ans-none');
  const loose = installed('fpp-tests-ans-loose');
  const gone = installed('fpp-tests-ans-gone');
  // Fetched, but on no branch: git has nothing to compare it with.
  sh(`git -c safe.directory='*' -C ${loose.dir} checkout -q --detach`);
  sh(`mv ${gone.src}.git ${gone.src}.git.gone`);
  runUpdateCheck(); // so that no background check is due and greys the button
  await openInstalled(page, baseURL!, [none.name, loose.name, gone.name]);
  const check = page.locator('#pluginDetailCheckBtn');

  let dialog = await openDetail(page, none.name);
  await check.click();
  await expect(growl(page, `No updates available for ${none.name}`)).toBeVisible({ timeout: 60_000 });
  await expect(check).toBeEnabled();
  await expect(check).toHaveText('Check for Update');
  await button(dialog, 'Close').click();
  await expect(dialog).toBeHidden();

  dialog = await openDetail(page, loose.name);
  await check.click();
  await expect(growl(page, `Could not check ${loose.name}: not on a branch (detached HEAD)`)).toBeVisible({ timeout: 60_000 });
  await expect(growl(page, `No updates available for ${loose.name}`)).toHaveCount(0);
  await expect(check).toBeEnabled();
  await button(dialog, 'Close').click();
  await expect(dialog).toBeHidden();

  dialog = await openDetail(page, gone.name);
  const said = new Promise<string>((resolve) => {
    page.once('dialog', async (d) => { resolve(d.message()); await d.accept(); });
  });
  await check.click();
  expect(await said).toBe(`ERROR: Could not check ${gone.name}: the repository could not be found; ` +
    'it may have moved, been renamed, or been made private');
  await expect(check).toBeEnabled();
  await expect(button(dialog, 'Update')).toHaveCount(0);
});

test('an update found before its repository went away is still shown, and Update All leaves it alone', async ({ page, request, baseURL }) => {
  const repo = installed('fpp-tests-ans-waiting');
  repo.commit('v2', { 'v.txt': '2\n' });
  runUpdateCheck();
  expect((await status(request)).plugins).toContain(repo.name);

  sh(`mv ${repo.src}.git ${repo.src}.git.gone`);
  const before = repo.installedHead();
  const why = 'the repository could not be found; it may have moved, been renamed, or been made private; ' +
    'an update was waiting when it was last checked';
  // Twice: the second failed check follows a failed one, not the answer.
  for (const n of [1, 2]) {
    runUpdateCheck();
    const s = await status(request);
    expect(s.plugins, `after ${n} failed check(s) the update was forgotten`).toContain(repo.name);
    expect(s.unchecked).toContain(repo.name);
    expect(s.errors[repo.name]).toBe(why);
  }

  await openInstalled(page, baseURL!, [repo.name], [], '/plugins.php?tab=updates');
  await expect(page).not.toHaveURL(/tab=/);
  await expect(page.locator(`#installedGrid [id="row-${repo.name}"]`)).toBeVisible();
  await expect(line(page)).toContainText(`${repo.name} - ${why}`);
  await page.locator('#updateAllBtn').click();
  await expect(growl(page, new RegExp(`Nothing to update: \\d+ could not be checked \\(.*${repo.name}`))).toBeVisible({ timeout: 90_000 });
  await expect(page.locator('#updateAllPluginsDialog')).toHaveCount(0);
  expect(repo.installedHead()).toBe(before);
});

test('a plugin whose details come after the update status and the plugin list still shows its update', async ({ page, baseURL }) => {
  const repo = installed('fpp-tests-ans-late');
  repo.commit('v2', { 'v.txt': '2\n' });
  runUpdateCheck();
  const card = page.locator(`#installedGrid [id="row-${repo.name}"]`);

  // The control: nothing held up.
  await openInstalled(page, baseURL!, [repo.name], [], '/plugins.php?tab=updates');
  await expect(card).toBeVisible();

  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(new RegExp(`/api/plugin/${repo.name}$`), async (route) => { await held; await route.continue(); });
  await page.goto('/plugins.php?tab=updates');
  // The tab is chosen, and the link's parameter dropped, once the list is in.
  await expect(page).not.toHaveURL(/tab=/);
  await page.waitForFunction(() => (window as any).FPP_PLUGIN_UPDATE_STATE.answered);
  await expect(card).toHaveCount(0);
  release();
  await knows(page, [repo.name]);
  await expect(card).toHaveCount(1);
  // Only from here, so that a failure above is one.
  test.fail(true, 'a card added after the update status is not marked with its update (FUTURE.md)');
  await expect(card).toBeVisible();
});

test('the Updates tab tells what was never checked, or long ago, from what is up to date', async ({ page, request, baseURL }) => {
  const a = installed('fpp-tests-ans-olda');
  const b = installed('fpp-tests-ans-oldb');
  // Never checked: linked to directly, as the header's icon does, the tab is
  // the one shown, and the link's parameter goes from the address.
  checkedBefore({});
  await openInstalled(page, baseURL!, [a.name, b.name], [], '/plugins.php?tab=updates');
  await expect(page).not.toHaveURL(/tab=/);
  await expect(page.locator('#pluginTopTabs .nav-link[data-top-tab="updates"]')).toHaveClass(/active/);
  await expect(line(page)).toHaveText('Plugin updates have not been checked yet on this player.');

  // One up to date as of two days ago, one whose answer is from the future (a
  // clock since put right): that one counts as not checked.
  checkedBefore({ [a.name]: { updates: false, at: nowSecs() - 2 * DAY }, [b.name]: { updates: false, at: nowSecs() + 2 * DAY } });
  expect(await status(request)).toMatchObject({ checked: true, stale: true, updatesAvailable: false });
  await page.reload();
  await expect(line(page)).toContainText('No updates found as of 2 days ago.');
  const list = line(page).locator('div', { hasText: 'Not checked yet:' });
  await expect(list).toContainText(b.name);
  await expect(list).not.toContainText(a.name);
  await expect(line(page)).toContainText('Use Check for Updates for a current answer.');

  // The control: both checked just now.
  checkedBefore({ [a.name]: { updates: false, at: nowSecs() }, [b.name]: { updates: false, at: nowSecs() } });
  await page.reload();
  await expect(line(page)).toHaveText('No updates found as of just now.');
});

test('the Plugins page says so when the player cannot tell or cannot start an update check', async ({ page, baseURL }) => {
  const repo = installed('fpp-tests-ans-broken');
  await openInstalled(page, baseURL!, [repo.name]);
  await page.route('**/api/plugin/updateStatus/refresh', (route) => route.fulfill({
    json: { status: 'ERROR', started: false, message: 'could not start the check; see the FPP log' },
  }));
  await page.route(/\/api\/plugin\/updateStatus$/, (route) => route.fulfill({ json: { status: 'ERROR' } }));
  await page.reload();
  await knows(page, [repo.name]);
  const failed = growl(page, 'Could not check for plugin updates: the check could not be started or its result could not be read');
  await page.locator('#pluginTopTabs .nav-link[data-top-tab="updates"]').click();
  await expect(line(page)).toHaveText('Could not read the plugin update status from this player.');
  await page.locator('#checkAllUpdatesBtn').click();
  await expect(failed).toHaveCount(1);
  await expect(page.locator('#checkAllUpdatesBtn')).toBeEnabled();
  await page.evaluate(() => (window as any).UpdateAllPlugins());
  await expect(failed).toHaveCount(2);
  await expect(page.locator('#updateAllPluginsDialog')).toHaveCount(0);
});

test('with no plugins installed the buttons for all of them say so', async ({ page, baseURL }) => {
  await openInstalled(page, baseURL!, []);
  // The player may have some; the page is told it has none.
  await page.route(/\/api\/plugin$/, (route) => route.fulfill({ json: [] }));
  await page.reload();
  await page.waitForFunction(() => (window as any).installedPlugins?.length === 0);
  await page.locator('#pluginTopTabs .nav-link[data-top-tab="installed"]').click();
  let n = 0;
  for (const id of ['checkAllUpdatesBtn', 'reinstallAllBtn', 'uninstallAllBtn']) {
    await page.locator(`#${id}`).click();
    await expect(growl(page, 'No plugins installed'), id).toHaveCount(++n);
  }
  await expect(page.locator('#reinstallAllPluginsDialog, #uninstallAllPluginsDialog')).toHaveCount(0);
});

test('a check that finds another one holding the plugin gives up after a while and says so', async ({ request }) => {
  const repo = installed('fpp-tests-ans-held');
  const lock = `${MEDIA}/cache/plugin-fetch-${repo.name}.lock`;
  const release = () => sh(`pkill -f '[f]lock -o ${lock}'; true`);
  const check = async () => (await request.post(`/api/plugin/${repo.name}/updates`, { data: '', timeout: 120_000 })).json();
  try {
    sh(`mkdir -p ${MEDIA}/cache && touch ${lock} && chmod 666 ${lock}`);
    docker('exec', '-d', container, 'flock', '-o', lock, 'sleep', '120');
    await expect.poll(() => sh(`flock -n ${lock} true && echo free || echo held`).trim()).toBe('held');
    const reason = 'another check of this plugin is still running; try again in a moment';
    expect(await check()).toEqual({ Status: 'Error', reason, Message: `Could not check ${repo.name}: ${reason}` });
    // The control: once that one is done.
    release();
    await expect.poll(() => sh(`flock -n ${lock} true && echo free || echo held`).trim()).toBe('free');
    expect(await check()).toMatchObject({ Status: 'OK', updatesAvailable: 0, unchecked: false });
  } finally {
    release();
    sh(`rm -f ${lock}`);
  }
});

test('a plugin that is no git checkout is judged by its own update check alone', async ({ request }) => {
  const NAME = 'fpp-tests-ans-archive';
  const dir = `${PLUGINS}/${NAME}`;
  const says = (script: string) => writeFile(`${dir}/scripts/fpp_update_check.sh`, `#!/bin/sh\n${script}\n`, '755');
  const noGit = 'not a git checkout (installed from an archive?)';
  const verdict = async () => {
    runUpdateCheck();
    const s = await status(request);
    return [s.plugins.includes(NAME), s.unchecked.includes(NAME), s.errors[NAME] ?? ''];
  };
  try {
    writeFile(`${dir}/pluginInfo.json`, JSON.stringify({ name: NAME, repoName: NAME, versions: [] }));
    expect(await verdict()).toEqual([false, true, noGit]);
    says('exit 0');
    expect(await verdict()).toEqual([false, true, `${noGit}; the plugin's own update check gave no answer (it printed nothing)`]);
    says('echo cannot connect');
    expect(await verdict()).toEqual([false, true,
      `${noGit}; the plugin's own update check gave no answer (its last line was "cannot connect", not 1 or 0)`]);
    says('echo 1; exit 3');
    expect(await verdict()).toEqual([false, true, `${noGit}; the plugin's own update check did not run either (it exited 3)`]);
    says('echo 0');
    expect(await verdict()).toEqual([false, false, '']);
    says('echo looking; echo 1');
    expect(await verdict()).toEqual([true, false, '']);
  } finally {
    sh(`rm -rf ${dir}`);
  }
});
