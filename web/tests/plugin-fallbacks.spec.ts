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

test("a plugin's api.php declaring one of the API's own hooks is skipped, and the API keeps working", async ({ request }) => {
  // Declared, it would run before every request to the API.
  seed('fpp-tests-hook', { 'api.php': `<?php
function before($route) { header('X-FPP-Tests-Hook: ran'); }
function getEndpointsfppTestsHook() { return array(array('method' => 'GET', 'endpoint' => 'ping', 'callback' => 'fppTestsHookPing')); }
function fppTestsHookPing() { return json('pong'); }
` });
  const v = await request.get('/api/system/info');
  expect(v.status()).toBe(200);
  expect(v.headers()['x-fpp-tests-hook'], "the plugin's hook ran on FPP's own request").toBeUndefined();
  expect((await request.get('/api/plugin/fpp-tests-hook/ping')).status()).not.toBe(200);
  // The control: without the hook its endpoint is served.
  const src = readFile(`${PLUGINS}/fpp-tests-hook/api.php`).replace(/^function before.*\n/m, '');
  writeFile(`${PLUGINS}/fpp-tests-hook/api.php`, src);
  expect(await (await request.get('/api/plugin/fpp-tests-hook/ping')).json()).toBe('pong');
});

test('a plugin on a branch whose name git takes and FPP does not says so when checked', async ({ request }) => {
  const repo = newRepo('fpp-tests-oddbranch');
  repo.init();
  expect((await installPlugin(request, repo.info())).Status).toBe('OK');
  const check = async () => (await request.post(`/api/plugin/${repo.name}/updates`, { timeout: 120_000 })).json();
  expect(await check()).toMatchObject({ Status: 'OK' });
  sh(`git -c safe.directory='*' -C ${repo.dir} checkout -q -b 'fix#12'`);
  const r = await check();
  expect(JSON.stringify(r)).toContain('unsupported branch name fix#12');
});

test('a plugin picture is served for one that is listed but not installed, and from the last copy when GitHub is away', async ({ request }) => {
  const NAME = 'fpp-tests-listedicon';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const path = `/fpp-tests/${NAME}/master/icon.png`;
  const cache = `/tmp/cache_plugin_icon_${NAME}.png`;
  const fake = new FakeHttps(['raw.githubusercontent.com'], { [`raw.githubusercontent.com ${path}`]: { b64: png, contentType: 'image/png' } });
  const listed = new ListedPlugins({ [NAME]: { name: NAME, repoName: NAME, iconURL: `https://raw.githubusercontent.com${path}` } });
  const icon = async (name = NAME) => {
    const r = await request.get(`/api/plugin/${name}/icon`, { timeout: 30_000 });
    return { status: r.status(), body: Buffer.from(await r.body()).toString('base64'), type: r.headers()['content-type'] };
  };
  fake.start();
  listed.start();
  try {
    sh(`rm -f ${cache}`);
    expect(exists(`${PLUGINS}/${NAME}`)).toBe(false);
    expect(await icon()).toEqual({ status: 200, body: png, type: 'image/png' });
    fake.down();
    sh(`touch -d '3 days ago' ${cache}`);
    expect(await icon(), 'the last copy was not used').toEqual({ status: 200, body: png, type: 'image/png' });
    // The controls: with no copy there is no picture, nor for a name that
    // is a path.
    sh(`rm -f ${cache}`);
    expect((await icon()).status).toBe(404);
    expect((await icon('..%2F..%2Fimages')).status).toBe(404);
    expect((await icon('.hidden%0a')).status).toBe(404);
  } finally {
    listed.stop();
    fake.stop();
    sh(`rm -f ${cache} ${MEDIA}/cache/cache_plugin_info_${NAME}* /tmp/cache_plugin_info_${NAME}*`);
  }
});

test('a dependency plugin is installed from the version entry for this platform', async ({ request }) => {
  const dep = newRepo('fpp-tests-platdep');
  dep.init({}, { 'which.txt': 'master\n' });
  sh(`cd ${dep.src} && git push -q origin master:here master:elsewhere`);
  const platform = (await (await request.get('/api/system/info')).json()).Platform;
  const entry = (branch: string, platforms: string[]) => ({ minFPPVersion: '0', maxFPPVersion: '99.0', branch, platforms });
  // The last entry that fits is taken: the last one here is another platform's.
  const listed = new ListedPlugins({ [dep.name]: { ...dep.info(), versions: [
    entry('here', ['BeagleBone Black', platform]), entry('elsewhere', ['fpp-tests platform']),
  ] } });
  listed.start();
  try {
    const repo = newRepo('fpp-tests-platowner');
    repo.init({ dependencies: { plugins: [dep.name] } });
    const out = await installPluginStreamed(request, repo.info({ dependencies: { plugins: [dep.name] } }));
    expect(repo.installed(), out).toBe(true);
    expect(sh(`git -c safe.directory='*' -C ${dep.dir} rev-parse --abbrev-ref HEAD`).trim(), out).toBe('here');
  } finally {
    listed.stop();
  }
});

test.describe('with fppd not running', () => {
  // As far as the web server can tell: its connections to fppd are refused,
  // as they are with fppd stopped.  The suite's fppd itself keeps running.
  test.beforeEach(() => {
    sh('nft add table inet fpptests; nft add chain inet fpptests out "{ type filter hook output priority 0; }"; ' +
      'nft add rule inet fpptests out tcp dport 32322 reject with tcp reset');
  });
  test.afterEach(() => { sh('nft delete table inet fpptests 2>/dev/null || true'); });

  test('a plugin is installed, and says fppd did not load it', async ({ request }) => {
    const repo = newRepo('fpp-tests-nofppd');
    repo.init();
    const out = await installPluginStreamed(request, repo.info());
    expect(repo.installed(), out).toBe(true);
    expect(out).toMatch(/Installed, but FPPD did not load it \(.+\)\. Restart FPPD to enable it\./);
  });

  test('updating a plugin does not ask for a restart of an fppd that will load it when it starts', async ({ request }) => {
    test.fail(true, "Apache's 503 for a stopped fppd is taken for fppd refusing the plugin (FUTURE.md)");
    const repo = newRepo('fpp-tests-nofppdup');
    repo.init();
    await installPluginStreamed(request, repo.info());
    if (!repo.installed()) throw new Error('the control: the plugin was not installed');
    const v2 = repo.commit('v2', { 'v.txt': '2\n' });
    sh(`sed -i '/^restartFlag /d' ${MEDIA}/settings`);
    const r = await (await request.post(`/api/plugin/${repo.name}/upgrade`, { timeout: 120_000 })).json();
    if (repo.installedHead() !== v2) throw new Error(`the control: not updated: ${JSON.stringify(r)}`);
    expect(settingInFile('restartFlag') ?? '0').toBe('0');
  });
});
