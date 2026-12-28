import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, commandLog, exists, readFile, standInAt, standInCommand, standInPwDump, writeFile } from './pw-helpers';
import { snapshotSettings } from './settings-file';

// POST /api/pipewire/audio/routing/presets/live-apply: a routing preset put
// onto the running graph.  When it keeps every input group's outputs and EQ
// band count, its routing levels and EQ bands are set on the running nodes
// (with pw-cli, a stand-in here, against a stand-in pw-dump) and saved;
// otherwise it is saved and the input groups are applied in full.  The live
// end to end, through the fppd command and a real PipeWire, is
// pw-routing-preset-command.spec.ts.

test.skip(!container, "writes the run-web.sh container's Pipewire config");

// The full apply restarts fppd and waits for it to come back.
test.describe.configure({ timeout: 240_000 });

const PRESETS = `${CONFIG}/routing-presets`;
const INPUT_GROUPS = `${CONFIG}/pipewire-input-groups.json`;
const OUTPUT_GROUPS = `${CONFIG}/pipewire-audio-groups.json`;
const VIDEO_GROUPS = `${CONFIG}/pipewire-video-groups.json`;
const VIDEO_CONSUMERS = `${CONFIG}/pipewire-video-consumers.json`;

let restoreSettings: () => void;
let videoBefore: (string | null)[] = [];
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  videoBefore = [VIDEO_GROUPS, VIDEO_CONSUMERS].map((f) => (exists(f) ? readFile(f) : null));
});
test.afterEach(() => {
  inPlayer('rm', '-rf', PRESETS);
  [VIDEO_GROUPS, VIDEO_CONSUMERS].forEach((f, i) => {
    const b = videoBefore[i];
    if (b === null) inPlayer('rm', '-f', f);
    else writeFile(f, b);
  });
  cleanupPipeWire();
  restoreSettings();
});

const eq = (bands: unknown[]) => ({ eq: { enabled: true, bands } });
const liveApply = (name: unknown) =>
  ({ data: name === undefined ? {} : { name } });

function setUp(preset: Record<string, unknown>) {
  writeFile(OUTPUT_GROUPS, { groups: [
    { id: 1, name: 'Out', channels: 2, enabled: true, members: [] },
    { id: 2, name: 'Side', channels: 2, enabled: true, members: [] },
  ] });
  writeFile(INPUT_GROUPS, { inputGroups: [
    { id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1, 2], routing: {},
      effects: eq([{ type: 'peaking', freq: 100, gain: 0, q: 1 }, { type: 'peaking', freq: 5000, gain: 0, q: 1 }]) },
    { id: 2, name: 'Mic', enabled: true, channels: 1, outputs: [2], routing: { 2: { volume: 10, mute: true } } },
  ] });
  writeFile(VIDEO_GROUPS, { videoOutputGroups: [
    { id: 1, name: 'Wall', enabled: true, videoSource: 'fpp_video_src_1_a', members: [] },
    { id: 2, name: 'Side', enabled: true, videoSource: 'fpp_video_src_2_b', members: [] },
  ] });
  writeFile(`${PRESETS}/${preset.name}.json`, preset);
}

function routeNode(id: number, name: string, target: Record<string, string>, channels = 2) {
  return { id, type: 'PipeWire:Interface:Node', info: { props: { 'node.name': name, ...target },
    params: { Props: [{ volume: 1 }, { channelVolumes: Array(channels).fill(1) }] } } };
}

