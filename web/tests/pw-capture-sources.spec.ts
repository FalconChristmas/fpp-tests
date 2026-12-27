import { test, expect } from './fixtures';
import { container } from './container';
import { cleanupAsound, callPhp, fakeCards } from './fake-asound';
import { cleanupPipeWire, sinkNode, standInPwDump, writeFile } from './pw-helpers';

// The capture devices an input group can take (GET /api/pipewire/audio/sources)
// and the PipeWire node a saved one resolves to when the group is applied
// (www/api/controllers/pipewire.php ResolveAlsaCaptureNodeName): the card's
// own, or none -- never another card's microphone.

test.skip(!container, 'stands in a pw-dump inside the run-web.sh container');
test.afterEach(() => {
  cleanupAsound();
  cleanupPipeWire();
});

const node = (id: number, props: Record<string, unknown>) => ({ id, type: 'PipeWire:Interface:Node', info: { state: 'suspended', props } });
const MIC = node(50, { 'node.name': 'alsa_input.usb-mic', 'node.description': 'USB Mic', 'node.nick': 'Mic', 'media.class': 'Audio/Source',
  'alsa.card': 1, 'audio.channels': 1, 'audio.rate': 44100 });
const GRAPH = [
  { id: 1, type: 'PipeWire:Interface:Core' },
  sinkNode(40, 'alsa_output.usb-mic', { 'alsa.card': 1 }),
  node(41, { 'node.name': 'fpp_group_out.monitor', 'media.class': 'Audio/Source' }),
  node(42, { 'node.name': 'a_plugin_source', 'media.class': 'Audio/Source' }),
  MIC,
];

test('only capture devices are offered, not sinks or the monitors of what is playing', async ({ request }) => {
  standInPwDump(GRAPH);
  const got = await (await request.get('/api/pipewire/audio/sources')).json();
  expect(got.map((s: any) => s.name)).toEqual(['a_plugin_source', 'alsa_input.usb-mic']);
  expect(got[1]).toMatchObject({ nodeId: 50, description: 'USB Mic', nick: 'Mic', channels: 1, sampleRate: 44100, state: 'suspended' });
  // What the node does not say has a default.
  expect(got[0]).toMatchObject({ description: 'a_plugin_source', channels: 2, sampleRate: 48000 });

  writeFile('/tmp/fpp-tests-pw-dump.json', 'pw-dump: can\'t connect: Host is down');
  const bad = await request.get('/api/pipewire/audio/sources');
  expect(bad.status()).toBe(200);
  expect(await bad.json()).toEqual([]);
});

test("a saved card is found by its own capture node, and a missing one takes no other card's", () => {
  fakeCards();   // card 1 is S3
  standInPwDump(GRAPH);
  expect(callPhp('ResolveAlsaCaptureNodeName', 'S3')).toBe('alsa_input.usb-mic');
  expect(callPhp('ResolveAlsaCaptureNodeName', 'Headphones')).toBe('');
  writeFile('/tmp/fpp-tests-pw-dump.json', 'not a dump');
  expect(callPhp('ResolveAlsaCaptureNodeName', 'S3')).toBe('');
  writeFile('/tmp/fpp-tests-pw-dump.json', '');
  expect(callPhp('ResolveAlsaCaptureNodeName', 'S3')).toBe('');
});

test("a node's width and layout come from what it says, or from the format it runs at", () => {
  standInPwDump([
    node(60, { 'node.name': 'says', 'audio.channels': 2, 'audio.position': '[ FL FR ]' }),
    { id: 61, type: 'PipeWire:Interface:Node', info: { props: { 'node.name': 'runs' },
      params: { Format: [{ channels: 4, position: ['FL', 'FR', 'RL', 'RR'] }] } } },
    node(62, { 'node.name': 'silent' }),
  ]);
  const of = (name: string) => callPhp('ResolvePipeWireNodeAudio', name);
  expect(of('says')).toEqual({ channels: 2, positions: ['FL', 'FR'] });
  expect(of('runs')).toEqual({ channels: 4, positions: ['FL', 'FR', 'RL', 'RR'] });
  // 0 is "not known", which is not the same as no channels.
  for (const name of ['silent', 'not there', '']) expect(of(name), name).toEqual({ channels: 0, positions: [] });
});
