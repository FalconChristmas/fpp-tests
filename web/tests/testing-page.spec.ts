import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';

import { container, inPlayer } from './container';

// The Display Testing page (testing.php): the Channel Testing tab's RGB test
// patterns and the Channel Fader (DMX) tab.  Each starts a test in fppd with
// a Test Start command; fppd's /api/testmode, the test it is running, is the
// receiving end, and for the fader so is what fppd then puts on the wire: a
// DDP output carries channels 1-150 to a receiver in the player, which keeps
// the last frame it was sent.

const MODEL = 'fpp-tests-matrix';
const FRAME = '/tmp/fpp-tests-ddp-frame.json';
const PIDFILE = '/tmp/fpp-tests-ddp.pid';
// Keeps the channel data of the last DDP frame (the one with PUSH set) in FRAME.
const RECEIVER = `
import json, os, socket, struct
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(("127.0.0.1", 4048))
buf = bytearray(150)
while True:
    p = s.recv(65536)
    if len(p) < 10:
        continue
    head = 14 if p[0] & 0x10 else 10
    off, n = struct.unpack(">IH", p[4:10])
    d = p[head:head + n][:max(0, 150 - off)]
    buf[off:off + len(d)] = d
    if p[0] & 0x01:
        with open("${FRAME}.tmp", "w") as f:
            json.dump(list(buf), f)
        os.rename("${FRAME}.tmp", "${FRAME}")
`;

// fppd's test mode; null until a test has run.
const testmode = async (request: APIRequestContext) => (await (await request.get('/api/testmode')).json()) ?? {};

// n channels of a repeating pattern.
const fill = (pattern: number[], n: number) => Array.from({ length: n }, (_, i) => pattern[i % pattern.length]);

// Channels 1..n of the last frame fppd sent.
async function channels(n: number): Promise<number[]> {
  const out = inPlayer('sh', '-c', `cat ${FRAME} 2>/dev/null || echo '[]'`);
  return (JSON.parse(out) as number[]).slice(0, n);
}

test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
});

async function openTesting(page: Page) {
  await page.goto('/testing.php');
  await expect(page.locator('#testModeEnabled')).toBeAttached({ timeout: 15_000 });
}

// Also guards e868e0ad6 (the Test mode API moved): with it undone the
// page's test mode is not read back as set.
test('a colour picked for the custom cycle pattern is added to the pattern fppd runs', async ({ page, request }) => {
  // Feature: c931125c5.  The Custom Pattern of the RGB test patterns gets a
  // colour picker: Add Color appends the picked colour's hex triplet to the
  // pattern and restarts the test with it; Clear empties it.
  await openTesting(page);
  await page.locator('#testModeStartChannel').fill('1');
  await page.locator('#testModeEndChannel').fill('150');
  await page.locator('#RGBCycle-RGBCustom').check();
  await page.locator('#testModeEnabled').check();
  const add = page.locator('[onclick="AppendColorPickerToCustom();"]');
  await page.locator('[onclick="ClearCustomPattern();"]').click();
  await page.locator('#customPatternColorPicker').fill('#12ab34');
  await add.click();
  await expect(page.locator('#testModeRGBCycleCustomPattern')).toHaveValue('12AB34');
  await page.locator('#customPatternColorPicker').fill('#00ff00');
  await add.click();
  await expect(page.locator('#testModeRGBCycleCustomPattern')).toHaveValue('12AB3400FF00');
  await expect.poll(async () => {
    const t = await testmode(request);
    return t.enabled ? `${t.subMode} ${t.colorPattern}` : 'off';
  }, { timeout: 10_000 }).toBe('RGBCycle-RGBCustom 12AB3400FF00');
});