test('a preset that keeps the topology sets its levels and EQ on the running nodes, and saves them', async ({ request }) => {
  const busEq = eq([{ type: 'peaking', freq: 2000, gain: -6, q: 0.5 }, { type: 'highshelf' }]);
  setUp({ name: 'Live', routing: [
    // The same outputs in another order are the same topology.
    { inputGroupId: 1, outputs: [2, 1], routing: { 1: { volume: 40 }, 2: { volume: 80, mute: true } }, effects: busEq },
    { inputGroupId: 2, outputs: [2] }, // no routing saved: full level
    { inputGroupId: 9, outputs: [1] }, // no such group
  ], videoRouting: [
    { groupId: 1, videoSource: 'fpp_video_src_3_c' },
    { groupId: 2, videoSource: 'fpp_video_src_2_b' }, // unchanged
    { groupId: 5, videoSource: 'x' },                 // no such group
  ] });
  standInPwDump([
    { id: 69, type: 'PipeWire:Interface:Link', info: {} },
    { id: 70, type: 'PipeWire:Interface:Node', info: { props: { 'node.name': 'fpp_fx_ig_1' } } },
    routeNode(71, 'output.fpp_route_ig_1_fpp_group_out', { 'node.target': 'fpp_group_out' }, 4),
    routeNode(72, 'fpp_route_ig_1.1', { 'target.object': 'fpp_group_side' }),
    routeNode(73, 'output.fpp_input_mic_fpp_group_side', { 'node.target': 'fpp_group_side' }),
    routeNode(74, 'output.fpp_input_mic_fpp_group_out', { 'node.target': 'fpp_group_out' }), // not one of its outputs
  ]);
  // The Mic's node refuses the level, so it is not counted.
  standInCommand('pw-cli', 'case "$*" in *"set-param 73 "*) echo "Error: failed" ;; esac\n');

  const r = await (await request.post('/api/pipewire/audio/routing/presets/live-apply', liveApply('Live'))).json();
  expect(r).toEqual({
    status: 'OK', preset: 'Live', applied: 2, volumeChanges: 2, eqChanges: 2, liveApplied: true, restarted: false,
    message: "Preset 'Live' live-applied (2 groups, 2 volume changes, 2 EQ updates, 1 video source change(s) applied)",
  });

  const eqParams = (band: number, f: number, g: number, q: number) => ['l', 'r'].map((ch) =>
    `"eq_${ch}_${band}:Freq" ${f} "eq_${ch}_${band}:Gain" ${g} "eq_${ch}_${band}:Q" ${q}`).join(' ');
  expect(commandLog('pw-cli')).toEqual([
    'set-param 72 Props { channelVolumes: [ 0, 0 ] }',            // Side, muted
    'set-param 71 Props { channelVolumes: [ 0.4, 0.4, 0.4, 0.4 ] }', // Out, on all four channels
    // The second band has nothing set.
    `set-param 70 Props { params = [ ${eqParams(0, 2000, -6, 0.5)} ${eqParams(1, 1000, 0, 1)} ] }`,
    'set-param 73 Props { channelVolumes: [ 1, 1 ] }',
  ]);

  const [bus, mic] = JSON.parse(readFile(INPUT_GROUPS)).inputGroups;
  expect(bus).toMatchObject({ outputs: [2, 1], routing: { 1: { volume: 40 }, 2: { volume: 80, mute: true } }, effects: busEq });
  expect(mic).toMatchObject({ outputs: [2], routing: [] });
  expect(JSON.parse(readFile(VIDEO_GROUPS)).videoOutputGroups.map((g: { videoSource: string }) => g.videoSource))
    .toEqual(['fpp_video_src_3_c', 'fpp_video_src_2_b']);
});

test('a preset with nothing to change live still saves, and touches no video', async ({ request }) => {
  setUp({ name: 'Same', routing: [{ inputGroupId: 2, outputs: [2], routing: { 2: { volume: 50 } } }],
    videoRouting: [{ groupId: 1, videoSource: 'fpp_video_src_1_a' }] });
  const videoBefore = readFile(VIDEO_GROUPS);
  standInCommand('pw-cli', '');
  standInPwDump([]);
  writeFile('/usr/local/bin/pw-dump', '#!/bin/sh\n'); // no PipeWire running: nothing to set

  const r = await (await request.post('/api/pipewire/audio/routing/presets/live-apply', liveApply('Same'))).json();
  expect(r).toMatchObject({ status: 'OK', applied: 1, volumeChanges: 0, eqChanges: 0,
    message: "Preset 'Same' live-applied (1 groups, 0 volume changes, 0 EQ updates)" });
  expect(commandLog('pw-cli')).toEqual([]);
  expect(JSON.parse(readFile(INPUT_GROUPS)).inputGroups[1].routing).toEqual({ 2: { volume: 50 } });
  expect(readFile(VIDEO_GROUPS)).toBe(videoBefore);
});

