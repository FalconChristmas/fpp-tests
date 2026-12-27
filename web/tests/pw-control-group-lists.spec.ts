import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, cleanupPipeWire, readFile, writeFile } from './pw-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';
import { usesPipewireConfig } from './pw-config-files';

// What a home-automation system reads first from the PipeWire control API:
// which output groups there are, one by its id, and how many of each kind are
// on (www/api/controllers/pipewire_control.php).  Setting them is
// pw-control-setters.spec.ts's.

test.skip(!container, 'writes group files inside the run-web.sh container');
usesPipewireConfig('pipewire-audio-groups.json', 'pipewire-input-groups.json');

const OUT = `${CONFIG}/pipewire-audio-groups.json`, IN = `${CONFIG}/pipewire-input-groups.json`;
const GROUPS = { groups: [
  { id: 1, name: 'Yard', enabled: true, volume: 70, mute: false, members: [{ cardId: 'S3', volume: 55 }] },
  { id: 2, name: 'Porch', enabled: false },
  { id: 3, name: 'New', enabled: true, members: [{ name: 'no card picked yet' }] },
] };

let restore: () => void;
test.beforeEach(() => {
  restore = snapshotSettings();
  for (const k of ['MediaBackend', 'AudioBackend']) setSettingInFile(k, 'pipewire');
});
test.afterEach(() => {
  restore();
  cleanupPipeWire();
});

test('the groups are listed and counted, half-filled-in ones too, and an id that is no group is a 404', async ({ request }) => {
  writeFile(OUT, GROUPS);
  writeFile(IN, { inputGroups: [{ id: 1, name: 'Main', enabled: true, members: [], outputs: [1] }, { id: 2, name: 'Spare', enabled: false }, { id: 3, name: 'Old' }] });
  const get = async (path: string) => { const r = await request.get(`/api/pipewire/control/${path}`); return { status: r.status(), json: await r.json() }; };

  const list = (await get('groups')).json;
  expect(list.groups.map((g: any) => [g.id, g.name, g.enabled])).toEqual([[1, 'Yard', true], [2, 'Porch', false], [3, 'New', true]]);
  // Nothing is running, so the level is the saved one, and says so.
  expect(list.groups[0]).toMatchObject({ configVolume: 70, running: false, volumeSource: 'config', members: [{ cardId: 'S3', configVolume: 55 }] });
  // One group is the same as its row in the list.
  expect((await get('groups/1')).json.group).toEqual(list.groups[0]);
  expect(await get('groups/9')).toEqual({ status: 404, json: { status: 'ERROR', message: 'Output group 9 not found' } });
  expect((await get('status')).json).toMatchObject({ backend: 'pipewire', outputGroupCount: 3, outputGroupsEnabled: 2, inputGroupCount: 3, inputGroupsEnabled: 1 });

  // The fader targets, for a command: a group with no members yet, by itself.
  const targets = await (await request.get('/api/pipewire/audio/targets')).json();
  expect(Object.keys(targets).filter((k) => k.startsWith('sink:')).sort()).toEqual(['sink:fpp_fx_g1_s3', 'sink:fpp_group_new', 'sink:fpp_group_porch', 'sink:fpp_group_yard']);
  expect((await request.get('/api/pipewire/audio/node-states')).ok()).toBe(true);
});

test("a group or member that is not there is not muted or set, and the file is as it was", async ({ request }) => {
  writeFile(OUT, GROUPS);
  const before = readFile(OUT);
  for (const path of ['groups/9/mute', 'groups/9/volume', 'groups/2/members/S3/mute', 'groups/1/members/Nope/mute', 'groups/1/members/Nope/volume', 'groups/2/members/S3/volume']) {
    const r = await request.post(`/api/pipewire/control/${path}`, { data: { volume: 20, mute: true } });
    expect(r.status(), path).toBe(404);
    expect((await r.json()).status, path).toBe('ERROR');
  }
  expect(readFile(OUT)).toBe(before);
});

test('group files that do not parse are no groups, not an error page', async ({ request }) => {
  for (const f of [OUT, IN]) writeFile(f, '{"groups": [');
  expect((await (await request.get('/api/pipewire/control/status')).json())).toMatchObject({ status: 'OK', outputGroupCount: 0, inputGroupCount: 0 });
  expect((await (await request.get('/api/pipewire/control/groups')).json()).groups).toEqual([]);
});