// A DDP output carrying channels 1-150 to the receiver in the player, for
// the length of each test of the describe it is called in.
function withDDPReceiver() {
  test.skip(!container, 'runs a DDP receiver inside the run-web.sh container');
  let savedOutputs: string | null = null;
  let savedBridges = '0';

  test.beforeEach(async ({ request }) => {
    const r = await request.get('/api/channel/output/universeOutputs');
    savedOutputs = r.ok() ? await r.text() : null;
    savedBridges = (await (await request.get('/api/settings/DisableFakeNetworkBridges')).json()).value ?? '0';
    // fppd's own DDP listener would hold the port, and it skips an output to
    // 127.0.0.1 while it listens there.
    await request.put('/api/settings/DisableFakeNetworkBridges', { data: '1' });
    inPlayer('sh', '-c', 'rm -f "$2"; printf "%s" "$1" > /tmp/fpp-tests-ddp.py', 'sh', RECEIVER, FRAME);
    inPlayer('sh', '-c', `setsid nohup python3 /tmp/fpp-tests-ddp.py > /dev/null 2>&1 & echo $! > ${PIDFILE}`);
    const w = await request.post('/api/channel/output/universeOutputs', { data: { channelOutputs: [{
      type: 'universes', enabled: 1, startChannel: 1, channelCount: 150, universes: [{
        active: 1, description: 'fpp-tests', id: 64001, startChannel: 1, channelCount: 150, type: 5,
        address: '127.0.0.1', priority: 0, monitor: 0, deDuplicate: 0 }] }] } });
    expect(w.ok(), await w.text()).toBe(true);
  });

  test.afterEach(async ({ request }) => {
    inPlayer('sh', '-c', `kill $(cat ${PIDFILE}) 2>/dev/null; rm -f ${PIDFILE} ${FRAME} /tmp/fpp-tests-ddp.py`);
    await request.post('/api/channel/output/universeOutputs', {
      data: Buffer.from(savedOutputs && !savedOutputs.includes('File not found') ? savedOutputs : '{"channelOutputs": []}'),
    });
    if (!savedOutputs || savedOutputs.includes('File not found')) {
      inPlayer('rm', '-f', '/home/fpp/media/config/co-universes.json');
    }
    await request.put('/api/settings/DisableFakeNetworkBridges', { data: savedBridges });
  });
}

test("the colour sliders show their colour in the fill's colour box", async ({ page }) => {
  // Regression: 0cd7dc4a4 ("fix rgb sliders on display testing page").  The
  // sliders handed their values to the colour picker as strings, which it
  // read as hex digits: R, G, B of 10, 20, 30 drew the box #102030.
  await openTesting(page);
  await page.locator('#solid-color-tab').click();
  for (const [el, value] of [['#testModeColorR', 10], ['#testModeColorG', 20], ['#testModeColorB', 30]] as const) {
    await page.locator(el).fill(String(value));
    await page.locator(el).dispatchEvent('input');
  }
  await expect(page.locator('#testModeColorRText')).toHaveText('10');
  await expect(page.locator('#testModeColorBText')).toHaveText('30');
  await expect(page.locator('.color-box').first()).toHaveCSS('background-color', 'rgb(10, 20, 30)');
});

