import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';

// /json/*: the WLED-compatible JSON shim (www/json/), which shows the player
// to the WLED apps as a WLED node with one segment per overlay model.  The
// shim asks the player's own API for the models, effects and status, and
// turns a segment's on/off into the model's overlay state.  run-web.sh's
// player has one overlay model, fpp-tests-matrix (10x5).

test.skip(!container, 'needs the overlay model run-web.sh seeds the player with');

const MODEL = 'fpp-tests-matrix';

async function command(request: APIRequestContext, name: string, ...args: string[]) {
  const r = await request.post('/api/command', { data: { command: name, args } });
  expect(r.ok(), await r.text()).toBe(true);
}
const modelState = async (request: APIRequestContext) =>
  (await (await request.get(`/api/overlays/model/${MODEL}`)).json()).isActive;
async function json(request: APIRequestContext, path: string) {
  const r = await request.get(path);
  expect(r.ok()).toBe(true);
  expect(r.headers()['content-type']).toBe('application/json');
  // Any page may call it: the apps' web views do.
  expect(r.headers()['access-control-allow-origin']).toBe('*');
  return r.json();
}

let uiLevel = '0';
let description = '';
test.beforeEach(async ({ request }) => {
  uiLevel = String((await (await request.get('/api/settings/uiLevel')).json()).value ?? '0');
  description = String((await (await request.get('/api/settings/HostDescription')).json()).value ?? '');
  // No description, whatever an earlier spec left: the node is then named by
  // the host name.  fppd has the setting at once, but /fppd/status keeps its
  // identity part (host_description with it) for up to a second, so a
  // description set just before -- the Stage Left test's -- can still be what
  // the shim is told.  Wait until the status says none.
  await request.put('/api/settings/HostDescription?skipBackup=1', { data: '' });
  await expect.poll(async () => (await (await request.get('/api/system/status')).json()).host_description,
    { timeout: 3000 }).toBe('');
  await request.put('/api/settings/uiLevel', { data: '3' });
});
test.afterEach(async ({ request }) => {
  await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Stop Effects');
  await request.put(`/api/overlays/model/${MODEL}/state`, { data: { State: 0 } });
  await request.put('/api/settings/HostDescription?skipBackup=1', { data: description });
  await request.put('/api/settings/uiLevel', { data: uiLevel || '0' });
});

test("/json/info describes the player as a WLED node: its name, version, address and the models' pixels", async ({ request }) => {
  const status = await (await request.get('/api/system/status')).json();
  const effects = await json(request, '/json/eff');
  const info = await json(request, '/json/info');
  // WLED clients decide by ver whether they support a node and what it sends,
  // so it is the WLED version the shim behaves like; FPP's own is in release.
  expect(info).toMatchObject({ brand: 'FPP', product: 'FalconPlayer', ver: '0.15.4', release: status.version, arch: status.platform,
    fxcount: effects.length, palcount: 1, ws: -1 });
  // The pixels are the overlay models': one 10x5 model, one segment.
  expect(info.leds).toMatchObject({ count: 50, maxseg: 1, seglc: [1] });
  // The MAC is eth0's, as WLED gives it: lower case, no colons.
  const mac = inPlayer('cat', '/sys/class/net/eth0/address').trim();
  expect(info.mac).toBe(mac.replace(/:/g, '').toLowerCase());
  expect(info.ip).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  // Named by the host description when there is a real one, else by the
  // host name: the default description, "FPP", says less, and so does none.
  // beforeEach waited for the status to report the cleared setting.
  expect(status.host_description).toBe('');
  expect(info.name).toBe(status.host_name);
});

test('/json/info is named by a host description set since fppd started', async ({ request }) => {
  // The description comes from fppd's status, which reports the current
  // HostDescription, so a new one shows without a restart: within a second,
  // as the status rebuilds its identity part at most once a second.
  await request.put('/api/settings/HostDescription?skipBackup=1', { data: 'Stage Left' });
  await expect.poll(async () => (await json(request, '/json/info')).name, { timeout: 3000 }).toBe('Stage Left');
});

