import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, exists, writeFile } from './pw-helpers';
import { bursts, nodeProps, nullSink, readBinary, record, startPipeWire, stopPipeWire, wavSamples } from './pw-live';
import { putFile } from './settings-file';
import { callPhp, cleanupAsound, fakeCards, standInAplay } from './fake-asound';

// Sync calibration for audio output groups: the click track the audio groups
// page plays into one group's sink to line up its cards' delays, and the
// live delay control those delays are set with.  Played and set against a
// real PipeWire in the player (pw-live.ts), whose null sinks stand in for
// the groups' combine sinks; what reached a sink is recorded off its monitor.

test.skip(!container, 'runs a PipeWire inside the run-web.sh container');

const MUSIC = '/home/fpp/media/music';
const CLICK = `${MUSIC}/fpp_sync_click.wav`;

test.afterEach(async ({ request }) => {
  await request.post('/api/pipewire/audio/sync/stop');
  stopPipeWire();
  cleanupPipeWire();
  inPlayer('rm', '-f', CLICK);
  cleanupAsound();
});

function groupsNamed(...names: string[]) {
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, {
    groups: names.map((name, i) => ({ id: i + 1, name, enabled: true, channels: 2, members: [] })),
  });
}

// Zero crossings in the first 20 ms of a click, which tell 1000 Hz (40) from 600 Hz (24).
function crossings(s: Int16Array, from: number, rate: number) {
  let n = 0;
  for (let i = from + 1; i < from + Math.round(0.02 * rate); i++) if ((s[i - 1] < 0) !== (s[i] < 0)) n++;
  return n;
}

test('the click track is made without ffmpeg or sox, and plays into the chosen group only, until stopped', async ({ request }) => {
  // Regression: 0766ae5f8. The click track was generated with ffmpeg, then
  // sox; a player with neither (FPP's images ship neither) answered "Failed
  // to generate click track" and calibration never started.  The same
  // commit made the loop that repeats it start reliably: it checked for the
  // PID file before that was written, and could end before it played once.
  expect(inPlayer('sh', '-c', 'command -v ffmpeg sox || true').trim(), 'the image has ffmpeg or sox').toBe('');
  groupsNamed('Other', 'Cal');
  startPipeWire({ objects: [nullSink('fpp_group_other'), nullSink('fpp_group_cal')] });

  const r = await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 1 } });
  expect(r.ok(), await r.text()).toBe(true);
  expect(await r.json()).toMatchObject({ status: 'OK', sink: 'fpp_group_cal' });

  // A minute of 16-bit mono 44.1 kHz: a 20 ms click at the top of every
  // second, 1000 Hz and 600 Hz in turn, silence between.
  const wav = readBinary(CLICK);
  expect(wav.toString('ascii', 0, 4) + wav.toString('ascii', 8, 12)).toBe('RIFFWAVE');
  expect({ format: wav.readUInt16LE(20), channels: wav.readUInt16LE(22), rate: wav.readUInt32LE(24), bits: wav.readUInt16LE(34) })
    .toEqual({ format: 1, channels: 1, rate: 44100, bits: 16 });
  const s = wavSamples(wav);
  expect(s.length / 44100).toBeCloseTo(60, 2);
  const starts = bursts(s, 44100);
  expect(starts).toHaveLength(60);
  starts.forEach((t, i) => expect(t, `click ${i}`).toBeCloseTo(i, 1));
  expect([0, 1, 2, 3].map((i) => crossings(s, i * 44100, 44100))).toEqual([39, 23, 39, 23]);

  // And it is what the chosen group's sink hears, a click a second, and the
  // other group hears nothing.  (The track loops, so the two can be
  // recorded one after the other.)
  const heard = bursts(record('fpp_group_cal', 4), 48000);
  expect(heard.length, `clicks at ${heard}`).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < heard.length; i++) expect(heard[i] - heard[i - 1]).toBeCloseTo(1, 1);
  expect(bursts(record('fpp_group_other', 3), 48000), 'clicks reached the other group').toEqual([]);

  const stop = await request.post('/api/pipewire/audio/sync/stop');
  expect(stop.ok(), await stop.text()).toBe(true);
  expect(bursts(record('fpp_group_cal', 2), 48000), 'clicks after Stop').toEqual([]);
});

