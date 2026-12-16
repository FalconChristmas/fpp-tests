import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, exists, readFile, writeFile } from './pw-helpers';
import { realSystemctl, standInSystemctl } from './pw-systemctl';
import { listen, nullSink, sinkMuted, sinkVolume, startPipeWire, stopPipeWire } from './pw-live';
import { settingInFile, setSettingInFile } from './settings-file';

// Regression: d7f9d1f07, ba941fc1b, 2c914d571, 1c6997e61 (#3268, "PipeWire
// outputs keep disappearing").  "Trigger Multiple Command Presets" runs
// several targeted Volume Set commands at once, and each reaches POST
// /api/system/volume as its own request.  Every one read
// pipewire-audio-groups.json, changed its level and wrote the whole file
// back, unlocked: they lost each other's updates, and a shorter write over a
// longer one left the tail behind (`}}`), so the file no longer parsed, the
// page showed no groups, and Apply deleted the groups' conf. The same went
// for /api/pipewire/control/* (Home Assistant and the like), Volume Adjust
// (which read the level, then set it), and a mute toggle (which decided from
// its own earlier read).  The saves now re-read the file under a lock
// (www/api/controllers/pipewire.php pw_update_json_file), an adjust holds its
// own lock from read to set, a toggle is decided inside the lock, and Apply
// leaves the conf alone when the file does not parse.
//
// The race tests send many overlapping requests, in waves where the last
// value has to be known, so a race fails every run rather than now and then.

test.skip(!container, 'runs a PipeWire inside the run-web.sh container');