test('a preset that is missing, or has nothing to apply to, is refused', async ({ request }) => {
  const post = (data: unknown) => request.post('/api/pipewire/audio/routing/presets/live-apply', { data });

  expect((await post({})).status()).toBe(400);
  const missing = await post({ name: '../Gone' });
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toMatchObject({ message: "Preset 'Gone' not found" });

  writeFile(`${PRESETS}/Bare.json`, { name: 'Bare' });
  inPlayer('rm', '-f', INPUT_GROUPS);
  expect(await (await post({ name: 'Bare' })).json()).toMatchObject({ status: 'error', message: 'No input groups configured' });
  writeFile(INPUT_GROUPS, { inputGroups: [] });
  expect(await (await post({ name: 'Bare' })).json())
    .toMatchObject({ status: 'error', message: 'Invalid preset or config data' });
});

test('a preset sets the levels of groups whose names have a quote, without a restart', async ({ request }) => {
  // Regression: 4a47b92460. A name saved by an older FPP: the running nodes
  // are named without the quotes, and the preset looked for others.
  writeFile(OUTPUT_GROUPS, { groups: [{ id: 1, name: 'The "Yard"', channels: 2, enabled: true, members: [] }] });
  writeFile(INPUT_GROUPS, { inputGroups: [{ id: 1, name: 'Bob "Main"', enabled: true, channels: 2, outputs: [1], routing: {},
    members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] }] });
  writeFile(`${PRESETS}/Low.json`, { name: 'Low', routing: [{ inputGroupId: 1, outputs: [1], routing: { 1: { volume: 30 } } }] });
  standInPwDump([routeNode(80, 'fpp_group_the_yard', {}),
    routeNode(81, 'output.fpp_input_bob_main_fpp_group_the_yard', { 'node.target': 'fpp_group_the_yard' })]);
  standInCommand('pw-cli', '');
  standInAt('/usr/bin/systemctl', 'exit 0\n');

  const r = await request.post('/api/pipewire/audio/routing/presets/live-apply', { ...liveApply('Low'), timeout: 180_000 });
  expect(await r.json()).toMatchObject({ status: 'OK', liveApplied: true, volumeChanges: 1 });
  expect(commandLog('pw-cli')).toEqual(['set-param 81 Props { channelVolumes: [ 0.3, 0.3 ] }']);
  expect(commandLog('systemctl').filter((l) => /restart/.test(l))).toEqual([]);
  expect(JSON.parse(readFile(INPUT_GROUPS)).inputGroups[0].name).toBe('Bob "Main"');
});

