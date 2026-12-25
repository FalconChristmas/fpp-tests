import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { PLUGINS, PluginRepo, clonePlugin, runUpdateCheck, sh, writeFile } from './plugin-backfill';
import { restoreState, saveState } from './plugin-repo';
import { modalSettled } from './dialogs';
import { button, openDetail, openInstalled } from './plugin-page-flow';

// What a plugin's release notes show before an update is taken: the commits
// it would bring, the text the plugin's own script prints, or why there is
// nothing to show.  (What the API answers, its limits, and the text of a
// GitHub release: plugin-content.spec.ts, plugin-release-notes-github.spec.ts.)

test.skip(!container, 'puts plugins in the run-web.sh container');
// A script that fails is a 502 with the reason, which the page shows.
test.use({ allowFailedRequests: [/^GET \/api\/plugin\/fpp-tests-rnp-[a-z]+\/releaseNotes 502$/] });
test.describe.configure({ timeout: 120_000 });

const NAMES = ['fpp-tests-rnp-git', 'fpp-tests-rnp-script', 'fpp-tests-rnp-rel'];
test.beforeEach(() => saveState());
test.afterEach(() => {
  new PluginRepo(NAMES[0]).remove();
  sh(`cd ${PLUGINS} && rm -rf ${NAMES.join(' ')}`);
  restoreState(NAMES);
});

const notes = (page: Page) => page.locator('#pluginReleaseNotesModal');

// Opens the notes of $name from its card.
async function openNotes(page: Page, name: string) {
  await page.evaluate(() => (window as any).ShowTopTab('installed'));
  await page.locator(`#installedGrid [id="row-${name}"] [data-plugin-action="releaseNotes"]`).click();
  await expect(notes(page)).toBeVisible();
  await expect(notes(page).locator('.fa-spinner')).toHaveCount(0, { timeout: 30_000 });
}

async function closeNotes(page: Page) {
  await modalSettled(page, 'pluginReleaseNotesModal');
  await notes(page).locator('.btn-close').first().click();
  await expect(notes(page)).toBeHidden();
}

test('the notes of a plugin list the commits an update would bring, then those installed', async ({ page, request, baseURL }) => {
  const repo = new PluginRepo(NAMES[0]);
  repo.init({ releaseNotesStyle: 'gitHistory' });
  clonePlugin(repo);
  sh(`set -e; cd ${repo.src}; for n in $(seq 1 52); do git -c user.name=t -c user.email=t@t commit -q --allow-empty -m "<b>change</b> $n"; done
    git push -q origin master`);
  runUpdateCheck();
  await openInstalled(page, baseURL!, [repo.name]);

  // From the details dialog, which comes back when the notes are closed.
  const details = await openDetail(page, repo.name);
  await modalSettled(page, 'pluginDetailDialog');
  await details.locator('[data-plugin-action="releaseNotes"]').click();
  const body = notes(page).locator('.modal-body');
  await expect(body).toContainText('52 new commits on master will be installed by Update (the newest 50 are shown).');
  await expect(details).toBeHidden();
  const rows = body.locator('tbody tr');
  await expect(rows).toHaveCount(51);
  await expect(rows.first()).toContainText('<b>change</b> 52');
  await expect(rows.locator('.badge', { hasText: 'New' })).toHaveCount(50);
  await expect(rows.last()).toContainText('v1');
  await expect(rows.last().locator('.badge')).toHaveText('Installed');
  await closeNotes(page);
  await expect(details).toBeVisible();
  await expect(details.locator('.modal-title')).toContainText(repo.name);
  await modalSettled(page, 'pluginDetailDialog');
  await button(details, 'Close').click();
  await expect(details).toBeHidden();

  // Once updated: nothing new, the update's commits as the recent ones.
  const up = await (await request.post(`/api/plugin/${repo.name}/upgrade`, { timeout: 180_000 })).json();
  expect(up.Status, JSON.stringify(up)).toBe('OK');
  await openNotes(page, repo.name);
  await expect(body).toContainText('No new commits on master as of the last update check. Recent changes:');
  await expect(rows.first()).toContainText('<b>change</b> 52');
  await expect(rows.first().locator('.badge')).toHaveText('Installed');
  await expect(rows.locator('.badge', { hasText: 'New' })).toHaveCount(0);
  await closeNotes(page);
  await expect(details).toBeHidden();
});