const OUTPUT = `${CONFIG}/pipewire-audio-groups.json`, INPUT = `${CONFIG}/pipewire-input-groups.json`;
const AUDIO_CONF = '/etc/pipewire/pipewire.conf.d/97-fpp-audio-groups.conf';
const INPUT_CONF = '/etc/pipewire/pipewire.conf.d/96-fpp-input-groups.conf';
const C = '/api/pipewire/control';
const N = 8; // groups, each with a sink of its own
const sink = (i: number) => `fpp_group_g${i}`;
const parsed = (path: string) => {
  const text = readFile(path);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} no longer parses; it ends ${JSON.stringify(text.slice(-40))}`);
  }
};

const keys = ['MediaBackend', 'AudioBackend'];
let saved: (string | undefined)[] = [];
test.beforeEach(() => {
  saved = keys.map(settingInFile);
  for (const k of keys) setSettingInFile(k, 'pipewire');
});
test.afterEach(() => {
  keys.forEach((k, i) => setSettingInFile(k, saved[i] ?? (k === 'MediaBackend' ? 'pipewire-simple' : undefined)));
  stopPipeWire();
  cleanupPipeWire();
});

function seedGroups() {
  const groups = [];
  for (let i = 1; i <= N; i++) {
    // Names of differing lengths, so the file's length moves with each save
    // and an unlocked shorter write leaves a tail.
    groups.push({ id: i, name: `G${i}`, enabled: true, channels: 2, volume: 50, mute: false,
      members: [{ cardId: `Card${i}`, volume: 50, note: 'x'.repeat(i * 13) }] });
  }
  writeFile(OUTPUT, { groups });
  const objects = [];
  for (let i = 1; i <= N; i++) objects.push(nullSink(sink(i)));
  startPipeWire({ objects });
  for (let i = 1; i <= N; i++) listen(sink(i));
}

async function ok(request: APIRequestContext, url: string, data: unknown) {
  const r = await request.post(url, { data });
  expect(r.status(), `${url} ${JSON.stringify(data)}: ${await r.text()}`).toBe(200);
  return r.json();
}

test('Volume Sets to different groups at once all land, and the file still parses', async ({ request }) => {
  // The setter reads and writes the file just after its pactl call, so the
  // window is short: many groups at once, and a file big enough that each
  // read-and-write takes a while, make it overlap on every run.
  const M = 40, WAVES = 5;
  const groups = [];
  for (let i = 1; i <= M; i++) {
    groups.push({ id: i, name: `G${i}`, enabled: true, channels: 2, volume: 50,
      members: [{ cardId: `Card${i}`, volume: 50, note: 'x'.repeat(1500 + i * 13) }] });
  }
  writeFile(OUTPUT, { groups });
  startPipeWire({ objects: Array.from({ length: M }, (_, k) => nullSink(sink(k + 1))) });
  const checked = [1, M / 2, M];
  for (const i of checked) listen(sink(i));
  const level = (i: number, w: number) => (i * 7 + w * 11) % 101;
  // Each wave sets every group at once; a wave finishes before the next, so
  // each group's last level is known.
  for (let w = 0; w < WAVES; w++) {
    await Promise.all(Array.from({ length: M }, (_, k) =>
      ok(request, '/api/system/volume', { target: `sink:${sink(k + 1)}`, volume: level(k + 1, w) })));
  }
  const saved = parsed(OUTPUT).groups;
  expect(saved.map((g: any) => g.volume), 'a group kept an older level')
    .toEqual(Array.from({ length: M }, (_, k) => level(k + 1, WAVES - 1)));
  // Nothing else in the file was lost along the way.
  expect(saved.map((g: any) => g.members[0].note.length)).toEqual(Array.from({ length: M }, (_, k) => 1500 + (k + 1) * 13));
  for (const i of checked) expect(sinkVolume(sink(i)), sink(i)).toBe(level(i, WAVES - 1));
});

test('Volume Adjusts sent at once to one group all count', async ({ request }) => {
  seedGroups();
  const STEPS = 30;
  await Promise.all(Array.from({ length: STEPS }, () => ok(request, '/api/system/volume', { target: `sink:${sink(1)}`, adjust: 1 })));
  expect(parsed(OUTPUT).groups[0].volume, 'adjusts read the same level and a step was lost').toBe(50 + STEPS);
  expect(sinkVolume(sink(1))).toBe(50 + STEPS);
});

test('control API volume and mute saves to different groups at once all land', async ({ request }) => {
  seedGroups();
  const ROUNDS = 15;
  await Promise.all(Array.from({ length: N }, async (_, k) => {
    const i = k + 1;
    for (let r = 0; r < ROUNDS; r++) {
      await ok(request, `${C}/groups/${i}/volume`, { volume: (i * 5 + r) % 151 });
      await ok(request, `${C}/groups/${i}/members/Card${i}/volume`, { volume: (i * 3 + r) % 151 });
      await ok(request, `${C}/groups/${i}/mute`, { mute: r % 2 === 0 });
    }
  }));
  const groups = parsed(OUTPUT).groups;
  for (let i = 1; i <= N; i++) {
    expect(groups[i - 1], `group ${i}`).toMatchObject({
      volume: (i * 5 + ROUNDS - 1) % 151, mute: (ROUNDS - 1) % 2 === 0,
      members: [{ cardId: `Card${i}`, volume: (i * 3 + ROUNDS - 1) % 151, note: 'x'.repeat(i * 13) }],
    });
  }
});

test('mute toggles sent at once take turns: an even number leaves the mute where it was', async ({ request }) => {
  seedGroups();
  writeFile(INPUT, { inputGroups: [{ id: 1, name: 'Mix', members: [{ type: 'fppd_stream', volume: 80, mute: false }],
    outputs: [1], routing: { '1': { volume: 70, mute: false } } }] });
  const TOGGLES = 24;
  // One target at a time: each toggle sets the mute live while it holds the
  // file's lock, so all four at once could queue a waiter past the lock's
  // 5 s and let it save unlocked on a busy host.
  const answers: any[] = [];
  for (const url of [`${C}/groups/1/mute`, `${C}/groups/2/members/Card2/mute`,
    `${C}/input-groups/1/members/0/mute`, `${C}/routing/1/1/mute`]) {
    answers.push(...await Promise.all(Array.from({ length: TOGGLES }, () => ok(request, url, { toggle: true }))));
  }
  // Each toggle flipped what the one before it left: half say muted.
  expect(answers.filter((a: any) => a.mute === true).length).toBe(answers.length / 2);
  const groups = parsed(OUTPUT).groups, ig = parsed(INPUT).inputGroups[0];
  expect(groups[0].mute, 'the group').toBe(false);
  expect(groups[1].members[0].mute, 'the member card').toBe(false);
  expect(ig.members[0].mute, 'the input member').toBe(false);
  expect(ig.routing['1'].mute, 'the routing path').toBe(false);
  // The running graph ended where the file did.
  expect(sinkMuted(sink(1))).toBe(false);
});

test.describe('Apply with a groups file that does not parse', () => {
  test.beforeEach(() => standInSystemctl());
  test.afterEach(async ({ request }) => {
    realSystemctl();
    await settleAfterApply(request);
  });

  for (const [what, file, conf, url, name] of [
    ['output', OUTPUT, AUDIO_CONF, '/api/pipewire/audio/groups/apply', 'pipewire-audio-groups.json'],
    ['input', INPUT, INPUT_CONF, '/api/pipewire/audio/input-groups/apply', 'pipewire-input-groups.json'],
  ] as const) {
    test(`${what} groups: refused, and the conf the groups were running on is kept`, async ({ request }) => {
      const torn = what === 'output' ? '{"groups":[{"id":1,"name":"G1"}]}}' : '{"inputGroups":[{"id":1}]}}';
      writeFile(file, torn);
      writeFile(conf, '# fpp-tests: the conf the groups were running on\n');
      const r = await request.post(url, { timeout: 120_000 });
      expect(exists(conf), 'Apply deleted the conf').toBe(true);
      expect(r.status(), await r.text()).toBe(500);
      expect(await r.json()).toEqual({ status: 'ERROR',
        message: `${name} is not valid JSON; the current PipeWire configuration was left in place. Re-save the ${what === 'output' ? 'audio' : 'input'} groups to fix it.` });
      expect(readFile(file), 'the file was changed').toBe(torn);
    });
  }

  test('an empty file still clears the groups, as before', async ({ request }) => {
    writeFile(OUTPUT, '');
    writeFile(AUDIO_CONF, '# fpp-tests\n');
    const r = await request.post('/api/pipewire/audio/groups/apply', { timeout: 120_000 });
    expect(await r.json()).toEqual({ status: 'OK', message: 'Audio groups cleared, PipeWire restarted' });
    expect(exists(AUDIO_CONF)).toBe(false);
  });
});
