import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, readFile, writeFile } from './pw-helpers';
import { pw, stopPipeWire } from './pw-live';
import { describe, graph, loadGeneratedConf, peakThrough, reaches, standInNode } from './pw-load';

// What pipewire.php generates for input groups (mix buses) and output groups:
// the channel layouts at each end of a path, and the nofail flag on every
// object.  The Apply endpoints keep a copy of what they wrote under config/,
// which is what is read here; no sound card or PipeWire daemon is needed.

test.skip(!container, 'reads the generated config inside the run-web.sh container');

test.afterEach(() => {
  stopPipeWire();
  cleanupPipeWire();
});

// Output groups as saved config: applying them for real needs a sound card.
function seedOutputGroups(groups: { id: number; name: string; channels: number }[]) {
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, {
    groups: groups.map((g) => ({ ...g, enabled: true, members: [] })),
  });
}

async function applyInputGroups(request: APIRequestContext, inputGroups: unknown[]): Promise<string> {
  const save = await request.post('/api/pipewire/audio/input-groups', { data: { inputGroups } });
  expect(save.ok(), await save.text()).toBe(true);
  const apply = await request.post('/api/pipewire/audio/input-groups/apply', { timeout: 120_000 });
  expect(apply.ok(), await apply.text()).toBe(true);
  await settleAfterApply(request);
  return readFile(`${CONFIG}/pipewire-input-groups.conf`);
}

// The create-stream block of the stream.rules entry that targets `sink`.
function createStream(conf: string, sink: string): string {
  const at = conf.indexOf(`node.target = "${sink}"`);
  expect(at, `no stream rule targets ${sink}:\n${conf}`).toBeGreaterThan(-1);
  return conf.slice(at, conf.indexOf('}', at));
}

function value(block: string, key: string): string | undefined {
  const m = block.match(new RegExp(`^\\s*${key.replace(/\./g, '\\.')}\\s*=\\s*(.*)$`, 'm'));
  return m ? m[1].trim() : undefined;
}

test('a path between groups of different widths maps the channels they share', async ({ request }) => {
  // Regression: 8696025a5. Both ends of an input group's stream to an output
  // group took the OUTPUT group's layout: a stereo bus feeding an 8-channel
  // group asked its own combine sink for FC/LFE/RL/RR/SL/SR it does not have,
  // and the path carried silence.  A mono bus shares no position with stereo,
  // so it gets its own layout and remixing switched back on.
  seedOutputGroups([{ id: 1, name: 'Eight', channels: 8 }, { id: 2, name: 'Pair', channels: 2 }]);
  const conf = await applyInputGroups(request, [
    { id: 1, name: 'Stereo bus', enabled: true, channels: 2, outputs: [1],
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] },
    { id: 2, name: 'Mono bus', enabled: true, channels: 1, outputs: [2],
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_2' }] },
  ]);
  const wide = createStream(conf, 'fpp_group_eight');
  expect(value(wide, 'combine.audio.position'), wide).toBe('[ FL FR ]');
  expect(value(wide, 'audio.position'), wide).toBe('[ FL FR ]');
  expect(value(wide, 'stream.dont-remix'), wide).toBeUndefined();

  const mono = createStream(conf, 'fpp_group_pair');
  expect(value(mono, 'combine.audio.position'), mono).toBe('[ MONO ]');
  expect(value(mono, 'audio.position'), mono).toBe('[ MONO ]');
  expect(value(mono, 'stream.dont-remix'), mono).toBe('false');
});

test('a mono source into a stereo bus has each end of its loopback pinned', async ({ request }) => {
  // Regression: c266cf5d1. With no mapping picked, neither end of a member's
  // loopback said how many channels it had: both defaulted to stereo while the
  // capture side carried stream.dont-remix, so a mono source (a plugin's LTC
  // node) lined up with neither FL nor FR and the member passed silence.
  seedOutputGroups([{ id: 1, name: 'Out', channels: 2 }]);
  const conf = await applyInputGroups(request, [
    { id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1],
      members: [{ type: 'pw_source', name: 'Mono src', nodeName: 'fpp_tests_mono', channels: 1 }] },
  ]);
  const start = conf.indexOf('# Loopback: Mono src');
  expect(start, conf).toBeGreaterThan(-1);
  const loop = conf.slice(start, conf.indexOf('libpipewire-module-loopback', start + 40) + 1 || undefined);
  const capture = loop.slice(loop.indexOf('capture.props'), loop.indexOf('playback.props'));
  const playback = loop.slice(loop.indexOf('playback.props'));
  expect(value(capture, 'node.target'), capture).toBe('"fpp_tests_mono"');
  expect(value(capture, 'audio.channels'), capture).toBe('1');
  expect(value(capture, 'audio.position'), capture).toBe('[ MONO ]');
  expect(value(playback, 'audio.channels'), playback).toBe('2');
  expect(value(playback, 'audio.position'), playback).toBe('[ FL FR ]');
});

