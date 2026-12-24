import { test, expect } from './fixtures';
import type { Page, WebSocketRoute } from '@playwright/test';
import { container } from './container';
import { settingInFile, setSettingInFile } from './settings-file';
import { requestsSeen } from './waits';

// The Status page's Audio Mixer from its button to its Close button: it reads
// the graph on opening and every two seconds after, asks fppd to meter the
// strips on screen, draws the levels fppd pushes over the status WebSocket,
// and plays one output in the browser with a meter of its own.  What each
// strip shows and writes is pw-mixer*.spec.ts's.  The container has no
// PipeWire, so the graph, fppd's socket and the preview stream are the
// test's; the page, the dialog and what they ask for are the player's.

test.skip(!container, 'sets the media backend inside the run-web.sh container');

let backend: string | undefined;
test.beforeAll(() => {
  backend = settingInFile('MediaBackend');
  setSettingInFile('MediaBackend', 'pipewire');
});
test.afterAll(() => setSettingInFile('MediaBackend', backend));

const READS = ['groups', 'input-groups', 'routing', 'stream/status', 'stream/volumes', 'node-states'];
const AUDIO = '/api/pipewire/audio/';

// Two seconds of a stereo 440 Hz tone at `level` of full scale, as a WAV.
function tone(level: number): Buffer {
  const rate = 48000, n = rate * 2;
  const wav = Buffer.alloc(44 + n * 4);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 4, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.round(32767 * level * Math.sin((2 * Math.PI * 440 * i) / rate));
    wav.writeInt16LE(v, 44 + i * 4); wav.writeInt16LE(v, 46 + i * 4);
  }
  return wav;
}

type Mixer = {
  model: Record<string, any>;            // what each read answers; change it to change the graph
  reads: string[];                       // the reads made, in order
  meters: { nodes: { name: string; sink: boolean }[]; ttl: number }[];
  previews: string[];                    // the nodes a preview was asked for
  preview: { status: number; body: Buffer };
  levels: (l: Record<string, number>) => void;
  failing: boolean;
};

// clock: the test moves the page's timers on (page.clock.runFor).
async function statusPage(page: Page, clock = false): Promise<Mixer> {
  if (clock) await page.clock.install();
  let socket: WebSocketRoute | undefined;
  const m: Mixer = {
    model: {
      groups: { groups: [{ id: 1, name: 'Yard', enabled: true, volume: 60, members: [{ cardId: 'Card1', volume: 70 }] }] },
      'input-groups': { inputGroups: [] },
      routing: { matrix: [] },
      'stream/status': { slots: [{ slot: 1, status: 'playing', nodeName: 'fppd_stream_1', mediaFilename: 'song.mp3' }] },
      'stream/volumes': { slots: { 1: 90 } },
      // The card's own stage is not in the graph.
      'node-states': { nodes: { fpp_group_yard: 'running', fppd_stream_1: 'running' }, entities: { 'sink:fpp_group_yard': 'running' } },
    },
    reads: [], meters: [], previews: [], preview: { status: 200, body: tone(0.5) }, failing: false,
    levels: (l) => socket!.send(JSON.stringify({ type: 'snapshot', data: { levels: l } })),
  };
  await page.routeWebSocket('**/fppdws', (ws) => { socket = ws; });
  await page.route((u) => u.pathname.startsWith(AUDIO), (r) => {
    const url = new URL(r.request().url());
    const what = url.pathname.slice(AUDIO.length);
    if (what === 'meters') {
      m.meters.push(r.request().postDataJSON());
      return r.fulfill({ json: { status: 'OK' } });
    }
    if (what === 'preview') {
      m.previews.push(url.searchParams.get('node') ?? '');
      return r.fulfill({ status: m.preview.status, contentType: 'audio/wav', body: m.preview.body });
    }
    if (READS.includes(what) && r.request().method() === 'GET') {
      m.reads.push(what);
      return m.failing ? r.fulfill({ status: 500, json: {} }) : r.fulfill({ json: m.model[what] });
    }
    return r.fulfill({ json: { status: 'OK' } });
  });
  await page.goto('/index.php');
  await page.evaluate(() => localStorage.removeItem('pwMixerOpenSections'));
  await expect.poll(() => socket !== undefined, { timeout: 15_000 }).toBe(true);
  return m;
}

