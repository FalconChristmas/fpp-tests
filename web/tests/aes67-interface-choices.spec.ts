import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The network interfaces offered for an AES67 stream (GET
// /api/pipewire/aes67/interfaces): not the ones FPP brings up itself for
// setup, nor a CAN bus, which carry no audio network.

test.skip(!container, 'adds network interfaces inside the run-web.sh container');
const ALL = ['fpptest0', 'tether9', 'SoftAp9', 'can9'];
test.afterEach(() => { for (const n of ALL) inPlayer('sh', '-c', `ip link del ${n} 2>/dev/null || true`); });

test('an ordinary interface is offered, and the hotspot, tether and CAN ones are not', async ({ request }) => {
  for (const n of ALL) inPlayer('ip', 'link', 'add', n, 'type', 'dummy');
  const names: string[] = JSON.stringify(await (await request.get('/api/pipewire/aes67/interfaces')).json()).match(/[\w.]+/g) ?? [];
  expect(names).toContain('fpptest0');
  expect(names).toContain('eth0');
  for (const n of ALL.slice(1)) expect(names).not.toContain(n);
});
