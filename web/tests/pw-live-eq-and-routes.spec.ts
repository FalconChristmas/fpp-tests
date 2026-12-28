import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, readFile, writeFile } from './pw-helpers';
import { filterParams, node, stopPipeWire } from './pw-live';
import { type Graph, describe, graph, loadGeneratedConf, peakThrough, pw, reaches, standInNode } from './pw-load';
import { setSettingInFile, snapshotSettings } from './settings-file';

// Input group EQ and routing presets on a running PipeWire: what the running
// graph does with them, not only which commands are sent
// (pw-input-group-eq.spec.ts, pw-routing-preset-live.spec.ts).

test.skip(!container, 'drives a PipeWire inside the run-web.sh container');
test.describe.configure({ timeout: 240_000 });

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('MediaBackend', 'pipewire');
});
test.afterEach(() => {
  inPlayer('sh', '-c', `rm -rf '${CONFIG}/routing-presets'`);
  stopPipeWire();
  cleanupPipeWire();
  restoreSettings();
});

const outputGroup = (id: number, name: string, more: object = {}) =>
  ({ id, name, channels: 2, enabled: true, volume: 100, members: [], ...more });
const eq = (gain: number, type = 'bq_peaking') => ({ eq: { enabled: true, bands: [{ type, freq: 440, gain, q: 1 }] } });
const bus = (more: object) => ({ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1],
  members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }], ...more });

async function applyInputGroups(request: APIRequestContext, inputGroups: unknown[]) {
  const save = await request.post('/api/pipewire/audio/input-groups', { data: { inputGroups } });
  expect(save.ok(), await save.text()).toBe(true);
  const apply = await request.post('/api/pipewire/audio/input-groups/apply', { timeout: 120_000 });
  expect(apply.ok(), await apply.text()).toBe(true);
  await settleAfterApply(request);
}

const gains = () => {
  const p = filterParams('fpp_fx_ig_1');
  return [p['eq_l_0:Gain'], p['eq_r_0:Gain']];
};

for (const how of ['the slider', 'a routing preset'] as const) {
  test(`an input group's EQ moved by ${how} is heard at once`, async ({ request }) => {
    // Regression: d905645a51. The values were sent as Props keys of their
    // own, which PipeWire ignores: the API said OK and the filter stayed flat.
    writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [outputGroup(1, 'Out')] });
    await applyInputGroups(request, [bus({ effects: eq(0) })]);
    loadGeneratedConf([standInNode('fpp_group_out')], ['fpp_fx_ig_1', 'fpp_route_ig_1']);
    await expect.poll(gains).toEqual([0, 0]);
    const flat = peakThrough('fpp_fx_ig_1', 'fpp_group_out');
    expect(flat).toBeGreaterThan(0.3);

    // The control: the running node takes a gain sent in its params list, and it is heard.
    const direct = (g: number) => pw(`pw-cli set-param ${node('fpp_fx_ig_1').id} Props ` +
      `'{ params = [ "eq_l_0:Gain" ${g} "eq_r_0:Gain" ${g} ] }'`);
    direct(-20);
    await expect.poll(gains, 'control: pw-cli with a params list').toEqual([-20, -20]);
    expect(peakThrough('fpp_fx_ig_1', 'fpp_group_out') / flat, 'control: the tone at -20 dB').toBeLessThan(0.2);
    direct(0);
    await expect.poll(gains).toEqual([0, 0]);

    let answer;
    if (how === 'the slider') {
      answer = await request.post('/api/pipewire/audio/input-groups/eq/update', { data: { groupId: 1, band: 0, gain: -20 } });
    } else {
      writeFile(`${CONFIG}/routing-presets/Cut.json`, { name: 'Cut', routing: [{ inputGroupId: 1, inputGroupName: 'Bus',
        outputs: [1], routing: {}, effects: eq(-20) }] });
      answer = await request.post('/api/pipewire/audio/routing/presets/live-apply', { data: { name: 'Cut' } });
    }
    const said = JSON.stringify(await answer.json());
    expect(said).toContain('"status":"OK"');
    const saved = JSON.parse(readFile(`${CONFIG}/pipewire-input-groups.json`)).inputGroups[0];
    expect(saved.effects.eq.bands[0].gain).toBe(-20);
    await expect.poll(gains, `the running filter's gains; the API said ${said}`).toEqual([-20, -20]);
    expect(peakThrough('fpp_fx_ig_1', 'fpp_group_out') / flat).toBeLessThan(0.2);
  });
}