test('/json/state has a segment per overlay model, on while it is enabled, with the effect it runs', async ({ request }) => {
  const state = await json(request, '/json/state');
  expect(state.on).toBe(false);
  expect(state.seg).toHaveLength(1);
  expect(state.seg[0]).toMatchObject({ id: 0, n: MODEL, start: 0, stop: 50, len: 50, on: false, fx: 0, sel: true });

  // An effect running on the model: the segment is on, its fx is the effect's
  // index in /json/eff.
  const effects = await json(request, '/json/eff');
  // The player's own list, bar a retired effect's place, kept as "RSVD".
  expect(effects.filter((e: string) => e !== 'RSVD')).toEqual(await (await request.get('/api/overlays/effects')).json());
  const desc = await (await request.get('/api/overlays/effects/Bars')).json();
  await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Bars', ...desc.args.map((a: any) => String(a.default ?? '')));
  await expect.poll(async () => (await json(request, '/json/state')).seg[0]).toMatchObject({ on: true, fx: effects.indexOf('Bars') });
  expect((await json(request, '/json/state')).on).toBe(true);

  // /json is the same state, info and effects in one, and the one palette.
  const all = await json(request, '/json');
  expect(Object.keys(all)).toEqual(['state', 'info', 'effects', 'palettes']);
  expect(all.state.seg[0]).toMatchObject({ n: MODEL, on: true });
  expect(all.effects).toEqual(effects);
  expect(all.palettes).toEqual(['Default']);
});

test('a segment turned on or off through /json/state enables or disables its model', async ({ request }) => {
  // Regression: c5fee66fd; "t" is 23e84b7ef.
  const post = async (body: unknown) => {
    const r = await request.post('/json/state', { data: body });
    expect(r.ok()).toBe(true);
    return r.json();
  };
  // A segment by id; the answer is the state after it.
  let state = await post({ seg: [{ id: 0, on: true }] });
  expect(state.seg[0].on).toBe(true);
  expect(await modelState(request)).toBe(1);
  // The whole node off: every model.
  state = await post({ on: false });
  expect(state.on).toBe(false);
  expect(await modelState(request)).toBe(0);
  state = await post({ on: true });
  expect(await modelState(request)).toBe(1);
  // "t" is the other way from now.
  expect((await post({ on: 't' })).on).toBe(false);
  expect((await post({ seg: [{ id: 0, on: 't' }] })).on).toBe(true);
  // A segment that is not there, a segment change with no on or effect in it,
  // and a body that is not JSON change nothing, and still answer with the state.
  await post({ on: false });
  for (const body of [{ seg: [{ id: 5, on: true }] }, { seg: [{ id: 0, sx: 3 }] }]) {
    expect((await post(body)).seg[0].on).toBe(false);
  }
  const bad = await request.post('/json/state', { data: 'not json', headers: { 'Content-Type': 'application/json' } });
  expect(bad.ok()).toBe(true);
  expect((await bad.json()).seg[0].n).toBe(MODEL);
  expect(await modelState(request)).toBe(0);

  // The apps' preflight is answered.
  const pre = await request.fetch('/json/state', { method: 'OPTIONS' });
  expect(pre.ok()).toBe(true);
  expect(pre.headers()['access-control-allow-origin']).toBe('*');
});

const running = async (request: APIRequestContext) =>
  ((await (await request.get('/api/overlays/running')).json()) as any[]).find((m) => m.Name === MODEL || m.model?.Name === MODEL)?.effect;

test("an effect picked by its number in /json/eff starts, with its speed and brightness, and shows under that number", async ({ request }) => {
  // Regression: c5fee66fd.
  const effects: string[] = await json(request, '/json/eff');
  // The numbers after a retired effect's were one less here than in fppd, so
  // the app started the wrong one: the last effect is after all of those.
  expect(effects, 'the control: an effect was retired').toContain('RSVD');
  const last = effects.length - 1;
  const post = async (body: unknown) => expect((await request.post('/json/state', { data: body })).ok()).toBe(true);
  await post({ seg: [{ id: 0, fx: last }] });
  await expect.poll(async () => (await running(request))?.name).toBe(effects[last]);
  expect((await json(request, '/json/state')).seg[0]).toMatchObject({ on: true, fx: last });

  // One segment on its own, not in a list, is WLED's too.
  await post({ seg: { id: 0, fx: effects.indexOf('WLED - Rainbow'), sx: 200, bri: 90 } });
  await expect.poll(async () => running(request)).toMatchObject({ name: 'WLED - Rainbow', speed: 200, brightness: 90 });
});

