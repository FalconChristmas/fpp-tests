import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, clearPluginSourceSettings, historyOf, sh, writeFile } from './plugin-backfill';
import { setSettingInFile, settingInFile, snapshotSettings } from './settings-file';
import { keepingFile } from './privacy-helpers';
import { FakeHttps } from './fake-https';

// Plugins installed while the plugin list was out of reach wait in the
// PluginUnverifiedRepos setting until the list can be asked (the "Unknown
// Plugins" health check, GET /api/plugin/source).  What settles them: the
// health check fetching the list itself, or an old copy of it, which can
// clear a plugin that is on it but proves nothing about one that is not.
// (An install and a list that arrives by itself: plugin-source-record.spec.ts.)

test.skip(!container, 'stands in for GitHub inside the run-web.sh container');

const LIST_CACHE = `${MEDIA}/cache/cache_plugin_list.cache`;
const HISTORY = `${MEDIA}/config/pluginHistory.jsonl`;
const LIST = { pluginList: [['fpp-tests-onlist', 'https://raw.githubusercontent.com/fpp-tests/fpp-tests-onlist/master/pluginInfo.json']] };
const ON = 'fpp-tests-onlist|https://github.com/fpp-tests/fpp-tests-onlist.git';
const OFF = 'fpp-tests-offlist|https://github.com/fpp-tests/fpp-tests-offlist.git';

let fake: FakeHttps;
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  clearPluginSourceSettings();
  fake = new FakeHttps(['raw.githubusercontent.com']);
  fake.start();
});
test.afterEach(() => {
  fake.stop();
  restoreSettings();
  sh(`rm -f ${LIST_CACHE}.*`);
});
const source = async (request: any) => (await request.get('/api/plugin/source')).json();
const verified = (name: string) => historyOf(name).map((e) => [e.action, e.source]);

test('the health check fetches the plugin list itself to settle the plugins waiting for it', async ({ request }) => {
  await keepingFile(HISTORY, () => keepingFile(LIST_CACHE, async () => {
    sh(`rm -f ${LIST_CACHE}`);
    // With the blank entry a hand edit leaves.
    setSettingInFile('PluginUnverifiedRepos', `${ON}, ,${OFF}`);
    fake.routes({ 'raw.githubusercontent.com /FalconChristmas/fpp-data/master/pluginList.json': { json: LIST } });
    const s = await source(request);
    expect(s.level, JSON.stringify(s)).toBe('unknown');
    expect(s.plugins.map((p: any) => p.repoName), 'the listed plugin was reported too').toEqual(['fpp-tests-offlist']);
    expect(settingInFile('PluginUnverifiedRepos') ?? '').toBe('');
    expect(verified('fpp-tests-onlist')).toEqual([['verified', 'listed']]);
    expect(verified('fpp-tests-offlist')).toEqual([['verified', 'unknown']]);
    expect(fake.requests()).toHaveLength(1);
  }));
});

test('an out-of-date plugin list clears a plugin that is on it, and says nothing of one that is not', async ({ request }) => {
  await keepingFile(HISTORY, () => keepingFile(LIST_CACHE, async () => {
    writeFile(LIST_CACHE, JSON.stringify(LIST));
    sh(`touch -d '30 days ago' ${LIST_CACHE}`);
    fake.down(); // and no newer one to be had
    setSettingInFile('PluginUnverifiedRepos', `${ON},${OFF}`);
    const s = await source(request);
    expect(s.level, JSON.stringify(s)).toBe('unverified');
    expect(settingInFile('PluginUnverifiedRepos')).toBe(OFF);
    expect(verified('fpp-tests-onlist')).toEqual([['verified', 'listed']]);
    expect(verified('fpp-tests-offlist')).toEqual([]);
  }));
});