test.describe('the Channel Fader', () => {
  withDDPReceiver();

  async function openFader(page: Page, start: number, count: number) {
    await openTesting(page);
    await page.locator('#tab-dmx-tab').click();
    await page.locator('#dmxStartChannel').fill(String(start));
    await page.locator('#dmxStartChannel').dispatchEvent('change');
    await page.locator('#dmxChannelCount').fill(String(count));
    await page.locator('#dmxChannelCount').dispatchEvent('change');
    await expect(page.locator('.dmxSlider')).toHaveCount(count);
  }

  const slider = (page: Page, idx: number) => page.locator(`.dmxSlider[data-idx="${idx}"]`);

  test('sets the channels fppd puts out, Set All sets every one, and leaving the page stops it', async ({ page, request }) => {
    // Feature: 0aeee002e.  A slider per channel; moving one runs a Test Start
    // over the fader's channels with the slider values as the pattern.
    await openFader(page, 1, 6);
    await page.locator('#dmxTestEnabled').check();
    await slider(page, 2).fill('200');
    await slider(page, 2).dispatchEvent('change');
    await expect.poll(async () => {
      const t = await testmode(request);
      return t.enabled ? `${t.channelSet} ${t.colorPattern}` : 'off';
    }, { timeout: 10_000 }).toBe('1-6 0000C8000000');
    await expect.poll(() => channels(6), { timeout: 10_000 }).toEqual([0, 0, 200, 0, 0, 0]);

    await page.locator('#tab-dmx [onclick="DMXSetAll(255);"]').click();
    await expect(slider(page, 0)).toHaveValue('255');
    await expect.poll(() => channels(6), { timeout: 10_000 }).toEqual([255, 255, 255, 255, 255, 255]);

    await page.goto('/index.php');
    await expect.poll(async () => !!(await testmode(request)).enabled, { timeout: 10_000 }).toBe(false);
  });

  test('its sine wave moves the channels until it is stopped', async ({ page, request }) => {
    // Feature: 9545b1608.  Start Sine turns test mode on and drives the
    // fader's channels along a sine wave, about 20 updates a second; Stop Sine
    // leaves them where they are.
    // fppd's status pushes to the page, about one a second.
    let pushes = 0;
    page.on('websocket', (ws) => { if (ws.url().includes('/fppdws')) ws.on('framereceived', () => { pushes++; }); });
    await openFader(page, 1, 3);
    await page.locator('#dmxSineSpeed').fill('2');
    await page.locator('#dmxSineStartBtn').click();
    await expect(page.locator('#dmxTestEnabled')).toBeChecked();
    const seen = new Set<string>();
    await expect.poll(async () => {
      seen.add((await channels(3)).join(','));
      return seen.size;
    }, { timeout: 10_000, intervals: [100] }).toBeGreaterThan(4);

    await page.locator('#dmxSineStopBtn').click();
    await expect(page.locator('#dmxSineStopBtn')).toBeDisabled();
    // Once the last update has landed (the values the faders were left at),
    // the channels hold still while time passes.
    const held = await Promise.all([0, 1, 2].map(async (i) => Number(await slider(page, i).inputValue())));
    await expect.poll(() => channels(3), { timeout: 10_000 }).toEqual(held);
    const pushed = pushes;
    await expect.poll(() => pushes, { timeout: 15_000 }).toBeGreaterThanOrEqual(pushed + 2);
    expect(await channels(3), 'the channels after Stop Sine').toEqual(held);
    expect((await testmode(request)).enabled, 'test mode stays on, at the last values').toBeTruthy();
  });

  test('the tab and its heading are called Channel Fader', async ({ page }) => {
    // Regression: 6fc5b156c.  Renamed from "DMX Tester".
    await openTesting(page);
    await expect(page.locator('#tab-dmx-tab')).toContainText('Channel Fader');
    await page.locator('#tab-dmx-tab').click();
    await expect(page.locator('#tab-dmx h2').first()).toHaveText('Channel Fader');
  });

  test('picks a fixture model and marks the channels of each fixture', async ({ page, request }) => {
    // Feature: b7470997d.  The fader's Model list offers the fixture-sized
    // models (512 channels or fewer) and sets the fader to the one picked; the
    // channels of a model are marked with its name and their channel within it.
    await openFader(page, 145, 10);
    const boxes = page.locator('.dmxChannelBox');
    await expect(boxes).toHaveCount(10);
    for (let i = 0; i < 10; i++) {
      await expect(boxes.nth(i), `channel ${145 + i}`)
        .toHaveClass(i < 6 ? /\bdmxChannelBoxFixture\b/ : /^(?!.*dmxChannelBoxFixture)/);
    }
    await expect(boxes.nth(0).locator('.dmxFixtureName')).toHaveText(MODEL);
    await expect(boxes.nth(5).locator('.dmxRelChannel')).toHaveText('Ch 150 / 150');

    // Regression: 6fc5b156c.  The model's name spans the six boxes of its
    // channels (90px each, 8px apart), not just the first box.
    const nameBox = await boxes.nth(0).locator('.dmxFixtureName').boundingBox();
    expect(nameBox!.width, 'the fixture name spans its channels').toBeGreaterThanOrEqual(6 * 90 + 5 * 8 - 1);

    const model = page.locator('#dmxModelName');
    await expect(model.locator('option', { hasText: `${MODEL} (Ch 1, 150ch)` })).toHaveCount(1);
    await model.selectOption({ label: `${MODEL} (Ch 1, 150ch)` });
    await expect(page.locator('#dmxStartChannel')).toHaveValue('1');
    await expect(page.locator('#dmxChannelCount')).toHaveValue('150');
    await expect(page.locator('.dmxSlider')).toHaveCount(150);
    // And the test runs over the model's channels.
    await page.locator('#dmxTestEnabled').check();
    await expect.poll(async () => (await testmode(request)).channelSet, { timeout: 10_000 }).toBe('1-150');
  });
});

