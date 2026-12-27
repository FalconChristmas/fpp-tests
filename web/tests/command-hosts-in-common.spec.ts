import { test, expect } from './fixtures';

// A command for two MultiSync hosts: an argument's list says how many of them
// have each entry, and a host whose web UI is not on port 80 is asked on its
// own port.  (multisync-command-hosts.spec.ts: hosts with nothing in common.)

const INSTANT = '/api/configfile/instantCommand.json';
const A = '192.0.2.21', B = '192.0.2.22';
let saved: string | null = null;
test.beforeEach(async ({ request }) => {
  const r = await request.get(INSTANT);
  saved = r.ok() ? await r.text() : null;
});
test.afterEach(async ({ request }) => { await request.post(INSTANT, { data: Buffer.from(saved ?? '{}') }); });

test('a playlist both hosts have is told from one only the first has', async ({ page, request }) => {
  expect((await request.post(INSTANT, { data: Buffer.from(JSON.stringify({ command: 'Start Playlist', args: ['fpp-tests-both', 'false', 'false'],
    multisyncCommand: true, multisyncHosts: `${A},${B}` })) })).ok()).toBe(true);
  await page.route((u) => u.pathname === '/api/fppd/multiSyncSystems', (r) => r.fulfill({ json: { systems: [
    { address: A, hostname: 'fpp-tests-a', port: 80 }, { address: B, hostname: 'fpp-tests-b', port: 8080 }] } }));
  const asked = new Set<string>();
  await page.route((u) => u.pathname.startsWith('/proxy/192.0.2.'), (r) => {
    const host = decodeURIComponent(new URL(r.request().url()).pathname.split('/')[2]);
    asked.add(host);
    return r.fulfill({ json: host === A ? ['fpp-tests-both', 'fpp-tests-a-only'] : ['fpp-tests-both'] });
  });
  await page.goto('/index.php');
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  const list = page.locator('#commandEditorPopup #tblCommandEditor_arg_1');
  await expect(list.locator('option')).toHaveText(['fpp-tests-both (exists on 2/2 Hosts)', 'fpp-tests-a-only (exists on 1/2 Hosts)'], { timeout: 15_000 });
  await expect(list).toHaveValue('fpp-tests-both');
  expect([...asked].sort()).toEqual([A, `${B}:8080`]);
});

test("a preset for another host is offered from that host's presets, though its field is free text", async ({ page, request }) => {
  expect((await request.post(INSTANT, { data: Buffer.from(JSON.stringify({ command: 'Trigger Command Preset', args: ['fpp-tests-typed'],
    multisyncCommand: true, multisyncHosts: A })) })).ok()).toBe(true);
  await page.route((u) => u.pathname === '/api/fppd/multiSyncSystems', (r) => r.fulfill({ json: { systems: [] } }));
  await page.route((u) => u.pathname === `/proxy/${A}/api/commandPresets`, (r) => r.fulfill({ json: ['fpp-tests-remote-1', 'fpp-tests-remote-2'] }));
  await page.goto('/index.php');
  await page.locator('button', { hasText: 'Run FPP Command' }).click();
  const names = page.locator('#commandEditorPopup #tblCommandEditor_arg_1_list option');
  await expect.poll(() => names.evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value)), { timeout: 15_000 })
    .toEqual(['fpp-tests-remote-1', 'fpp-tests-remote-2']);
  await expect(page.locator('#commandEditorPopup #tblCommandEditor_arg_1')).toHaveValue('fpp-tests-typed');
});
