import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { StandIn, type Route } from './standin-http';

// /api/system/status?ip[]=... asks other systems for their status, for the
// MultiSync page, which repeats it while auto refresh is on.  Waiting for a
// slow one must cost the player next to no CPU.
//
// Regression: 700b5bb03 (fpp#3363).  The loop around curl_multi_exec() never
// waited, so PHP kept a CPU core busy until the slowest remote had answered or
// timed out.

test.skip(!container, 'runs a remote inside the run-web.sh container and reads its /proc');

// User + system CPU seconds of every PHP worker, ended children included.
const phpCpu = () => Number(inPlayer('python3', '-c', `
import glob, os
t = 0
for p in glob.glob('/proc/[0-9]*'):
    try:
        if not open(p + '/comm').read().startswith('php-fpm'): continue
        f = open(p + '/stat').read().rsplit(')', 1)[1].split()
        t += int(f[11]) + int(f[12]) + int(f[13]) + int(f[14])
    except OSError: pass
print(t / os.sysconf('SC_CLK_TCK'))
`));

const API = '/api/system/status';
const IDLE = Buffer.from('{"status_name":"idle"}').toString('base64');

for (const seconds of [0, 2.5]) {
  test(`a remote whose answer takes ${seconds} s costs the player next to no CPU${seconds ? '' : ' (the control)'}`, async ({ request }) => {
    // The pause comes after the last piece, before the connection closes, and
    // a reply without a length ends only there.
    const remote = new StandIn('slowstatus', '::1', 80, {
      [API]: { contentType: 'application/json', chunks: [IDLE], pause: seconds } });
    try {
      remote.start();
      const before = phpCpu();
      const t0 = performance.now();
      const r = await request.get(`${API}?type=FPP&ip[]=::1`, { timeout: 30_000 });
      const took = (performance.now() - t0) / 1000;
      const cpu = phpCpu() - before;
      expect((await r.json())['::1'].status_name).toBe('idle');
      console.log(`answer after ${seconds} s: the request took ${took.toFixed(2)} s and PHP used ${cpu.toFixed(2)} s of CPU`);
      expect(took).toBeGreaterThanOrEqual(seconds);
      expect(cpu, `CPU seconds PHP used in ${took.toFixed(2)} s`).toBeLessThan(0.5);
    } finally {
      remote.stop();
    }
  });
}

test('one poll gives each remote its own answer: playing, slow, locked and off (the control)', async ({ request }) => {
  test.setTimeout(120_000); // starts three containers
  const remotes = ([
    ['playing', { json: { status_name: 'playing', current_sequence: 'fpp-tests.fseq' } }],
    ['slow', { contentType: 'application/json', chunks: [IDLE], pause: 1 }],
    ['locked', { status: 401, json: {} }],
  ] as [string, Route][]).map(([name, answer]) => StandIn.sibling(`poll${name}`, { [API]: answer }));
  const OFF = '192.0.2.77';
  try {
    for (const s of remotes) s.start();
    const ips = [...remotes.map((s) => s.address), OFF];
    const t0 = performance.now();
    const r = await request.get(`${API}?type=FPP&${ips.map((ip) => `ip[]=${ip}`).join('&')}`, { timeout: 30_000 });
    console.log(`four remotes, the slowest 1 s: ${Math.round(performance.now() - t0)} ms`);
    const body = await r.json();
    expect(ips.map((ip) => body[ip]?.status_name)).toEqual(['playing', 'idle', 'password', 'unreachable']);
    expect(body[ips[0]].current_sequence).toBe('fpp-tests.fseq');
  } finally {
    for (const s of remotes) s.stop();
  }
});