test.describe('RGBW test patterns', () => {
  withDDPReceiver();

  async function setRange(page: Page, el: string, value: number) {
    await page.locator(el).fill(String(value));
    await page.locator(el).dispatchEvent('input');
    await page.locator(el).dispatchEvent('change');
  }

  test('a colour fill on 4-channel pixels sends R, G, B and W to each pixel', async ({ page, request }) => {
    // Feature: efad2429a (the new Display Testing).  The fill takes a White
    // level; fppd's RGB Single Color then fills with a 4-channel stride.
    // Regression: 90fe1372f.  The page's first Test Start can come before
    // fppd has loaded the DDP output this describe saves, and the channel set
    // was clipped to the 1-8 placeholder for no outputs then and kept for
    // the whole test: only channels 1-9 were filled.
    await openTesting(page);
    await page.locator('#testModeStartChannel').fill('1');
    await page.locator('#testModeEndChannel').fill('150');
    await page.locator('#channelsPerPixel').selectOption('4');
    await page.locator('#channelsPerPixel').dispatchEvent('change');
    await page.locator('#solid-color-tab').click();
    await page.locator('label[for="RGBFill"]').click();
    await expect(page.locator('#RGBFill')).toBeChecked();
    // Enabled first, then each colour change restarts the fill.
    await page.locator('#testModeEnabled').check();
    await setRange(page, '#testModeColorR', 10);
    await setRange(page, '#testModeColorG', 20);
    await setRange(page, '#testModeColorB', 30);
    await setRange(page, '#testModeColorW', 200);
    await expect.poll(async () => (await testmode(request)).color4, { timeout: 10_000 }).toBe(200);
    // Every pixel of 1-150, and the two channels of the last, partial one.
    await expect.poll(() => channels(150), { timeout: 10_000 }).toEqual(fill([10, 20, 30, 200], 150));
  });

  test('RGB Single Color started again after a Test Stop, with the same colour and channels, lights them again at once', async ({ request }) => {
    // Regression: 57f6defb1.  A started test didn't ask for the output
    // thread, and for 2.5 s after a Test Stop the idle thread still counted
    // as running, so the main loop didn't start one: a test started in that
    // window left the stop's black frame on the wire for up to 2.5 s.  Each
    // start here comes 300 ms after the output went dark; it is lit in
    // about a tenth of a second.
    const start = () => request.post('/api/testmode', { data: {
      mode: 'RGBFill', cycleMS: 1000, color1: 10, color2: 20, color3: 30, color4: 200, channelsPerNode: 4,
      enabled: 1, channelSet: '1-150', channelSetType: 'channelRange' } });
    const want = fill([10, 20, 30, 200], 150);
    expect((await start()).ok()).toBe(true);
    await expect.poll(() => channels(150), { timeout: 10_000, message: 'the first start' }).toEqual(want);
    for (const round of [1, 2, 3]) {
      expect((await request.post('/api/testmode', { data: { enabled: 0 } })).ok()).toBe(true);
      await expect.poll(() => channels(150), { timeout: 10_000, message: `stop ${round}` }).toEqual(new Array(150).fill(0));
      await new Promise((r) => setTimeout(r, 300));
      expect((await start()).ok()).toBe(true);
      await expect.poll(() => channels(150), { timeout: 1_000, intervals: [50], message: `start ${round}, within 1 s` }).toEqual(want);
    }
  });

  test('the R-G-B-W cycle lights each pixel\'s white channel on its own', async ({ page, request }) => {
    // Feature: efad2429a.  RGB Cycle R-G-B-W steps every 4-channel pixel
    // through red, green, blue and white; on 3-channel pixels nothing ever
    // shows two whites four channels apart with the colours between dark.
    await openTesting(page);
    await page.locator('#testModeStartChannel').fill('1');
    await page.locator('#testModeEndChannel').fill('150');
    await page.locator('#channelsPerPixel').selectOption('4');
    await page.locator('#channelsPerPixel').dispatchEvent('change');
    await setRange(page, '#testModeCycleMS', 200);
    await page.locator('#RGBCycle-RGBW').check();
    await page.locator('#testModeEnabled').check();
    await expect.poll(async () => (await testmode(request)).colorPattern, { timeout: 10_000 }).toBe('FF00000000FF00000000FF00000000FF');
    const seen = new Set<string>();
    await expect.poll(async () => {
      seen.add((await channels(8)).join(','));
      return seen.has('0,0,0,255,0,0,0,255');
    }, { timeout: 15_000, intervals: [50] }).toBe(true);
  });
});

