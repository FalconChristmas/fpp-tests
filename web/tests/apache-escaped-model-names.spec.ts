import { test, expect } from './fixtures';
import http from 'http';
import { container, frontdoor, inPlayer, playerAddress } from './container';
import { exists, putFile, readFile, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';

// A model or xLights model group name with '+' or '?' in it, escaped by the
// client (%2B, %3F), reaches fppd as that name: through Apache's /api/models
// rule, through /proxy/<private address>/api/..., and on a player whose
// deployed site upgrade 168 has refreshed.  fppd's 404 for an unknown model
// names the model it was asked for, so the answer shows what arrived.
//
// Regression: 8cfd748ca (fpp, apache).  mod_rewrite matches the decoded path,
// so the rule handed fppd '+' for %2B, which fppd reads as a space, and cut
// the path at a decoded %3F: a group named "a+b" could not be read, so
// Display Testing could not test it.  The rules now pass the path from the
// request line as the client escaped it.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const SITE = '/etc/apache2/sites-enabled/000-default.conf';
const SHIPPED = '/opt/fpp/etc/apache2.site';

// The raw path, sent as written (the request API would re-encode it).
function get(path: string): Promise<{ status: number; body: string }> {
  const base = test.info().project.use.baseURL!;
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    http.get({ host: u.hostname, port: u.port || 80, path, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    }).on('error', reject);
  });
}

// The model name fppd was asked for, from its 404.
async function arrived(path: string): Promise<string> {
  const r = await get(path);
  const m = /^Model not found: (.*)$/.exec(r.body.trim());
  return m ? m[1] : `HTTP ${r.status}: ${r.body.slice(0, 120)}`;
}

const NAME = 'fpp-tests-a';

test('escaped + and ? in a model name reach fppd, directly and through /proxy/', async () => {
  const { ip } = playerAddress();
  for (const prefix of ['', `/proxy/${ip}`]) {
    expect(await arrived(`${prefix}/api/models/${NAME}%2Bb/channels`), `${prefix || 'direct'}: %2B`).toBe(`${NAME}+b`);
    expect(await arrived(`${prefix}/api/models/${NAME}%3Fb/channels`), `${prefix || 'direct'}: %3F`).toBe(`${NAME}?b`);
    // A '+' sent unescaped still means a space, as it always did.
    expect(await arrived(`${prefix}/api/models/${NAME}+b/channels`), `${prefix || 'direct'}: +`).toBe(`${NAME} b`);
    // A query string still reaches fppd as one.
    const r = await get(`${prefix}/api/models?simple=true`);
    expect(r.status, `${prefix || 'direct'}: ?simple=true`).toBe(200);
    expect(Array.isArray(JSON.parse(r.body)), r.body).toBe(true);
  }
});

test('upgrade 168 brings a stale Apache site up to the shipped one', async () => {
  test.skip(frontdoor, "Apache's own site config: the front door reads the tree's");
  // The stale site is the shipped one without the raw-path rules.  The step
  // asks for a reboot rather than reloading Apache (its own output may be
  // streaming through Apache), so the test reloads Apache by hand, as the
  // reboot would.
  const restoreSettings = snapshotSettings();
  const had = exists(SITE);
  const saved = had ? readFile(SITE) : '';
  const shipped = readFile(SHIPPED);
  const stale = shipped.split('\n')
    .filter((l) => !/^\s*RewriteCond %\{THE_REQUEST\}/.test(l) && !/\[P,(L,)?NE\]/.test(l)).join('\n');
  const path = `/api/models/${NAME}%2Bb/channels`;
  try {
    // The control: the stale site gives fppd the decoded name.
    expect(stale).not.toBe(shipped);
    putFile(SITE, stale);
    inPlayer('apache2ctl', 'graceful');
    await expect.poll(() => arrived(path), { timeout: 10_000 }).toBe(`${NAME} b`);

    setSettingInFile('rebootFlag', '0');
    const out = inPlayer('sh', '-c', 'bash /opt/fpp/upgrade/168/upgrade.sh 2>&1; echo rc=$?');
    expect(out).toContain('rc=0');
    expect(readFile(SITE), 'the deployed site is not the shipped one').toBe(shipped);
    expect(settingInFile('rebootFlag'), 'the step did not ask for a reboot').toBe('1');
    expect(inPlayer('sh', '-c', 'apache2ctl -t 2>&1; echo rc=$?')).toContain('rc=0');
    inPlayer('apache2ctl', 'graceful');
    await expect.poll(() => arrived(path), { timeout: 10_000 }).toBe(`${NAME}+b`);
  } finally {
    restoreSettings();
    if (had) putFile(SITE, saved);
    inPlayer('apache2ctl', 'graceful');
    await expect.poll(async () => (await get('/api/fppd/version')).status, { timeout: 10_000 }).toBe(200);
  }
});
