import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, commandLog, standInCommand, writeFile } from './pw-helpers';
import { usesPipewireConfig } from './pw-config-files';

// The live controls of the PipeWire pages when there is nothing to act on or
// PipeWire turns them down (www/api/controllers/pipewire.php): the equalizer
// and delay sliders, a preview, a preset, a stream's level.  Each has to say
// so -- the page shows the answer beside the slider.

test.skip(!container, 'stands in for PipeWire tools inside the run-web.sh container');
usesPipewireConfig('pipewire-audio-groups.json', 'pipewire-input-groups.json');
test.afterEach(cleanupPipeWire);

// What pw-cli lists with the member's filter running, then how it answers set-param.
const running = (answer: string) => standInCommand('pw-cli', `if [ "$1" = list-objects ]; then
  printf '\\tid 76, type PipeWire:Interface:Node/3\\n \\t\\tnode.name = "other"\\n\\tid 77, type PipeWire:Interface:Node/3\\n \\t\\tnode.name = "fpp_fx_g1_s3"\\n'
  exit 0
fi
${answer}`);
const EQ = { groupId: 1, cardId: 'S3', channels: 2, bands: [{ freq: 100, gain: 3, q: 1 }] };
const DELAY = { groupId: 1, cardId: 'S3', channels: 2, delayMs: 12.5 };

test('the equalizer and delay reach the running filter, and a refusal by PipeWire is an error', async ({ request }) => {
  const post = async (path: string, data: object) => { const r = await request.post(`/api/pipewire/audio/${path}`, { data }); return { http: r.status(), ...(await r.json()) }; };
  expect(await post('eq/update', { ...EQ, cardId: '' })).toMatchObject({ http: 400, status: 'ERROR' });
  expect(await post('eq/update', { ...EQ, bands: [] })).toMatchObject({ http: 400, status: 'ERROR' });
  expect(await post('delay/update', { groupId: 1, delayMs: 5 })).toMatchObject({ http: 400, message: 'Missing cardId' });

  standInCommand('pw-cli', 'exit 0');
  expect(await post('eq/update', EQ)).toMatchObject({ http: 200, status: 'NOT_RUNNING' });
  expect(await post('delay/update', DELAY)).toMatchObject({ http: 200, status: 'NOT_RUNNING' });

  running('exit 0');
  expect((await post('eq/update', EQ)).status).toBe('OK');
  expect((await post('delay/update', DELAY)).status).toBe('OK');
  const [eq, delay] = commandLog('pw-cli').filter((l) => l.includes('set-param 77 '));
  expect(eq).toContain('"eq_r_0:Gain" 3');
  expect(delay).toContain('"delay_l:Delay (s)" 0.0125');

  running('echo "Error: no such node"; exit 1');
  for (const [path, data] of [['eq/update', EQ], ['delay/update', DELAY]] as const) {
    expect(await post(path, data), path).toMatchObject({ status: 'ERROR', message: 'pw-cli set-param failed', output: 'Error: no such node' });
  }
});

test('a preview, preset or level asked for without saying which is refused', async ({ request }) => {
  for (const node of ['', '?node=', '?node=a;reboot', '?node=a%20b']) {
    const r = await request.get(`/api/pipewire/audio/preview${node}`);
    expect(r.status(), node).toBe(400);
    expect(await r.json()).toEqual({ status: 'ERROR', message: 'Invalid or missing node name' });
  }
  const load = await request.post('/api/pipewire/audio/routing/presets/load', { data: {} });
  expect(load.status()).toBe(400);
  for (const data of [{}, { slot: 2 }, { volume: 50 }]) {
    expect(await (await request.post('/api/pipewire/audio/stream/volume', { data })).json()).toEqual({ status: 'error', message: 'Missing slot or volume' });
  }
});

test('a preset cannot be loaded once the groups it was for are gone', async ({ request }) => {
  writeFile(`${CONFIG}/pipewire-input-groups.json`, { inputGroups: [{ id: 1, name: 'Main', enabled: true, members: [], outputs: [1], routing: { 1: { volume: 40 } } }] });
  expect((await (await request.post('/api/pipewire/audio/routing/presets', { data: { name: 'fpp-tests' } })).json()).status).toBe('OK');
  inPlayer('rm', '-f', `${CONFIG}/pipewire-input-groups.json`);
  const got = await (await request.post('/api/pipewire/audio/routing/presets/load', { data: { name: 'fpp-tests' } })).json();
  expect(got).toEqual({ status: 'error', message: 'No input groups configured' });
  expect((await request.delete('/api/pipewire/audio/routing/presets/fpp-tests')).ok()).toBe(true);
});
