import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, cleanupPipeWire, readFile, sinkNode, standInCommand, standInPwDump, writeFile } from './pw-helpers';
import { callPhp, cleanupAsound } from './fake-asound';

// Audio groups saved half made: a group just added has no members yet, and a
// member row just added has no card.  They must be passed over, and the
// finished ones beside them still handled.

test.skip(!container, 'reads group files and stand-in PipeWire commands inside the run-web.sh container');

const GROUPS = `${CONFIG}/pipewire-audio-groups.json`;
const BOOT = '/etc/pipewire/pipewire.conf.d/95-fpp-alsa-sink.conf';
test.afterEach(() => { cleanupPipeWire(); cleanupAsound(); });

test('they do not change which clock runs the graph, or what counts as dummy output', () => {
  const bare = { id: 9, name: 'New', enabled: true };
  const blank = { id: 8, name: 'Blank', enabled: true, members: [{ cardId: '' }] };
  const of = (cardId: string) => ({ id: 1, name: 'G', enabled: true, members: [{ cardId }] });
  writeFile(BOOT, 'context.properties = {\n    default.clock.rate = 88200\n}\n');
  expect(callPhp('SyncBootGraphClock', [bare, blank], '', false)).toBe(false);
  expect(callPhp('SyncBootGraphClock', [bare, blank, of('aes67_1')], '', false)).toBe(true);
  expect(readFile(BOOT)).toContain('default.clock.rate = 48000');

  expect(callPhp('GroupsAreDummyOnly', [bare, blank, of('Dummy')])).toBe(true);
  expect(callPhp('GroupsAreDummyOnly', [bare, blank, of('S3')])).toBe(false);
  // Nothing chosen at all is not a choice of dummy output.
  expect(callPhp('GroupsAreDummyOnly', [bare, blank])).toBe(false);
  expect(callPhp('GroupsAreDummyOnly', [])).toBe(false);
});

test('levels are restored to the members that have a card', () => {
  standInCommand('pactl', 'exit 0');
  callPhp('RestorePipeWireGroupVolumes', [{ id: 1, name: 'Yard', enabled: true, volume: 60,
    members: [{ cardId: '', volume: 5 }, { cardId: 'S3', volume: 45 }] }]);
  const log = readFile('/tmp/fpp-tests-pactl.log');
  expect(log).toContain('set-sink-volume fpp_group_yard 60%');
  expect(log).toContain('set-sink-volume fpp_fx_g1_s3 45%');
  expect(log).not.toMatch(/ 5%/);
});

test('calibration will not start on a group with no name, or with no groups to choose from', async ({ request }) => {
  const start = async () => (await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 0 } })).json();
  expect((await start()).status).not.toBe('OK');
  writeFile(GROUPS, '{"groups": ');
  expect((await start()).status).not.toBe('OK');
  writeFile(GROUPS, { groups: [{ id: 1, name: ' ', enabled: true, members: [] }] });
  expect((await start()).status).not.toBe('OK');
});

test('the routing matrix leaves out a mix bus that is off', async ({ request }) => {
  writeFile(GROUPS, { groups: [{ id: 1, name: 'Yard', enabled: true, members: [] }] });
  const bus = (id: number, enabled: boolean) => ({ id, name: `Bus ${id}`, enabled, members: [], outputs: [1] });
  writeFile(`${CONFIG}/pipewire-input-groups.json`, { inputGroups: [bus(1, false), bus(2, true)] });
  const { matrix } = await (await request.get('/api/pipewire/audio/routing')).json();
  expect(matrix.map((m: any) => m.inputGroupName)).toEqual(['Bus 2']);
});

test('an EQ change PipeWire refuses is not reported as made', async ({ request }) => {
  standInPwDump([sinkNode(40, 'fpp_fx_ig_1')]);
  writeFile(`${CONFIG}/pipewire-input-groups.json`, { inputGroups: [{ id: 1, name: 'Bus', enabled: true, channels: 2, members: [], effects: { eq: { enabled: true, bands: [{ freq: 100, gain: 0, q: 1 }] } } }] });
  const set = async (part: object) => (await request.post('/api/pipewire/audio/input-groups/eq/update', { data: { groupId: 1, band: 0, ...part } })).json();
  standInCommand('pw-cli', 'echo ok');
  expect((await set({ freq: 200 })).status).toBe('OK');
  standInCommand('pw-cli', 'echo "Error: \\"no such object\\""');
  for (const part of [{ freq: 300 }, { gain: 3 }, { q: 2 }]) expect((await set(part)).status, JSON.stringify(part)).not.toBe('OK');
});