const dialog = (page: Page) => page.locator('#pipewireMixerDialog');
const strip = (page: Page, id: string) => page.locator('.pw-mixer-strip', { has: page.locator(`#${id}`) });

async function openMixer(page: Page) {
  await page.getByRole('button', { name: 'OpenAudioMixer' }).locator('visible=true').first().click();
  await expect(page.locator('#pwm_group_0')).toBeVisible();
}

async function closeMixer(page: Page) {
  await dialog(page).locator('.modal-footer').getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toBeHidden();
}

test('the Audio Mixer opens on the levels as they are, and follows them until it is closed', async ({ page }) => {
  const m = await statusPage(page, true);
  expect(m.reads, 'the graph is read with no mixer open').toEqual([]);
  await openMixer(page);
  expect([...new Set(m.reads)].sort()).toEqual([...READS].sort());
  await expect(page.locator('#pwm_group_0')).toHaveValue('60');
  await expect(page.locator('#pwm_member_0_0')).toHaveValue('70');
  await expect(page.locator('#pwm_slot_1')).toHaveValue('90');

  // A level changed elsewhere, and a song that ended.
  m.model.groups.groups[0].volume = 25;
  m.model['stream/status'].slots[0] = { slot: 1, status: 'idle', nodeName: 'fppd_stream_1' };
  await expect(page.locator('#pwm_group_0')).toHaveValue('25');
  await expect(strip(page, 'pwm_slot_1')).toContainText('Idle');

  await closeMixer(page);
  await requestsSeen(page);
  const reads = m.reads.length;
  await page.clock.runFor(4500); // two polls' time
  await requestsSeen(page);
  expect(m.reads.length, 'the closed mixer goes on reading the graph').toBe(reads);
});

test('a mixer that cannot read the graph says so, and recovers when it can', async ({ page }) => {
  const m = await statusPage(page);
  m.failing = true;
  await page.getByRole('button', { name: 'OpenAudioMixer' }).locator('visible=true').first().click();
  await expect(page.locator('#pwMixerBody')).toContainText('Could not read the PipeWire graph');
  m.failing = false;
  await expect(page.locator('#pwm_group_0')).toHaveValue('60');
  await expect(page.locator('#pwMixerBody')).not.toContainText('Could not read');
});

test('a hidden tab does not poll the graph, and does again when it is back', async ({ page }) => {
  const m = await statusPage(page, true);
  await openMixer(page);
  const hide = (hidden: boolean) => page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  }, hidden);
  await hide(true);
  // The poll already due when it was hidden may still go.
  await page.clock.runFor(2200);
  await requestsSeen(page);
  const reads = m.reads.length;
  await page.clock.runFor(4500);
  await requestsSeen(page);
  expect(m.reads.length, 'a hidden tab polled').toBe(reads);
  m.model.groups.groups[0].volume = 45;
  await hide(false);
  await expect(page.locator('#pwm_group_0')).toHaveValue('45');
});

test('fppd is asked to meter the strips on screen, and to stop when the mixer closes', async ({ page }) => {
  const m = await statusPage(page);
  await openMixer(page);
  // Not the card's stage, which is not in the graph: fppd would meter the
  // default sink in its place.
  const all = { nodes: [{ name: 'fppd_stream_1', sink: false }, { name: 'fpp_group_yard', sink: true }], ttl: 6000 };
  await expect.poll(() => m.meters.at(-1), { timeout: 10_000 }).toEqual(all);
  // Kept alive: asked again before the six seconds are up.
  const asked = m.meters.length;
  await expect.poll(() => m.meters.length, { timeout: 5_500 }).toBeGreaterThan(asked);

  // A closed section is not metered.
  await page.getByRole('button', { name: /Media Stream Slots/ }).click();
  await expect.poll(() => m.meters.at(-1)?.nodes, { timeout: 10_000 }).toEqual([{ name: 'fpp_group_yard', sink: true }]);

  await closeMixer(page);
  await expect.poll(() => m.meters.at(-1)).toEqual({ nodes: [], ttl: 0 });
});