test('a model turned off with an effect attached is reported as off, and "t" and T=2 turn it on again', async ({ request }) => {
  const effects: string[] = await json(request, '/json/eff');
  const post = async (body: unknown) => expect((await request.post('/json/state', { data: body })).ok()).toBe(true);
  await post({ seg: [{ id: 0, fx: effects.indexOf('WLED - Rainbow') }] });
  await expect.poll(() => modelState(request)).toBe(1);
  // Off, it keeps its effect: that must not count as on.
  for (const body of [{ on: 't' }, { seg: [{ id: 0, on: 't' }] }]) {
    await post(body);
    expect(await modelState(request)).toBe(0);
    const state = await json(request, '/json/state');
    expect(state.on).toBe(false);
    expect(state.seg[0]).toMatchObject({ on: false, fx: effects.indexOf('WLED - Rainbow') });
    // fppd's own answer, which the apps' WebSocket gets too.
    const fppds = JSON.parse(inPlayer('curl', '-s', 'http://127.0.0.1:32327/json/state'));
    expect(fppds.on).toBe(false);
    expect(fppds.seg[0]).toMatchObject({ on: false, fx: effects.indexOf('WLED - Rainbow') });
    await post(body);
    expect(await modelState(request)).toBe(1);
    expect((await json(request, '/json/state')).on).toBe(true);
  }
  // /win's toggle, the same.
  for (const now of [0, 1]) {
    expect((await request.get('/win?T=2')).ok()).toBe(true);
    expect(await modelState(request)).toBe(now);
  }
});

test('effect 0 leaves a model on when it is sent with "on" and there is nothing to stop, and clears it when sent alone', async ({ request }) => {
  // Regression: 23e84b7ef, once c5fee66fd passed it on to fppd.
  const post = async (body: unknown) => expect((await request.post('/json/state', { data: body })).ok()).toBe(true);
  await post({ seg: [{ id: 0, on: true }] });
  // What the state says of such a model, sent back as a client restoring it does.
  const seg = (await json(request, '/json/state')).seg[0];
  expect(seg).toMatchObject({ id: 0, on: true, fx: 0 });
  await post({ seg: [{ id: 0, on: true, fx: 0 }] });
  // Stopping takes a frame or two.
  await new Promise((r) => setTimeout(r, 700));
  expect(await modelState(request)).toBe(1);
  // "Stop Effects" picked by itself also takes down a picture left up.
  await post({ seg: [{ id: 0, fx: 0 }] });
  await expect.poll(() => modelState(request)).toBe(0);
});

test("a brightness or colour without an effect leaves one of FPP's own effects as it is", async ({ request }) => {
  // Regression: 23e84b7ef.
  await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Color Fade', '#0000FF', '10000', '10000');
  const before = await running(request);
  expect(before).toMatchObject({ name: 'Color Fade', fadeIn: 10000 });
  const r = await request.post('/json/state', { data: { seg: [{ id: 0, bri: 90, col: [[0, 255, 0]] }] } });
  expect(r.ok()).toBe(true);
  // Started again it had no fades, so it ended at once and turned the model off.
  await new Promise((r) => setTimeout(r, 700));
  expect(await running(request)).toMatchObject(before);
  expect(await modelState(request)).toBe(1);
});

test('a colour sent through /json/state reaches the effect that is running', async ({ request }) => {
  // Regression: c5fee66fd.
  const effects: string[] = await json(request, '/json/eff');
  const post = async (body: unknown) => expect((await request.post('/json/state', { data: body })).ok()).toBe(true);
  await post({ seg: [{ id: 0, fx: effects.findIndex((e) => e.includes('Android')), bri: 255, col: [[255, 0, 0]] }] });
  await expect.poll(async () => running(request)).toMatchObject({ color1: 0xff0000 });
  await post({ seg: [{ id: 0, col: [[0, 0, 255]] }] });
  await expect.poll(async () => running(request)).toMatchObject({ name: expect.stringContaining('Android'), color1: 0x0000ff });
});