test.describe('test mode ownership', () => {
  test('a test started on Channel Testing shows as running there, and the Channel Fader tab warns it will take over', async ({ page, request }) => {
    // Regression: 291b16bf1.  fppd runs one test at a time, but each tab had
    // its own Enable box: after switching tabs the other tab's box sat
    // unticked beside output still running, with nothing saying so.  Stop
    // Test in the warning ends fppd's test.
    await openTesting(page);
    await page.locator('#testModeStartChannel').fill('1');
    await page.locator('#testModeEndChannel').fill('150');
    await page.locator('#testModeEnabled').check();
    await expect.poll(async () => (await testmode(request)).enabled).toBeTruthy();
    await expect(page.locator('#dmxTestTakeover')).toBeHidden();

    await page.locator('#tab-dmx-tab').click();
    await expect(page.locator('#dmxTestTakeover')).toBeVisible();
    await expect(page.locator('#dmxTestEnabled')).not.toBeChecked();
    await page.locator('#tab-channels-tab').click();
    await expect(page.locator('#testModeEnabled')).toBeChecked();
    await expect(page.locator('#channelTestTakeover')).toBeHidden();

    await page.locator('#tab-dmx-tab').click();
    await page.locator('#dmxTestTakeover button', { hasText: 'Stop Test' }).click();
    await expect.poll(async () => !!(await testmode(request)).enabled, { timeout: 10_000 }).toBe(false);
    await expect(page.locator('#dmxTestTakeover')).toBeHidden();
    await page.locator('#tab-channels-tab').click();
    await expect(page.locator('#testModeEnabled')).not.toBeChecked();
  });

  test('a test already running when the page opens is shown as running on Channel Testing', async ({ page, request }) => {
    // Regression: 291b16bf1.  A test fppd is running that this page did not
    // start (another browser, the API) is attributed to Channel Testing,
    // whose box is ticked, and the Channel Fader tab warns about it.
    const t = await request.post('/api/command', { data: { command: 'Test Start', args: ['1000', 'RGB Cycle', '1-150', 'R-G-B'] } });
    expect(t.ok()).toBe(true);
    await openTesting(page);
    await expect(page.locator('#testModeEnabled')).toBeChecked({ timeout: 10_000 });
    await page.locator('#tab-dmx-tab').click();
    await expect(page.locator('#dmxTestTakeover')).toBeVisible();
    await expect(page.locator('#dmxTestEnabled')).not.toBeChecked();
  });
});
