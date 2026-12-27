import { test, expect } from './fixtures';
import { container } from './container';
import { PluginRepo, clearPluginSourceSettings, installPlugin } from './plugin-backfill';
import { privacyRecord, restoreState, saveState } from './plugin-repo';
import { blockA } from './plugin-page-flow';
import { snapshotSettings } from './settings-file';

// A privacy disclosure that says nothing of what a plugin does with data --
// empty, or only a summary -- is the same as none: adding one does not stop
// an update to ask, and one that says something does.

test.skip(!container, 'installs plugins inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const repo = new PluginRepo('fpp-tests-empty-block');
let restoreSettings: () => void;
test.beforeEach(() => { saveState(); restoreSettings = snapshotSettings(); });
test.afterEach(() => {
  repo.remove();
  restoreState([repo.name]);
  clearPluginSourceSettings();
  restoreSettings();
});

test('an update whose disclosure says nothing goes in without a question, and one that says something does not', async ({ request }) => {
  const upgrade = async () => (await request.post(`/api/plugin/${repo.name}/upgrade`, { data: '{}', timeout: 120_000 })).json();
  repo.init();
  expect((await installPlugin(request, repo.info({ privacyAccepted: null }))).Status).toBe('OK');
  expect(privacyRecord(repo.name)).toMatchObject({ privacy: null });
  for (const privacy of [{}, { summary: 'Plays a song.' }, { other: ' None ' }]) {
    const sha = repo.setInfo({ privacy });
    const done = await upgrade();
    expect(done.Status, JSON.stringify([privacy, done])).toBe('OK');
    expect(repo.installedHead()).toBe(sha);
  }
  const at = repo.installedHead();
  repo.setInfo({ privacy: { ...blockA, summary: 'Plays a song.' } });
  expect(await upgrade()).toMatchObject({ Status: 'Error', Code: 'PrivacyMismatch' });
  expect(repo.installedHead(), 'installed without asking').toBe(at);
});
