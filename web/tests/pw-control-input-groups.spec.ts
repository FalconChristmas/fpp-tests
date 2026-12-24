import { test, expect } from './fixtures';
import { container } from './container';
import { usesPipewireConfig } from './pw-config-files';
import { cleanupPipeWire, standInPwDump } from './pw-helpers';

// GET /api/pipewire/control/input-groups, and one of them by id.

test.skip(!container, "writes the run-web.sh container's PipeWire config");

const INPUT = 'pipewire-input-groups.json';
const write = usesPipewireConfig(INPUT);

test('the list has the groups, one is found by id, and an unknown id is a 404', async ({ request }) => {
  write(INPUT, { inputGroups: [{ id: 5, name: 'Mic', enabled: true }, { id: 6, name: 'Line' }] });
  const list = await (await request.get('/api/pipewire/control/input-groups')).json();
  expect(list.inputGroups.map((g: any) => g.id)).toEqual([5, 6]);

  const one = await (await request.get('/api/pipewire/control/input-groups/6')).json();
  expect(one.inputGroup).toMatchObject({ id: 6, name: 'Line' });

  const missing = await request.get('/api/pipewire/control/input-groups/99');
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toMatchObject({ status: 'ERROR', message: 'Input group 99 not found' });
});

test("a group's members are listed with their saved levels, and which of them are running", async ({ request }) => {
  write(INPUT, { inputGroups: [{ id: 5, name: 'Mic', enabled: true, channels: 2, members: [
    { type: 'capture', name: 'Desk Mic', cardId: 'S3', volume: 40, mute: true },
    { type: 'capture', name: 'Stage', cardId: 'S4' },
    { type: 'fppd_stream', sourceId: 'fppd_stream_2' }] }] });
  // PipeWire has the first member's loopback, whose halves are named for it.
  standInPwDump(['input.fpp_loopback_ig5_desk_mic', 'output.fpp_loopback_ig5_desk_mic', 'fpp_input_mic'].map((name, i) =>
    ({ id: 40 + i, type: 'PipeWire:Interface:Node', info: { props: { 'node.name': name } } })));
  try {
    const one = await (await request.get('/api/pipewire/control/input-groups/5')).json();
    expect(one.inputGroup.members).toMatchObject([
      { index: 0, type: 'capture', name: 'Desk Mic', configVolume: 40, configMute: true, running: true },
      { index: 1, type: 'capture', name: 'Stage', configVolume: 100, configMute: false, running: false },
      { index: 2, type: 'fppd_stream', sourceId: 'fppd_stream_2', name: 'Member 2', configVolume: 100, running: false }]);
  } finally {
    cleanupPipeWire();
  }
});