for (const [what, before, routing] of [
  ['adds a route', [1], {}],
  ['unmutes a route', [1, 2], { 2: { volume: 80, mute: true } }],
] as const) {
  test(`a preset that ${what} switches the video source too`, async ({ request }) => {
    // Regression: 8abaefda11. A preset applied in full stored the source and
    // didn't write the consumer list, which is what fppd reads.
    setUp({ name: 'Both', routing: [{ inputGroupId: 1, outputs: [1, 2], routing: { 2: { volume: 80 } } }],
      videoRouting: [{ groupId: 1, videoSource: 'fpp_video_src_3_c' }] });
    writeFile(INPUT_GROUPS, { inputGroups: [{ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: before, routing,
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] }] });
    writeFile(VIDEO_GROUPS, { videoOutputGroups: [{ id: 1, name: 'Wall', enabled: true, videoSource: 'fpp_video_src_1_a',
      members: [{ type: 'overlay', overlayModel: 'fpp-tests wall' }] }] });
    const sources = (f: string) => JSON.parse(readFile(f) || '[]').map((c: { sourceNode: string }) => c.sourceNode);
    expect((await request.post('/api/pipewire/video/groups/apply')).ok()).toBe(true);
    expect(sources(VIDEO_CONSUMERS)).toEqual(['fpp_video_src_1_a']);
    standInPwDump([routeNode(70, 'fpp_group_out', {}), routeNode(71, 'fpp_group_side', {}),
      routeNode(72, 'output.fpp_input_bus_fpp_group_out', { 'node.target': 'fpp_group_out' })]);
    // The consumer list as it is when PipeWire, and after it fppd, restarts.
    const AT_RESTART = '/tmp/fpp-tests-consumers-at-restart.json';
    standInAt('/usr/bin/systemctl', `case "$*" in "restart fpp-pipewire.service") cp ${VIDEO_CONSUMERS} ${AT_RESTART} ;; esac\nexit 0\n`);

    const r = await request.post('/api/pipewire/audio/routing/presets/live-apply', { ...liveApply('Both'), timeout: 180_000 });
    expect(r.ok(), await r.text()).toBe(true);
    expect(await r.json(), 'applied in full').not.toHaveProperty('liveApplied');
    expect(JSON.parse(readFile(VIDEO_GROUPS)).videoOutputGroups[0].videoSource).toBe('fpp_video_src_3_c');
    expect(sources(AT_RESTART), 'the source fppd is restarted with').toEqual(['fpp_video_src_3_c']);
    expect(sources(VIDEO_CONSUMERS)).toEqual(['fpp_video_src_3_c']);
    inPlayer('rm', '-f', AT_RESTART);
  });
}

test('a preset that changes outputs or EQ bands is saved and the input groups applied in full', async ({ request }) => {
  setUp({ name: 'Rewire', routing: [
    // One band fewer on the bus, and the Mic given EQ and sent somewhere else.
    { inputGroupId: 1, outputs: [1, 2], routing: { 1: { volume: 70 } }, effects: eq([{ type: 'peaking', freq: 300, gain: 2, q: 1 }]) },
    { inputGroupId: 2, outputs: [1], effects: eq([{ type: 'lowshelf', freq: 80, gain: -3, q: 0.7 }]) },
  ], videoRouting: [{ groupId: 2, videoSource: 'fpp_video_src_9_z' }, { groupId: 1 }] });
  // The PipeWire services are not restarted for real.
  standInAt('/usr/bin/systemctl', 'exit 0\n');

  const r = await request.post('/api/pipewire/audio/routing/presets/live-apply', { ...liveApply('Rewire'), timeout: 180_000 });
  expect(r.ok(), await r.text()).toBe(true);
  expect(await r.json()).not.toHaveProperty('liveApplied');

  const [bus, mic] = JSON.parse(readFile(INPUT_GROUPS)).inputGroups;
  expect(bus).toMatchObject({ outputs: [1, 2], routing: { 1: { volume: 70 } } });
  expect(bus.effects.eq.bands).toHaveLength(1);
  expect(mic).toMatchObject({ outputs: [1], routing: [] });
  expect(mic.effects.eq.bands).toHaveLength(1);
  expect(JSON.parse(readFile(VIDEO_GROUPS)).videoOutputGroups.map((g: { videoSource: string }) => g.videoSource))
    .toEqual(['', 'fpp_video_src_9_z']);
  // Applied in full: the input groups' PipeWire config is written.
  expect(commandLog('systemctl').some((l) => /restart fpp-pipewire/.test(l)), commandLog('systemctl').join('\n')).toBe(true);
});
