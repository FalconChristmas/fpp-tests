import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, readFile, sinkNode, standInPwDump, writeFile } from './pw-helpers';

// VBAN streams: what the page says of each one (GET /api/pipewire/vban/status)
// and what an instance file the page did not write -- a restored backup, a
// hand edit -- turns into.  Saving and applying what the page sends is
// pw-vban.spec.ts.

test.skip(!container, "writes the run-web.sh container's PipeWire config");
test.describe.configure({ timeout: 120_000 });

const FILE = `${CONFIG}/pipewire-vban-instances.json`;
const CONF = '/etc/pipewire/pipewire.conf.d/94-fpp-vban.conf';
test.afterEach(cleanupPipeWire);

const status = async (request: APIRequestContext) => (await request.get('/api/pipewire/vban/status')).json();
async function apply(request: APIRequestContext) {
  const r = await request.post('/api/pipewire/vban/apply', { timeout: 120_000 });
  expect(r.ok(), await r.text()).toBe(true);
  return (await r.json()).message;
}

test('each stream is running, switched off, waiting for a sender, or not started', async ({ request }) => {
  writeFile(FILE, { instances: [
    { id: 1, name: 'Desk', mode: 'both', destIP: '192.0.2.10', enabled: true },
    { id: 2, name: 'Off', mode: 'receive', enabled: false },
    { id: 3, name: 'Booth', mode: 'receive', enabled: true },
  ] });
  standInPwDump([
    { id: 1, type: 'PipeWire:Interface:Core' },
    { id: 2, type: 'PipeWire:Interface:Node', info: { props: {} } },
    { ...sinkNode(3, 'vban_desk_recv'), info: { state: 'running', props: { 'node.name': 'vban_desk_recv' } } },
  ]);
  const got = await status(request);
  expect(got.active).toBe(true);
  const said = got.instances.map((i: any) => [i.name, ...i.directions.map((d: any) => `${d.direction} ${d.present ? d.state : d.detail}`)]);
  expect(said).toEqual([
    ['Desk', 'recv running', 'send Sender not started - check the PipeWire conf was applied'],
    ['Off', 'recv Instance is disabled'],
    ['Booth', 'recv Waiting for a matching VBAN stream to arrive'],
  ]);

  standInPwDump([]);
  expect((await status(request)).active).toBe(false);
  // A file that is not a list of streams is no streams, not an error page.
  writeFile(FILE, '{"instances": [');
  expect(await status(request)).toEqual({ active: false, instances: [] });
});

test('an instance file the page did not write is checked again before PipeWire is given it', async ({ request }) => {
  writeFile(FILE, { instances: [
    { id: 1, name: 'Any', mode: 'receive', enabled: true, sourceIP: ' ', port: 6980, interface: 'eth0', streamName: 'A' },
    // Written unquoted: neither may reach the conf.
    { id: 2, name: 'Bad Source', mode: 'receive', enabled: true, sourceIP: '1.2.3.4 } evil = {', port: 6981 },
    { id: 3, name: 'Out', mode: 'send', enabled: true, destIP: '192.0.2.10', port: 6990, interface: 'eth0', format: 'S16LE } evil = {' },
  ] });
  await apply(request);
  await settleAfterApply(request);
  const conf = readFile(CONF);
  expect(conf).not.toContain('evil');
  expect(conf).not.toContain('6981');
  const [recv, send] = ['vban-recv', 'vban-send'].map((m) => conf.split(`name = libpipewire-module-${m}`)[1].split('name = libpipewire-module')[0]);
  expect(recv).toContain('source.ip = 0.0.0.0\n');
  expect(recv).toContain('local.ifname = "eth0"');
  expect(send).toContain('local.ifname = "eth0"');
  expect(send).toMatch(/audio\.format = "?S16LE"?\n/);

  // The same again changes nothing, so it does not cut the sound to restart PipeWire.
  expect(await apply(request)).toBe('VBAN configuration unchanged');
  expect(readFile(CONF)).toBe(conf);
});

test('with no stream saved and none loaded, Apply restarts nothing', async ({ request }) => {
  expect(await apply(request)).toBe('No VBAN streams configured');
});
