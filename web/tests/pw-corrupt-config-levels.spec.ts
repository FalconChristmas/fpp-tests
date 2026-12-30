import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, readFile, sinkNode, standInCommand, standInPwDump, writeFile } from './pw-helpers';
import { settingInFile, setSettingInFile } from './settings-file';

// A PipeWire groups file cut short (a card pulled mid-write, a hand edit) can
// still be mended by hand, as long as nothing writes over it: every level,
// mute, route and preset is a read-modify-write of the whole file
// (www/api/controllers/pipewire.php pw_update_json_file), and one that took
// the unreadable file for an empty one would save an empty one.

test.skip(!container, "writes the run-web.sh container's PipeWire config");

const INPUT = `${CONFIG}/pipewire-input-groups.json`, OUTPUT = `${CONFIG}/pipewire-audio-groups.json`;
const PRESETS = `${CONFIG}/routing-presets`;
const GROUPS = JSON.stringify({ groups: [{ id: 1, name: 'Out', channels: 2, enabled: true, members: [{ cardId: 'Card0' }] }] });
const BUSES = JSON.stringify({ inputGroups: [{ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1],
  routing: { 1: { volume: 70, mute: false } }, members: [{ type: 'capture', name: 'Mic' }] }] });
const cut = (s: string) => s.slice(0, -9);
const PRESET = { name: 'Show', routing: [{ inputGroupId: 1, outputs: [1], routing: { 1: { volume: 30, mute: false } } }] };

const KEYS = ['MediaBackend', 'AudioBackend'];
let saved: (string | undefined)[] = [];
test.beforeEach(() => {
  saved = KEYS.map(settingInFile);
  for (const k of KEYS) setSettingInFile(k, 'pipewire');
  standInPwDump([sinkNode(40, 'fpp_group_out')]);
  standInCommand('pactl', 'exit 0\n');
  writeFile(`${PRESETS}/Show.json`, PRESET);
});
test.afterEach(() => {
  inPlayer('rm', '-rf', PRESETS);
  cleanupPipeWire();
  KEYS.forEach((k, i) => setSettingInFile(k, saved[i]));
});

const post = async (request: APIRequestContext, path: string, data: unknown) => {
  const r = await request.post(`/api/pipewire/${path}`, { data });
  return { status: r.status(), ...(await r.json()) };
};

// Everything that writes a level or a route into one of the two files.
const WRITES: [string, unknown][] = [
  ['audio/group/volume', { sink: 'fpp_group_out', volume: 40 }],
  ['audio/input-group/volume', { groupId: 1, volume: 40 }],
  ['audio/input-groups/volume', { groupId: 1, memberIndex: 0, volume: 40 }],
  ['audio/input-groups/effects', { groupId: 1, effects: {} }],
  ['audio/input-groups/eq/update', { groupId: 1, band: 0, gain: 3 }],
  ['audio/routing', { routes: [{ inputGroupId: 1, outputGroupId: 1, connected: true, volume: 40 }] }],
  ['audio/routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40 }],
  ['audio/routing/presets/load', { name: 'Show' }],
  ['audio/routing/presets/live-apply', { name: 'Show' }],
  ['control/groups/1/volume', { volume: 40 }],
  ['control/groups/1/mute', { mute: true }],
  ['control/groups/1/members/Card0/volume', { volume: 40 }],
  ['control/groups/1/members/Card0/mute', { mute: true }],
  ['control/input-groups/1/members/0/volume', { volume: 40 }],
  ['control/input-groups/1/members/0/mute', { mute: true }],
  ['control/routing/1/1/volume', { volume: 40 }],
  ['control/routing/1/1/mute', { mute: true }],
];

for (const [what, file, good] of [['input', INPUT, BUSES], ['output', OUTPUT, GROUPS]] as const) {
  test(`no level, route or preset writes over an ${what} groups file that does not parse`, async ({ request }) => {
    writeFile(INPUT, BUSES);
    writeFile(OUTPUT, GROUPS);
    // The control: with the file whole, these do write to it.
    for (const [path, data] of WRITES) await post(request, path, data);
    expect(JSON.parse(readFile(file)), 'nothing here writes this file').not.toEqual(JSON.parse(good));

    writeFile(file, cut(good));
    for (const [path, data] of WRITES) {
      await post(request, path, data);
      expect(readFile(file), `after ${path}`).toBe(cut(good));
    }
    // What reads the file still answers, so the pages open.
    for (const path of ['audio/groups', 'audio/input-groups', 'audio/node-states', 'audio/targets', 'control/status',
      'control/groups', 'control/input-groups']) {
      const r = await request.get(`/api/pipewire/${path}`);
      expect(r.status(), path).toBe(200);
      await r.json();
    }
  });
}

test('an input groups file that does not parse is an error to the bus fader, the routes and the presets', async ({ request }) => {
  writeFile(OUTPUT, GROUPS);
  writeFile(INPUT, cut(BUSES));
  expect(await post(request, 'audio/input-group/volume', { groupId: 1, volume: 40 }))
    .toEqual({ status: 'error', message: 'Invalid input groups config' });
  for (const path of ['load', 'live-apply']) {
    expect(await post(request, `audio/routing/presets/${path}`, { name: 'Show' }), path)
      .toMatchObject({ status: 'error', message: 'Invalid preset or config data' });
  }
});

test.describe('is not answered as saved', () => {
  // Regression: db966e6ff, all but the control.
  test.beforeEach(() => {
    writeFile(OUTPUT, GROUPS);
    writeFile(INPUT, BUSES);
  });

  test('a route level, when the file can be read (the control)', async ({ request }) => {
    expect((await post(request, 'audio/routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40 })).message).toMatch(/^Volume saved/);
    expect(JSON.parse(readFile(INPUT)).inputGroups[0].routing['1'].volume).toBe(40);
  });

  test('a route level that a file that does not parse kept from being saved', async ({ request }) => {
    writeFile(INPUT, cut(BUSES));
    const r = await post(request, 'audio/routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40 });
    expect(r.message).not.toMatch(/^Volume saved/);
  });

  for (const [what, bytes] of [['filled with NULs', 200], ['left empty', 0]] as const) {
    test(`a group level kept from being saved by a file a power cut ${what}`, async ({ request }) => {
      inPlayer('sh', '-c', `head -c ${bytes} /dev/zero > ${OUTPUT}`);
      expect(await post(request, 'audio/group/volume', { sink: 'fpp_group_out', volume: 40 })).toMatchObject({ saved: false });
    });
  }

  test('a group level that a file that does not parse kept from being saved', async ({ request }) => {
    writeFile(OUTPUT, cut(GROUPS));
    expect(await post(request, 'audio/group/volume', { sink: 'fpp_group_out', volume: 40 })).toMatchObject({ saved: false });
  });
});

test('a preset saved while the input groups cannot be read does not empty the one of that name', async ({ request }) => {
  // Regression: db966e6ff.
  writeFile(OUTPUT, GROUPS);
  writeFile(INPUT, cut(BUSES));
  expect(await post(request, 'audio/routing/presets', { name: 'Show' })).toMatchObject({ status: 'error' });
  expect(JSON.parse(readFile(`${PRESETS}/Show.json`)).routing).toEqual(PRESET.routing);
});