// "not routed" is the control: the preset adds the output group.
const MUTED = { outputs: [1, 2], routing: { 2: { volume: 80, mute: true } } };
for (const [before, group, others] of [
  ['not routed', { outputs: [1] }, []],
  ['routed but muted', MUTED, []],
  ['routed but muted, next to one of "Bus 2",', MUTED,
    [bus({ id: 2, name: 'Bus 2', outputs: [2], members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_2' }] })]],
] as const) {
  test(`a preset that turns on a route that was ${before} brings its sound`, async ({ request }) => {
    // Regression: fda0d7dcf9. A muted route is left out of the graph at an
    // apply, and a preset that unmuted it only looked for its stream there.
    // c11650cc1b: and took the stream of "Bus 2" for it.
    writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [outputGroup(1, 'Out'), outputGroup(2, 'Side')] });
    await applyInputGroups(request, [bus(group), ...others]);
    const load = () => loadGeneratedConf([standInNode('fpp_group_out'), standInNode('fpp_group_side')],
      ['fpp_input_bus', 'output.fpp_input_bus_fpp_group_out', ...(others.length ? ['output.fpp_input_bus_2_fpp_group_side'] : [])]);
    load();
    // From the route's own stream: reaches() takes those of "Bus 2" for the bus's too.
    const sideHeard = (g: Graph) => reaches(g, 'output.fpp_input_bus_fpp_group_side', 'fpp_group_side');
    await expect.poll(() => reaches(graph(), 'fpp_input_bus', 'fpp_group_out')).toBe(true);
    expect(sideHeard(graph()), 'Side is silent before the preset').toBe(false);

    writeFile(`${CONFIG}/routing-presets/Side On.json`, { name: 'Side On', routing: [{ inputGroupId: 1, inputGroupName: 'Bus',
      outputs: [1, 2], routing: { 2: { volume: 80, mute: false } }, effects: {} }] });
    const r = await request.post('/api/pipewire/audio/routing/presets/live-apply', { data: { name: 'Side On' }, timeout: 120_000 });
    const answer = await r.json();
    expect(answer.status, JSON.stringify(answer)).toBe('OK');
    if (!answer.liveApplied) {
      // A full apply restarts PipeWire on the new config, which this container leaves to the test.
      await settleAfterApply(request);
      load();
    }
    await expect.poll(() => sideHeard(graph()), {
      message: `Side gets the bus's sound; the API said ${JSON.stringify(answer)}\n${describe(graph())}`,
    }).toBe(true);
  });
}

test("a preset that changes an EQ band's type changes the filter", async ({ request }) => {
  // Regression: fda0d7dcf9. The type can't be changed on a running filter,
  // and the preset was "live-applied" without it.
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [outputGroup(1, 'Out')] });
  await applyInputGroups(request, [bus({ effects: eq(-6) })]);
  loadGeneratedConf([standInNode('fpp_group_out')], ['fpp_fx_ig_1', 'fpp_route_ig_1']);
  writeFile(`${CONFIG}/routing-presets/Shelf.json`, { name: 'Shelf', routing: [{ inputGroupId: 1, inputGroupName: 'Bus',
    outputs: [1], routing: {}, effects: eq(-6, 'bq_lowshelf') }] });
  const r = await request.post('/api/pipewire/audio/routing/presets/live-apply', { data: { name: 'Shelf' }, timeout: 120_000 });
  const answer = await r.json();
  expect(answer.status, JSON.stringify(answer)).toBe('OK');
  expect(answer.liveApplied, 'applied in full').toBeFalsy();
  await settleAfterApply(request);
  expect(readFile(`${CONFIG}/pipewire-input-groups.conf`)).toContain('label = bq_lowshelf name = eq_l_0');
});
