import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, exists, readFile, writeFile } from './pw-helpers';
import { listen, nodeProps, nullSink, sinkMuted, sinkVolume, startPipeWire, stopPipeWire } from './pw-live';

// The mixer's two faders for a mix bus on a running graph: the level of one
// route, from the bus to an output group (POST /api/pipewire/audio/routing/
// volume), and the bus's own (/api/pipewire/audio/input-group/volume).  The
// route has no node of its own name: it is the stream the bus's
// combine-stream makes towards that output, and a fader that looked for
// another name moved nothing and said it had.

test.skip(!container, 'runs a PipeWire inside the run-web.sh container');

const INPUT = `${CONFIG}/pipewire-input-groups.json`;
test.afterEach(() => {
  stopPipeWire();
  cleanupPipeWire();
});

const post = async (request: APIRequestContext, path: string, data: unknown) =>
  (await request.post(`/api/pipewire/audio/${path}`, { data })).json();
const saved = () => JSON.parse(readFile(INPUT)).inputGroups[0];
const stream = (sink: string) => `output.fpp_input_bus_${sink}`;
const level = (sink: string): number[] => (nodeProps(stream(sink)).channelVolumes ?? []).map((v: number) => Math.round(v * 100));

const BUS = { id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1, 2], members: [] };

function startBus() {
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [
    { id: 1, name: 'Yard', enabled: true, channels: 2, members: [] }, { id: 2, name: 'Porch', enabled: true, channels: 2, members: [] }] });
  // As a route is before its fader was ever moved: nothing stored for it.
  writeFile(INPUT, { inputGroups: [BUS] });
  startPipeWire({
    objects: [nullSink('fpp_group_yard'), nullSink('fpp_group_porch')],
    modules: ['{ name = libpipewire-module-combine-stream args = { combine.mode = sink node.name = "fpp_input_bus" ' +
      'combine.props = { audio.position = [ FL FR ] } stream.rules = [ { matches = [ { node.name = "~fpp_group_.*" media.class = "Audio/Sink" } ] ' +
      'actions = { create-stream = { } } } ] } }'],
    waitFor: ['fpp_group_yard', 'fpp_group_porch', 'fpp_input_bus', stream('fpp_group_yard'), stream('fpp_group_porch')],
  });
  listen('fpp_group_yard');
  listen('fpp_group_porch');
}

test('a route fader moves that route only, and the mute silences it and keeps its level', async ({ request }) => {
  startBus();
  expect(level('fpp_group_yard')).toEqual([100, 100]);
  expect(await post(request, 'routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40 })).toMatchObject({ status: 'OK', volume: 40 });
  await expect.poll(() => level('fpp_group_yard')).toEqual([40, 40]);
  expect(level('fpp_group_porch')).toEqual([100, 100]);
  expect(saved().routing).toEqual({ 1: { volume: 40, mute: false } });

  expect((await post(request, 'routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40, mute: true })).status).toBe('OK');
  await expect.poll(() => level('fpp_group_yard')).toEqual([0, 0]);
  expect(saved().routing[1]).toEqual({ volume: 40, mute: true });
  expect((await post(request, 'routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40, mute: false })).status).toBe('OK');
  await expect.poll(() => level('fpp_group_yard')).toEqual([40, 40]);
});

test('the route fader of one bus leaves the route of a bus with a longer name alone', async ({ request }) => {
  // Regression: c11650cc1b. The route of "Bus" was looked for by how its
  // stream's name begins, which is also how those of "Bus 2" do.
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Yard', enabled: true, channels: 2, members: [] }] });
  writeFile(INPUT, { inputGroups: [{ ...BUS, outputs: [1] }, { ...BUS, id: 2, name: 'Bus 2', outputs: [1] }] });
  const streams = ['bus', 'bus_2'].map((b) => `output.fpp_input_${b}_fpp_group_yard`);
  startPipeWire({
    objects: [nullSink('fpp_group_yard')],
    modules: ['fpp_input_bus', 'fpp_input_bus_2'].map((name) => `{ name = libpipewire-module-combine-stream args = { combine.mode = sink ` +
      `node.name = "${name}" combine.props = { audio.position = [ FL FR ] } stream.rules = [ { matches = [ { node.name = "fpp_group_yard" } ] ` +
      `actions = { create-stream = { node.target = "fpp_group_yard" } } } ] } }`),
    waitFor: ['fpp_group_yard', ...streams],
  });
  listen('fpp_group_yard');
  const levels = () => streams.map((s) => Math.round((nodeProps(s).channelVolumes?.[0] ?? -1) * 100));
  expect(await post(request, 'routing/volume', { inputGroupId: 2, outputGroupId: 1, volume: 70 })).toMatchObject({ status: 'OK' });
  await expect.poll(levels, 'control: the fader of Bus 2').toEqual([100, 70]);
  expect(await post(request, 'routing/volume', { inputGroupId: 1, outputGroupId: 1, volume: 40 })).toMatchObject({ status: 'OK' });
  await expect.poll(levels, 'the fader of Bus').toEqual([40, 70]);
});

test("the bus fader moves the bus's own sink, and one that names no bus there is saves nothing", async ({ request }) => {
  startBus();
  listen('fpp_input_bus');
  expect(await post(request, 'input-group/volume', { groupId: 1, volume: 35 })).toMatchObject({ status: 'OK', volume: 35, nodeName: 'fpp_input_bus' });
  await expect.poll(() => sinkVolume('fpp_input_bus')).toBe(35);
  await post(request, 'input-group/volume', { groupId: 1, volume: 35, mute: true });
  expect(sinkMuted('fpp_input_bus')).toBe(true);
  expect(saved()).toMatchObject({ volume: 35, mute: true });

  const before = readFile(INPUT);
  for (const data of [{}, { groupId: 1 }, { volume: 60 }]) {
    expect(await post(request, 'input-group/volume', data)).toEqual({ status: 'error', message: 'Missing groupId or volume' });
  }
  expect(await post(request, 'input-group/volume', { groupId: 9, volume: 60 })).toEqual({ status: 'error', message: 'Input group 9 not found' });
  expect(sinkVolume('fpp_input_bus')).toBe(35);
  expect(readFile(INPUT)).toBe(before);

  inPlayer('rm', '-f', INPUT);
  expect(await post(request, 'input-group/volume', { groupId: 1, volume: 60 })).toEqual({ status: 'error', message: 'No input groups configured' });
  expect(await post(request, 'routing/presets', { name: 'Show' })).toEqual({ status: 'error', message: 'No input groups configured' });
  expect(exists(INPUT)).toBe(false);
});
