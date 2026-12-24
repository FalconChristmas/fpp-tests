import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { nullSink, pw, startPipeWire, stopPipeWire } from './pw-live';

// The Audio Mixer's level meters, from sound to browser: POST
// /api/pipewire/audio/meters asks fppd which nodes to meter, fppd listens to
// them in PipeWire (a real one, pw-live.ts) and sends their levels over
// /fppdws.  What the mixer makes of them is in pw-mixer-dialog.spec.ts.

test.skip(!container, 'runs a PipeWire inside the run-web.sh container');

const TONE = '/tmp/fpp-tests-meter-tone.wav';
test.afterEach(async ({ request }) => {
  await request.post('/api/pipewire/audio/meters', { data: { nodes: [] } });
  inPlayer('sh', '-c', `pkill -x pw-cat; rm -f ${TONE}`);
  stopPipeWire();
});

// The levels messages the page has been sent, newest last.
const levels = (page: Page): Promise<Record<string, number>[]> => page.evaluate(() => (window as any).fppTestsLevels);

test('fppd sends the level of each node asked for, and stops when asked for none', async ({ page, request }) => {
  startPipeWire({ objects: [nullSink('fpp_group_yard'), nullSink('fpp_group_porch'), nullSink('fpp_group_shed')] });
  // Half scale, which is -9 dB: 85 on the 60 dB bar.
  pw(`python3 -c "import math,struct,wave; w=wave.open('${TONE}','wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000); ` +
    `w.writeframes(b''.join(struct.pack('<hh', *(2*[int(16384*math.sin(2*math.pi*440*i/48000))])) for i in range(48000*30)))"`);
  pw(`setsid nohup pw-cat -p --target fpp_group_yard ${TONE} > /dev/null 2>&1 < /dev/null &`);
  await page.goto('/');
  await page.evaluate(() => new Promise((opened, failed) => {
    const w = window as any;
    w.fppTestsLevels = [];
    const s = new WebSocket(`${location.origin.replace('http', 'ws')}/fppdws`);
    s.onmessage = (m) => { const l = JSON.parse(String(m.data)).data?.levels; if (l) w.fppTestsLevels.push(l); };
    s.onopen = opened;
    s.onerror = failed;
  }));
  const meter = async (...names: string[]) => {
    const r = await request.post('/api/pipewire/audio/meters', { data: { nodes: names.map((name) => ({ name, sink: true })), ttl: 20_000 } });
    expect(await r.json()).toEqual({ status: 'OK' });
  };
  await meter('fpp_group_yard', 'fpp_group_porch');
  await expect.poll(async () => (await levels(page)).at(-1)?.fpp_group_yard ?? 0, { timeout: 10_000 }).toBeGreaterThan(80);
  const last = (await levels(page)).at(-1)!;
  expect(last.fpp_group_yard).toBeLessThan(90);
  expect(last.fpp_group_porch, 'nothing plays there').toBe(0);
  expect(last).not.toHaveProperty('fpp_group_shed');

  // Closing the mixer asks for none: fppd stops listening, well before the 20 s are up.
  await meter();
  const heard = () => inPlayer('sh', '-c', `export PIPEWIRE_RUNTIME_DIR=/run/pipewire-fpp; pw-link -l | grep -A9 '^fpp_group_yard:monitor' | grep -c -- '|->' || true`).trim();
  await expect.poll(heard, { timeout: 10_000, message: 'fppd still listens to the group' }).toBe('0');
});
