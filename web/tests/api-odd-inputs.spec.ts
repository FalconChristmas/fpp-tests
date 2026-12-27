import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, PLUGINS, PluginRepo, readFile, sh, writeFile } from './plugin-backfill';
import { FakeHttps } from './fake-https';

// The API's less travelled answers: a plugin's API description that is not
// quite one, the docs with fppd hung, plugin header icons while another
// request collects them, a pluginInfo.json fetched without credentials, and
// the background update check.

test.skip(!container, 'seeds plugins inside the run-web.sh container');
test.describe.configure({ timeout: 120_000 });

test("a plugin's API description cannot replace one of FPP's own, and what is not an operation is left out", async ({ request }) => {
  const spec = async () => (await request.get('/api/openapi.json')).json();
  const before = (await spec()).paths['/api/fppd/status'].get;
  const dir = `${PLUGINS}/fpp-tests-odd-docs`;
  try {
    writeFile(`${dir}/apiDocs.json`, JSON.stringify({ paths: {
      '/fppd/status': { get: { summary: 'fpp-tests took over' } },
      '/fppTestsOdd': { summary: 'not an operation', get: { summary: 'fpp-tests odd route' } },
    } }));
    const paths = (await spec()).paths;
    expect(paths['/api/fppd/status'].get).toEqual(before);
    expect(Object.keys(paths['/api/plugin-apis/fppTestsOdd']), 'the control: its own route is there').toEqual(['get']);
  } finally {
    sh(`rm -rf ${dir}`);
  }
});

test('the API docs are served while fppd is hung', async ({ request }) => {
  const spec = async () => (await (await request.get('/api/openapi.json', { timeout: 20_000 })).json()).paths;
  const all = Object.keys(await spec());
  try {
    sh('kill -STOP $(pidof fppd)');
    const now = Object.keys(await spec());
    expect(now).toContain('/api/fppd/status');
    // Only what fppd itself would have added is missing.
    expect(now.filter((p) => !all.includes(p))).toEqual([]);
  } finally {
    sh('kill -CONT $(pidof fppd)');
  }
});

test('while one request collects the header icons of the plugins, the others get the last ones', async ({ request }) => {
  const CACHE = `${MEDIA}/tmp/plugin-header-indicators.json`;
  const icons = async () => (await request.get('/api/plugin/headerIndicators')).json();
  const last = [{ pluginName: 'fpp-tests-gone', icon: 'fa-star' }];
  const stale = (text: string) => { writeFile(CACHE, text); sh(`touch -d '1 hour ago' ${CACHE}`); };
  try {
    stale(JSON.stringify(last));
    // Another request is at it: it holds the lock until the file goes.
    sh(`touch /tmp/fpp-tests-hold; flock ${CACHE}.lock sh -c 'touch /tmp/fpp-tests-held; while [ -e /tmp/fpp-tests-hold ]; do sleep 0.1; done' > /dev/null 2>&1 &
      while [ ! -e /tmp/fpp-tests-held ]; do sleep 0.1; done`);
    expect(await icons()).toEqual(last);
    stale('[{"pluginName": "fpp-te');
    expect(await icons(), 'a file cut short').toEqual([]);
    stale(JSON.stringify(last));
    sh(`rm -f /tmp/fpp-tests-hold; flock ${CACHE}.lock true`);
    // The control: free to collect them, it finds that plugin gone.
    expect(await icons()).toEqual([]);
  } finally {
    sh(`rm -f /tmp/fpp-tests-hold /tmp/fpp-tests-held ${CACHE}`);
  }
});

test('a pluginInfo.json from GitHub that is a web page is said to be, with how it begins', async ({ request }) => {
  const raw = '/fpp-tests/x/master';
  const fake = new FakeHttps(['raw.githubusercontent.com']);
  const fetchInfo = async (file: string) => (await request.post('/api/plugin/fetchInfo', {
    data: { url: `https://raw.githubusercontent.com${raw}/${file}` }, timeout: 60_000 })).json();
  try {
    fake.start();
    fake.routes({
      [`${raw}/good.json`]: { json: { repoName: 'fpp-tests-x' } },
      [`${raw}/page.json`]: { body: `<!DOCTYPE html>${'y'.repeat(500)}` },
      [`${raw}/large.json`]: { body: JSON.stringify({ description: 'x'.repeat(1_100_000) }) },
    });
    expect(await fetchInfo('good.json'), 'the control').toEqual({ repoName: 'fpp-tests-x' });
    const page = await fetchInfo('page.json');
    expect(page.Message).toContain('was not valid JSON. First bytes: <!DOCTYPE html>yyy');
    expect(page.Message.length).toBeLessThan(400);
    for (const f of ['large.json', 'missing.json']) {
      expect(await fetchInfo(f), f).toEqual({ Status: 'Error', Message: `Failed to fetch pluginInfo.json from https://raw.githubusercontent.com${raw}/${f}` });
    }
  } finally {
    fake.stop();
  }
});

test('the background check leaves a plugin that is being checked by hand, and logs once that it is up to date again', async () => {
  const repo = new PluginRepo('fpp-tests-odd-sweep');
  const STATE = `${MEDIA}/cache/plugin_updates.json`;
  const LOG = `${MEDIA}/logs/fpp_plugin_manager.log`;
  const LOCK = `${MEDIA}/cache/plugin-fetch-${repo.name}.lock`;
  const check = () => sh('php /opt/fpp/scripts/plugin_update_check.php --force > /dev/null 2>&1');
  const updates = () => JSON.parse(readFile(STATE)).plugins[repo.name]?.updates;
  const logged = () => readFile(LOG).split('\n').filter((l) => l.includes(repo.name)).map((l) => l.replace(/^.*?\]\s*/, ''));
  try {
    const v1 = repo.init();
    sh(`touch ${LOG}; rm -f ${STATE}; git clone -q ${repo.url} ${repo.dir}`);
    repo.commit('v2', { 'v.txt': '2\n' });
    sh(`mkdir -p ${MEDIA}/cache; flock ${LOCK} php /opt/fpp/scripts/plugin_update_check.php --force > /dev/null 2>&1`);
    expect(updates(), 'it was fetched under the other check').toBeUndefined();
    check();
    expect(updates(), 'the control').toBe(true);
    // The author takes the commit back.
    sh(`cd ${repo.src} && git reset -q --hard ${v1} && git push -qf origin master`);
    check();
    check();
    expect(updates()).toBe(false);
    const said = logged();
    expect(said.filter((l) => l.includes('update available'))).toHaveLength(1);
    expect(said.filter((l) => l.includes('up to date')), 'a line every pass').toHaveLength(1);
  } finally {
    repo.remove();
    sh(`rm -f ${STATE}* ${LOCK}; sed -i '/${repo.name}/d' ${LOG}`);
  }
});