test('calibration is sent to the chosen group, and an unknown group is refused', async ({ request }) => {
  // Regression: 8511f0327. The click track was handed to fppd's Play Media,
  // which played it wherever fppd's media goes, whatever group the page
  // asked to calibrate, and any group index was taken.  The track is put in
  // place first: before 0766ae5f8 it came from ffmpeg, which the image does
  // not have.  (What the group's sink then hears is checked above; on
  // 8511f0327 itself, with ffmpeg stood in, nothing reached it, and
  // 0766ae5f8 rewrote that playback.)
  const click = Buffer.alloc(44 + 2 * 44100);
  click.write('RIFF', 0); click.writeUInt32LE(click.length - 8, 4); click.write('WAVEfmt ', 8);
  click.writeUInt32LE(16, 16); click.writeUInt16LE(1, 20); click.writeUInt16LE(1, 22);
  click.writeUInt32LE(44100, 24); click.writeUInt32LE(88200, 28); click.writeUInt16LE(2, 32); click.writeUInt16LE(16, 34);
  click.write('data', 36); click.writeUInt32LE(click.length - 44, 40);
  putFile(CLICK, click);
  groupsNamed('Front', 'Back');

  const r = await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 1 } });
  expect(r.ok(), await r.text()).toBe(true);
  expect(await r.json()).toMatchObject({ status: 'OK', sink: 'fpp_group_back' });

  const bad = await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 5 } });
  expect((await bad.json()).status).toBe('ERROR');
});

test('a song from the library plays into the chosen group once, and nothing outside the library does', async ({ request }) => {
  const SONG = 'fpp-tests cal song.wav';
  groupsNamed('Other', 'Cal');
  startPipeWire({ objects: [nullSink('fpp_group_other'), nullSink('fpp_group_cal')] });
  inPlayer('python3', '-c', 'import math,struct,sys,wave\n' +
    'w=wave.open(sys.argv[1],"wb"); w.setnchannels(2); w.setsampwidth(2); w.setframerate(44100)\n' +
    'w.writeframes(b"".join(struct.pack("<hh",*(2*[int(16384*math.sin(2*math.pi*440*i/44100))])) for i in range(44100*4)))', `${MUSIC}/${SONG}`);
  try {
    for (const mediaFile of ['../settings', '../../../../etc/passwd', 'fpp-tests not there.wav', '.']) {
      const r = await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 1, mediaFile } });
      expect(await r.json(), mediaFile).toEqual({ status: 'ERROR', message: `Media file not found: ${mediaFile}` });
    }
    expect(inPlayer('sh', '-c', 'pgrep -x gst-launch-1.0 || true').trim(), 'something is playing').toBe('');

    const r = await request.post('/api/pipewire/audio/sync/start', { data: { groupIndex: 1, mediaFile: SONG } });
    expect(await r.json()).toMatchObject({ status: 'OK', sink: 'fpp_group_cal' });
    expect(bursts(record('fpp_group_cal', 1.5), 48000), 'the song in the chosen group').toHaveLength(1);
    // Four seconds long, and not looped as the click track is.
    await expect.poll(() => inPlayer('sh', '-c', 'pgrep -x gst-launch-1.0 || true').trim(), { timeout: 15_000 }).toBe('');
    expect(bursts(record('fpp_group_cal', 1.5), 48000), 'the song started again').toEqual([]);
    expect(exists(CLICK), 'a click track was made for a song').toBe(false);
  } finally {
    inPlayer('rm', '-f', `${MUSIC}/${SONG}`);
  }
});

test("a card's delay is changed on its running filter-chain without a restart", async ({ request }) => {
  // Feature: 5fa712a8a. Calibrating group timings: each member gets a delay
  // stage in its filter-chain (fpp_fx_g<group>_<card>), and POST
  // /api/pipewire/audio/delay/update moves it live through pw-cli set-param
  // while the click track plays.  The filter-chain is the shape FPP
  // generates for a member's delay.
  const delay = (ch: string) => `{ type = builtin label = delay name = delay_${ch} config = { "max-delay" = 2.0 } control = { "Delay (s)" = 0.0 } }`;
  startPipeWire({
    objects: [nullSink('fpp_alsa_s3')],
    modules: [`{ name = libpipewire-module-filter-chain args = { node.description = "FX: S3"
      filter.graph = { nodes = [ ${delay('l')} ${delay('r')} ] inputs = [ "delay_l:In" "delay_r:In" ] outputs = [ "delay_l:Out" "delay_r:Out" ] }
      capture.props = { node.name = "fpp_fx_g1_s3" media.class = Audio/Sink audio.channels = 2 audio.position = [ FL FR ] }
      playback.props = { node.name = "fpp_fx_g1_s3_out" node.passive = true target.object = "fpp_alsa_s3" audio.channels = 2 audio.position = [ FL FR ] } } }`],
    waitFor: ['fpp_fx_g1_s3', 'fpp_fx_g1_s3_out'],
  });
  const delays = () => {
    const list: unknown[] = nodeProps('fpp_fx_g1_s3').params ?? [];
    const out: Record<string, number> = {};
    for (let i = 0; i + 1 < list.length; i += 2) out[String(list[i])] = Math.round(Number(list[i + 1]) * 1000) / 1000;
    return out;
  };
  expect(delays()['delay_l:Delay (s)'], JSON.stringify(nodeProps('fpp_fx_g1_s3'))).toBe(0);

  const r = await request.post('/api/pipewire/audio/delay/update', { data: { groupId: 1, cardId: 'S3', delayMs: 250, channels: 2 } });
  expect(r.ok(), await r.text()).toBe(true);
  expect((await r.json()).status).toBe('OK');
  await expect.poll(delays).toMatchObject({ 'delay_l:Delay (s)': 0.25, 'delay_r:Delay (s)': 0.25 });
});

