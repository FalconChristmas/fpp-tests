import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';
import { CONFIG, cleanupPipeWire, readFile, writeFile } from './pw-helpers';
import { listen, loopback, nodeProps, nullSink, startPipeWire, stopPipeWire } from './pw-live';

// POST /api/system/volume with a target inside a mix bus, as the Volume Set and
// Volume Adjust commands send it: "input:<bus>:<member>" is what one source
// sends into the bus, "route:<bus>:<group>" what the bus sends to one output
// group.  Each moves its own level on a running graph and is saved with it;
// the other, and the player's master volume, stay.  (Sinks are in
// api-volume-target-write.spec.ts, the faders' own calls in
// pw-route-fader-live.spec.ts.)
//
// Coverage, not a red check: no fix is behind it.

test.skip(!container, 'runs a PipeWire inside the run-web.sh container');

const INPUT = `${CONFIG}/pipewire-input-groups.json`;
const URL = '/api/system/volume';
const MEMBER = 'fpp_loopback_ig1_mic';
const saved = () => JSON.parse(readFile(INPUT)).inputGroups[0];
const level = (node: string): number[] => (nodeProps(node).channelVolumes ?? []).map((v: number) => Math.round(v * 100));
const route = (group: string) => level(`output.fpp_input_bus_fpp_group_${group}`);
const member = () => level(`output.${MEMBER}`);
const set = async (request: APIRequestContext, data: unknown) => (await request.post(URL, { data })).json();
const master = async (request: APIRequestContext) => (await (await request.get(URL)).json()).volume;

test.beforeEach(() => {
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [
    { id: 1, name: 'Yard', enabled: true, channels: 2, members: [] }, { id: 2, name: 'Porch', enabled: true, channels: 2, members: [] }] });
  writeFile(INPUT, { inputGroups: [{ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1, 2],
    members: [{ type: 'capture', cardId: 'Mic', name: 'Mic', volume: 80 }], routing: { 2: { volume: 90, mute: false } } }] });
  startPipeWire({
    objects: [nullSink('fpp_group_yard'), nullSink('fpp_group_porch')],
    modules: ['{ name = libpipewire-module-combine-stream args = { combine.mode = sink node.name = "fpp_input_bus" ' +
      'combine.props = { audio.position = [ FL FR ] } stream.rules = [ { matches = [ { node.name = "~fpp_group_.*" media.class = "Audio/Sink" } ] ' +
      'actions = { create-stream = { } } } ] } }', loopback(MEMBER)],
    waitFor: ['fpp_group_yard', 'fpp_group_porch', 'fpp_input_bus', 'output.fpp_input_bus_fpp_group_yard',
      'output.fpp_input_bus_fpp_group_porch', `output.${MEMBER}`],
  });
  listen('fpp_group_yard');
  listen('fpp_group_porch');
});
test.afterEach(() => {
  stopPipeWire();
  cleanupPipeWire();
});

test('a route target moves that route, and an adjustment starts from its saved level', async ({ request }) => {
  const before = await master(request);
  expect(await set(request, { target: 'route:1:1', volume: 40 })).toMatchObject({ status: 'OK' });
  await expect.poll(() => route('yard')).toEqual([40, 40]);
  expect(await set(request, { target: { type: 'route', id: 1, id2: 2 }, adjust: -30 })).toMatchObject({ status: 'OK' });
  await expect.poll(() => route('porch')).toEqual([60, 60]);
  expect(route('yard')).toEqual([40, 40]);
  expect(saved().routing).toEqual({ 1: { volume: 40, mute: false }, 2: { volume: 60, mute: false } });
  expect(saved().members[0].volume).toBe(80);
  expect(await master(request), 'the master moved').toBe(before);
});

test('an input target moves what that source sends, and an adjustment starts from its saved level', async ({ request }) => {
  const before = await master(request);
  expect(await set(request, { target: 'input:1:0', adjust: -30 })).toMatchObject({ status: 'OK' });
  await expect.poll(member).toEqual([50, 50]);
  expect(saved().members[0].volume).toBe(50);
  expect(await set(request, { target: 'input:1:0', volume: 25 })).toMatchObject({ status: 'OK' });
  await expect.poll(member).toEqual([25, 25]);
  expect(saved().routing).toEqual({ 2: { volume: 90, mute: false } });
  expect(route('porch')).toEqual([100, 100]);
  expect(await master(request), 'the master moved').toBe(before);
});

test('a route or source that is not there is refused and saves nothing', async ({ request }) => {
  const was = readFile(INPUT);
  for (const target of ['route:1:9', 'input:9:0', 'input:1:7']) {
    const got = await set(request, { target, volume: 10 });
    expect(String(got.status).toUpperCase(), `${target}: ${JSON.stringify(got)}`).toBe('ERROR');
  }
  expect(readFile(INPUT)).toBe(was);
  expect(member()).toEqual([100, 100]);
});