// Every { factory = adapter ... } object in a context.objects list, as text.
function objects(conf: string): string[] {
  const out: string[] = [];
  let at = conf.indexOf('context.objects');
  while ((at = conf.indexOf('{ factory = adapter', at)) !== -1) {
    // Up to the next object or the end of the list.
    const next = conf.indexOf('{ factory = adapter', at + 1);
    const end = conf.indexOf('\n]', at);
    out.push(conf.slice(at, next !== -1 && next < end ? next : end));
    at += 1;
  }
  return out;
}

test('every object the generators create carries nofail', async ({ request }) => {
  // Regression: 1f848df41. context.objects entries are mandatory by default:
  // one that fails to open (an adapter for an HDMI monitor that is switched
  // off) makes the PipeWire daemon exit, and systemd restarts it forever.
  // nofail skips just that object.  Two of them need no sound card: the tee
  // that fans one fppd stream out to two mix buses, and the null sink an output
  // group of only the dummy card becomes.
  seedOutputGroups([{ id: 1, name: 'Out', channels: 2 }]);
  const igConf = await applyInputGroups(request, [
    { id: 1, name: 'Bus A', enabled: true, channels: 2, outputs: [1],
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] },
    { id: 2, name: 'Bus B', enabled: true, channels: 2, outputs: [1],
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1' }] },
  ]);
  const tees = objects(igConf);
  expect(tees.length, `the tee was not generated, so this proves nothing:\n${igConf}`).toBe(1);
  expect(tees[0]).toContain('fpp_tee_fppd_stream_1');
  expect(tees[0], tees[0]).toContain('flags = [ nofail ]');

  const save = await request.post('/api/pipewire/audio/groups', {
    data: { groups: [{ id: 1, name: 'Out', enabled: true, channels: 2, members: [{ cardId: 'Dummy', channels: 2 }] }] },
  });
  expect(save.ok(), await save.text()).toBe(true);
  const apply = await request.post('/api/pipewire/audio/groups/apply', { timeout: 120_000 });
  expect(apply.ok(), await apply.text()).toBe(true);
  await settleAfterApply(request);
  const ogConf = readFile(`${CONFIG}/pipewire-audio-groups.conf`);
  const sinks = objects(ogConf);
  expect(sinks.length, `no null sink was generated, so this proves nothing:\n${ogConf}`).toBe(1);
  expect(sinks[0]).toContain('support.null-audio-sink');
  expect(sinks[0], sinks[0]).toContain('flags = [ nofail ]');
});

// The loopback the conf has for a member, by its label.
function loopbackOf(conf: string, label: string): string {
  const at = conf.indexOf(`# Loopback: ${label}`);
  expect(at, `no loopback for ${label}:\n${conf}`).toBeGreaterThan(-1);
  const end = conf.indexOf('# ', at + 2);
  return conf.slice(at, end === -1 ? undefined : end);
}

test('a VBAN receive stream is a mix bus member under the name its stream gets', async ({ request }) => {
  // The two confs are generated apart, and PipeWire links them by name only.
  seedOutputGroups([{ id: 1, name: 'Out', channels: 2 }]);
  const vban = (id: number, name: string, mode: string, enabled = true) =>
    ({ id, name, mode, enabled, ip: '192.0.2.10', port: 6980, channels: 2, rate: 48000, format: 'S16LE' });
  const saved = await request.post('/api/pipewire/vban/instances', { data: { instances: [
    vban(1, 'Stage Left', 'receive'), vban(2, 'Sender', 'send'), vban(3, 'Spare', 'receive', false)] } });
  expect(saved.ok(), await saved.text()).toBe(true);
  const applied = await request.post('/api/pipewire/vban/apply', { timeout: 120_000 });
  expect(applied.ok(), await applied.text()).toBe(true);
  await settleAfterApply(request);
  const node = readFile(`${CONFIG}/pipewire-vban.conf`).match(/node\.name\s*=\s*"([^"]*stage[^"]*)"/)?.[1];
  expect(node, 'the receive stream has no node.name').toBeTruthy();

  const conf = await applyInputGroups(request, [{ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1], members: [
    { type: 'vban_receive', name: '', instanceId: 1, volume: 40 },
    // Nothing to hear from: a sender, one that is off, one that is gone.
    { type: 'vban_receive', instanceId: 2 }, { type: 'vban_receive', instanceId: 3 }, { type: 'vban_receive', instanceId: 9 }] }]);
  const loop = loopbackOf(conf, 'Stage Left (VBAN)');
  expect(value(loop.slice(loop.indexOf('capture.props')), 'node.target')).toBe(`"${node}"`);
  expect(value(loop, 'channelmix.volume')).toBe('0.4');
  expect(conf.match(/libpipewire-module-loopback/g)).toHaveLength(1);
});