// Generate the output groups conf for a group whose one card has EQ and a
// delay, with the generator Apply runs (GeneratePipeWireGroupsConfig, under
// PHP's CLI with the card in a fake /proc/asound: fake-asound.ts), and load
// it into the test's PipeWire as a player's does at its restart.  The card
// is card 1, "S3"; its sink is both FPP's own adapter (fpp_alsa_s3 at hw:S3,
// what Apply resolves it to now) and the older alsa_output.fpp_card1 name
// the generator looked for before -- null sinks either way.  The member's
// filter-chain was fpp_eq_g<group>_<card> until it took on the delay and
// became fpp_fx_.  Returns its node name and a reader for its controls.
async function generateFilterChain() {
  const groups = [{ id: 1, name: 'Yard', enabled: true, channels: 2, members: [{ cardId: 'S3', cardName: 'S3', channels: 2, delayMs: 100,
    eq: { enabled: true, bands: [{ type: 'bq_peaking', freq: 1000, q: 1, gain: 0 }] } }] }];
  const sinks = [nullSink('fpp_alsa_s3', { 'api.alsa.path': 'hw:S3' }), nullSink('alsa_output.fpp_card1')];
  fakeCards();
  standInAplay();
  startPipeWire({ objects: sinks });
  const generated = callPhp('GeneratePipeWireGroupsConfig', groups);
  const conf: string = typeof generated === 'string' ? generated : generated.conf;
  const fx = conf.match(/node\.name = "(fpp_(?:fx|eq)_g1_s3)"/)?.[1];
  expect(fx, `no filter-chain for the card in the generated conf:\n${conf}`).toBeTruthy();
  writeFile('/etc/pipewire/pipewire.conf.d/97-fpp-tests-groups.conf', conf);
  startPipeWire({ objects: sinks, waitFor: ['fpp_group_yard', fx!] });
  const params = () => {
    const list: unknown[] = nodeProps(fx!).params ?? [];
    const out: Record<string, number> = {};
    for (let i = 0; i + 1 < list.length; i += 2) out[String(list[i])] = Math.round(Number(list[i + 1]) * 1000) / 1000;
    return out;
  };
  return { fx: fx!, params };
}

test("the EQ filter-chain FPP generates for a card loads in PipeWire and is tuned live", async ({ request }) => {
  // Feature: 7a5b37368. A member's EQ is a filter-chain in the generated
  // conf, between the group and the card, and eq/update tunes it live.
  const { params } = await generateFilterChain();
  expect(params()).toMatchObject({ 'eq_l_0:Freq': 1000, 'eq_r_0:Freq': 1000, 'eq_l_0:Gain': 0 });
  const eq = await request.post('/api/pipewire/audio/eq/update', {
    data: { groupId: 1, cardId: 'S3', channels: 2, bands: [{ freq: 2500, q: 2, gain: 6 }] } });
  expect((await eq.json()).status).toBe('OK');
  await expect.poll(params).toMatchObject({ 'eq_l_0:Freq': 2500, 'eq_l_0:Gain': 6, 'eq_r_0:Gain': 6 });
});

test("the card's generated filter-chain carries its delay, and delay/update moves it live", async ({ request }) => {
  // Feature: 5fa712a8a. Every member's filter-chain gets a delay stage at
  // its saved delay, so calibration can move it without a restart.
  const { fx, params } = await generateFilterChain();
  expect(fx).toBe('fpp_fx_g1_s3');
  expect(params()).toMatchObject({ 'delay_l:Delay (s)': 0.1, 'delay_r:Delay (s)': 0.1 });
  const d = await request.post('/api/pipewire/audio/delay/update', { data: { groupId: 1, cardId: 'S3', delayMs: 250, channels: 2 } });
  expect((await d.json()).status).toBe('OK');
  await expect.poll(params).toMatchObject({ 'delay_l:Delay (s)': 0.25, 'delay_r:Delay (s)': 0.25 });
});