test('the palette, node and live endpoints answer as a WLED node with none of those does', async ({ request }) => {
  expect(await json(request, '/json/pal')).toEqual(['Default']);
  expect(await json(request, '/json/nodes')).toEqual([]);
  expect(await json(request, '/json/live')).toEqual({ leds: [], n: 1 });
  const palx = await json(request, '/json/palx');
  expect(palx.m).toBe(0);
  expect(palx.p).toBeDefined();
});

test("/json/palx gives its palettes as WLED does, keyed by the palette's id", async ({ request }) => {
  // WLED answers {"m":..,"p":{"0":[...],...}}, an object keyed by palette id,
  // and so does the shim, even for the one palette.
  const palx = await json(request, '/json/palx');
  expect(Array.isArray(palx.p)).toBe(false);
  expect(palx.p['0']).toEqual([[0, 255, 255, 255], [255, 255, 255, 255]]);
});

// /win: WLED's older HTTP API (www/win/index.php), which answers every
// request with an XML status frame and takes the power from T=.
test('/win answers with the XML status frame, and T= turns every model off, on or over', async ({ request }) => {
  const win = async (query = '') => {
    const r = await request.get(`/win${query}`);
    expect(r.ok()).toBe(true);
    expect(r.headers()['content-type']).toBe('text/xml; charset=utf-8');
    expect(r.headers()['access-control-allow-origin']).toBe('*');
    expect(r.headers()['cache-control']).toContain('no-store');
    return r.text();
  };
  const field = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => m[1]);

  // Off: no brightness, the one segment's colours, the node's name.
  let xml = await win();
  expect(xml.startsWith('<?xml version="1.0" ?>\n<vs>\n')).toBe(true);
  expect(xml.trimEnd().endsWith('</vs>')).toBe(true);
  const status = await (await request.get('/api/system/status')).json();
  expect(field(xml, 'ac')).toEqual(['0']);
  expect(field(xml, 'cl')).toEqual(['255', '255', '255']);
  expect(field(xml, 'cs')).toEqual(['0', '0', '0']);
  expect(field(xml, 'fx')).toEqual(['0']);
  expect(field(xml, 'ds')).toEqual([status.host_name]);

  // T=1 is on; the frame in the same answer already says so.
  xml = await win('?T=1');
  expect(field(xml, 'ac')).toEqual(['255']);
  expect(await modelState(request)).toBe(1);
  // T=2 is the other way from wherever it is.
  xml = await win('?T=2');
  expect(field(xml, 'ac')).toEqual(['0']);
  expect(await modelState(request)).toBe(0);
  xml = await win('?T=2');
  expect(field(xml, 'ac')).toEqual(['255']);
  expect(await modelState(request)).toBe(1);
  // A brightness alone is accepted and changes nothing.
  xml = await win('?A=10');
  expect(field(xml, 'ac')).toEqual(['255']);
  expect(await modelState(request)).toBe(1);
  // T=0 is off, by POST too.
  const posted = await request.post('/win', { form: { T: '0' } });
  expect(posted.ok()).toBe(true);
  expect(field(await posted.text(), 'ac')).toEqual(['0']);
  expect(await modelState(request)).toBe(0);

  // An effect started with "Enabled" turns its model on, and is the frame's.
  const effects = await json(request, '/json/eff');
  const desc = await (await request.get('/api/overlays/effects/Bars')).json();
  await command(request, 'Overlay Model Effect', MODEL, 'Enabled', 'Bars', ...desc.args.map((a: any) => String(a.default ?? '')));
  await expect.poll(async () => field(await win(), 'fx')).toEqual([String(effects.indexOf('Bars'))]);
  expect(field(await win(), 'ac')).toEqual(['255']);
});