// A half-scale 440 Hz tone linked into every input of `source` while `sink`'s
// monitor is recorded: the peaks of its left and right, as fractions of full
// scale.
function sidesFrom(source: string, sink: string): number[] {
  const tone = '/tmp/fpp-tests-sides-tone.wav', heard = '/tmp/fpp-tests-sides.wav';
  pw(`python3 -c "import math,struct,wave; w=wave.open('${tone}','wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(48000); ` +
    `w.writeframes(b''.join(struct.pack('<h', int(16384*math.sin(2*math.pi*440*i/48000))) for i in range(48000*8)))"`);
  pw(`setsid nohup pw-cat -p --target 0 -P '{ node.name=fpp_tests_tone }' ${tone} > /dev/null 2>&1 < /dev/null &`);
  try {
    return JSON.parse(pw(`for i in $(seq 50); do pw-link -o | grep -q '^fpp_tests_tone:' && break; sleep 0.1; done; ` +
      `for p in $(pw-link -i | grep '^${source}:'); do pw-link fpp_tests_tone:output_MONO "$p"; done; ` +
      `timeout -s INT 2.5 pw-record --target ${sink} -P stream.capture.sink=true --rate 48000 --channels 2 --format s16 ${heard} > /dev/null 2>&1; ` +
      `python3 -c "import struct; d=open('${heard}','rb').read()[44:]; n=len(d)//4*2; v=struct.unpack('<%dh'%n, d[:n*2]); ` +
      `print([max(map(abs, v[c::2]))/32768 for c in (0,1)])"`));
  } finally {
    pw(`pkill -x pw-cat; rm -f ${tone} ${heard}; true`);
  }
}

test("a member's channel map is the one picked, not the one its widths suggest", async ({ request }) => {
  seedOutputGroups([{ id: 1, name: 'Out', channels: 2 }]);
  const map = (sourceChannels: unknown, groupChannels: unknown) => ({ sourceChannels, groupChannels });
  const conf = await applyInputGroups(request, [{ id: 1, name: 'Bus', enabled: true, channels: 2, outputs: [1], members: [
    { type: 'pw_source', name: 'Swapped', nodeName: 'fpp_tests_a', channels: 2, channelMapping: map(['FL', 'FR'], ['FR', 'FL']) },
    { type: 'pw_source', name: 'OneSide', nodeName: 'fpp_tests_b', channels: 1, channelMapping: map(['MONO'], ['FR']) },
    { type: 'pw_source', name: 'Broken', nodeName: 'fpp_tests_c', channels: 1, channelMapping: map('MONO', []) }] }]);
  const ends = (label: string) => {
    const loop = loopbackOf(conf, label);
    const at = loop.indexOf('playback.props');
    return [loop.slice(0, at), loop.slice(at)].map((b) => value(b, 'audio.position'));
  };
  expect(ends('Swapped')).toEqual(['[ FL FR ]', '[ FR FL ]']);
  expect(ends('OneSide')).toEqual(['[ MONO ]', '[ FR ]']);
  // Edited by hand into something that is no map: as with none.
  expect(ends('Broken')).toEqual(['[ MONO ]', '[ FL FR ]']);

  // Heard: a tone in the mono source comes out on the right alone.
  loadGeneratedConf([standInNode('fpp_group_out'), standInNode('fpp_tests_a', { mediaClass: 'Audio/Source/Virtual' }),
    standInNode('fpp_tests_b', { mediaClass: 'Audio/Source/Virtual', positions: ['MONO'] })], ['fpp_input_bus', 'fpp_tests_b']);
  await expect.poll(() => reaches(graph(), 'fpp_tests_b', 'fpp_group_out'), { message: describe(graph()) }).toBe(true);
  const [left, right] = sidesFrom('fpp_tests_b', 'fpp_group_out');
  expect(right).toBeGreaterThan(0.2);
  expect(left).toBe(0);
});

test("every band of a mix bus's EQ is heard on its output group", async ({ request }) => {
  seedOutputGroups([{ id: 1, name: 'Out', channels: 2 }]);
  // Each takes 6 dB off at the 440 Hz peakThrough() plays.
  const cut = { type: 'bq_peaking', freq: 440, gain: -6, q: 1 };
  const bus = (id: number, name: string, bands: unknown[]) => ({ id, name, enabled: true, channels: 2, outputs: [1],
    effects: { eq: { enabled: true, bands } }, members: [{ type: 'fppd_stream', sourceId: `fppd_stream_${id}` }] });
  const conf = await applyInputGroups(request, [bus(1, 'Cut', [cut, cut, cut]), bus(2, 'Plain', [{ ...cut, gain: 0 }])]);
  expect(conf).toContain('node.name = "fpp_fx_ig_1"');
  loadGeneratedConf([standInNode('fpp_group_out')], ['fpp_input_cut', 'fpp_input_plain']);
  for (const from of ['fpp_input_cut', 'fpp_input_plain']) {
    await expect.poll(() => reaches(graph(), from, 'fpp_group_out'), { message: describe(graph()) }).toBe(true);
  }
  const plain = peakThrough('fpp_input_plain', 'fpp_group_out');
  const cutBy18 = peakThrough('fpp_input_cut', 'fpp_group_out');
  expect(plain).toBeGreaterThan(0.4);
  expect(cutBy18 / plain).toBeGreaterThan(0.1);
  expect(cutBy18 / plain).toBeLessThan(0.16);
});