test('the level bars show what fppd measures, hot above 90, and fall to nothing without it', async ({ page }) => {
  const m = await statusPage(page);
  await openMixer(page);
  const bar = (id: string) => strip(page, id).locator('.pw-mixer-meter-fill');
  // A poll draws the strips again, with their bars empty until the next
  // levels, so fppd's ten a second are played.
  let levels: Record<string, number> = { fpp_group_yard: 42, fppd_stream_1: 95 };
  const timer = setInterval(() => m.levels(levels), 100);
  try {
    await expect(bar('pwm_group_0')).toHaveAttribute('style', /width: 42%/);
    await expect(bar('pwm_group_0')).not.toHaveClass(/pw-mixer-meter-hot/);
    await expect(bar('pwm_slot_1')).toHaveAttribute('style', /width: 95%/);
    await expect(bar('pwm_slot_1')).toHaveClass(/pw-mixer-meter-hot/);
    levels = { fpp_group_yard: 91 };
    await expect(bar('pwm_group_0')).toHaveClass(/pw-mixer-meter-hot/);
    await expect(bar('pwm_slot_1')).toHaveAttribute('style', /width: 0%/);
    await expect(bar('pwm_slot_1')).not.toHaveClass(/pw-mixer-meter-hot/);
  } finally {
    clearInterval(timer);
  }
});

test('Listen plays the output in the browser with its level, one at a time, until stopped', async ({ page }) => {
  const m = await statusPage(page);
  await openMixer(page);
  const host = page.locator('#pwMixerPreviewHost');
  const audio = host.locator('audio');
  const playing = () => audio.evaluate((a: HTMLAudioElement) => !a.paused && a.currentTime > 0);
  const level = () => host.locator('.pw-mixer-meter-fill').evaluate((e) => parseFloat((e as HTMLElement).style.width) || 0);

  await strip(page, 'pwm_group_0').getByRole('button', { name: 'Listen to Yard in the browser' }).click();
  await expect(host).toContainText('Previewing fpp_group_yard');
  await expect.poll(playing, { timeout: 10_000 }).toBe(true);
  expect(m.previews).toContain('fpp_group_yard');
  await expect(host.locator('#pwMixerPreviewNote')).toHaveText('');
  // Half scale is -9 dB RMS: 85 of the bar's 60 dB.
  await expect.poll(level).toBeGreaterThan(80);
  expect(await level()).toBeLessThan(90);

  // Another strip takes over, and its button is the one that stops it.
  m.previews.length = 0;
  await strip(page, 'pwm_slot_1').getByRole('button', { name: 'Listen to Slot 1 in the browser' }).click();
  await expect(host).toContainText('Previewing fppd_stream_1');
  await expect(audio).toHaveCount(1);
  await expect(strip(page, 'pwm_group_0').getByRole('button', { name: 'Listen to Yard in the browser' })).toBeVisible();
  await expect.poll(() => m.previews).toContain('fppd_stream_1');
  expect(m.previews).not.toContain('fpp_group_yard');
  await strip(page, 'pwm_slot_1').getByRole('button', { name: 'Stop listening to Slot 1' }).click();
  await expect(host).toBeEmpty();
  await expect(strip(page, 'pwm_slot_1').getByRole('button', { name: 'Listen to Slot 1 in the browser' })).toBeVisible();
});

test('closing the mixer stops the preview, and a stream that fails says so', async ({ page }) => {
  const m = await statusPage(page);
  await openMixer(page);
  const host = page.locator('#pwMixerPreviewHost');
  const listen = strip(page, 'pwm_group_0').getByRole('button', { name: 'Listen to Yard in the browser' });
  await listen.click();
  const audio = await host.locator('audio').elementHandle();
  await expect.poll(() => audio!.evaluate((a: HTMLAudioElement) => a.currentTime), { timeout: 10_000 }).toBeGreaterThan(0);
  await closeMixer(page);
  // The element is gone with its source: its connection is what holds the
  // player's encoder open.
  await expect.poll(() => audio!.evaluate((a: HTMLAudioElement) => [a.paused, a.hasAttribute('src'), a.isConnected])).toEqual([true, false, false]);

  m.preview = { status: 500, body: Buffer.from('no such sink') };
  await openMixer(page);
  await listen.click();
  await expect(host.locator('#pwMixerPreviewNote')).toHaveText('stream failed');
});
