import { test, expect } from './fixtures';
import { container } from './container';
import {
  MEDIA, PLUGINS, PluginRepo, clearPluginSourceSettings, exists, installPlugin, installPluginStreamed, readFile, sh, writeFile,
} from './plugin-backfill';
import { restoreState, saveState } from './plugin-repo';
import { FakeHttps } from './fake-https';
import { ListedPlugins } from './listed-plugins';
import { settingInFile, snapshotSettings } from './settings-file';

// What the Plugin Manager's API answers for a plugin that is not quite as it
// should be, or when fppd or GitHub is not there.

test.skip(!container, 'seeds plugins inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

const repos: PluginRepo[] = [];
const seeded: string[] = [];
let restoreSettings: () => void;
function newRepo(name: string): PluginRepo {
  const r = new PluginRepo(name);
  repos.push(r);
  return r;
}
function seed(name: string, files: Record<string, string>, info: Record<string, unknown> = {}) {
  seeded.push(name);
  writeFile(`${PLUGINS}/${name}/pluginInfo.json`, JSON.stringify({ name, repoName: name, versions: [], ...info }));
  for (const [f, content] of Object.entries(files)) writeFile(`${PLUGINS}/${name}/${f}`, content);
}
test.beforeEach(() => { saveState(); restoreSettings = snapshotSettings(); });
test.afterEach(() => {
  const names = [...repos.map((r) => r.name), ...seeded.splice(0)];
  for (const r of repos.splice(0)) r.remove();
  restoreState(names);
  clearPluginSourceSettings();
  restoreSettings();
});

const BROKEN_MENU = `<li><a href="plugin.php?plugin=fpp-tests-badmenu&page=broken.php">x</a></li>\n<?php fpp_tests_not_a_function(); ?>\n`;
const pageOf = async (request: any, name: string) => (await request.get(`/api/plugin/${name}/page`)).text();

test("a plugin's page is found from its menu file, also when running that file fails", async ({ request }) => {
  // The menu file is run to find links it builds; when that fails, the links
  // written out in it are used.
  seed('fpp-tests-badmenu', { 'menu.inc': BROKEN_MENU });
  seed('fpp-tests-goodmenu', { 'menu.inc': `<?php $menuEntries = array(array('text' => 'x', 'type' => 'status', 'page' => 'good.php')); ?>\n` });
  expect(JSON.parse(await pageOf(request, 'fpp-tests-goodmenu'))).toMatchObject({ found: true, page: 'good.php' });
  const bad = await pageOf(request, 'fpp-tests-badmenu');
  expect(JSON.parse(bad.slice(bad.indexOf('{')))).toMatchObject({ found: true, page: 'broken.php' });
});

test("what a plugin's failing menu file printed is not sent in front of the answer about its page", async ({ request }) => {
  test.fail(true, "the output buffer is not dropped when menu.inc throws (FUTURE.md)");
  seed('fpp-tests-badmenu', { 'menu.inc': BROKEN_MENU });
  const bad = await pageOf(request, 'fpp-tests-badmenu');
  expect(bad.trimStart().slice(0, 1), `not JSON:\n${bad}`).toBe('{');
});
