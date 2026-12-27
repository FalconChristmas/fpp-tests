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
