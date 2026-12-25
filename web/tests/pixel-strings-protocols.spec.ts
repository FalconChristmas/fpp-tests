import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// What decides each port's protocol on the Pixel Strings tab, and what Save
// then gives fppd: the cape's own list, the controller's Pixel Timing on a
// BBShiftString cape, and the DPIPixels output an old RPIWS281X config is
// turned into.  The harness is pixel-strings-page.spec.ts's.

test.skip(!container, 'changes the platform and config inside the run-web.sh container');

const PLATFORM = '/etc/fpp/platform';
const MEDIA = '/home/fpp/media';
const STRINGS = `${MEDIA}/tmp/strings`;
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`;
const BBB = `${MEDIA}/config/co-bbbStrings.json`;
const PI = `${MEDIA}/config/co-pixelStrings.json`;

const vstring = (description: string, startChannel: number, pixelCount: number) => ({
  description, startChannel, pixelCount, groupCount: 1, reverse: 1, colorOrder: 'GRB',
  nullNodes: 2, endNulls: 0, zigZag: 0, brightness: 60, gamma: '1.8',
});
const config = (type: string, subType: string, protocols: string[]) => ({ channelOutputs: [{
  type, subType, pinoutVersion: '1.x', enabled: 1, startChannel: 1, channelCount: -1, outputCount: protocols.length,
  outputs: protocols.map((protocol, portNumber) => ({ portNumber, protocol, differentialType: 0,
    virtualStrings: [vstring(`port ${portNumber}`, portNumber * 150, 50)] })),
}] });
const cape = (name: string, driver: string, outputs: object[], more: object = {}) => putFile(`${STRINGS}/${name}.json`, JSON.stringify({
  name, longName: `fpp-tests ${name}`, driver, numSerial: 0, outputs, groups: [{ start: 1, count: outputs.length, type: 'single' }], ...more }));
const PINS = [{ pin: 'P8-08' }, { pin: 'P8-10' }, { pin: 'P8-12' }];

const read = (path: string) => inPlayer('sh', '-c', 'cat "$1" 2>/dev/null | base64 -w0', 'sh', path).trim();
let saved: Record<string, string> = {};
let savedStrings = '';
test.beforeEach(() => {
  saved = Object.fromEntries([PLATFORM, CAPE_INFO, BBB, PI].map((p) => [p, read(p)]));
  savedStrings = inPlayer('sh', '-c', `cd ${STRINGS} 2>/dev/null && tar cf - . | base64 -w0 || true`).trim();
  inPlayer('sh', '-c', `rm -rf ${STRINGS} ${BBB} ${PI} && mkdir -p ${STRINGS} /etc/fpp && printf 'BeagleBone Black' > ${PLATFORM}`);
  putFile(CAPE_INFO, JSON.stringify({ id: 'FppTests', name: 'fpp-tests cape', version: '1.0', serialNumber: 'SN0001',
    provides: ['strings'], verifiedKeyId: 'ft' }));
});
test.afterEach(() => {
  for (const [p, b64] of Object.entries(saved)) {
    inPlayer('sh', '-c', b64 ? 'echo "$2" | base64 -d > "$1"' : 'rm -f "$1"', 'sh', p, b64);
  }
  inPlayer('sh', '-c', `rm -rf ${STRINGS}`);
  if (savedStrings) inPlayer('sh', '-c', `mkdir -p ${STRINGS} && echo "$1" | base64 -d | tar xf - -C ${STRINGS}`, 'sh', savedStrings);
});

async function openStrings(page: Page) {
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#stringTab-tab').click();
  await expect(port(page, 0)).toBeAttached({ timeout: 15_000 });
}
const port = (page: Page, n: number) => page.locator(`#PixelString tr[id$="_Output_0_${n}_0"]`).locator('.vsProtocol');
const offered = (page: Page, n: number) => port(page, n).locator('option').evaluateAll((os) => os.map((o: any) => o.value));

async function save(page: Page, request: APIRequestContext, file: string, done: (o: any) => boolean) {
  await page.locator('#stringTab input[type=button][value="Save"]:not(.Zebra_Pin_Clone *)').click();
  const output = async () => (await (await request.get(`/api/channel/output/${file}`)).json()).channelOutputs[0];
  await expect.poll(async () => done(await output()), { timeout: 15_000 }).toBe(true);
  return output();
}
const protocols = (o: any) => o.outputs.map((p: any) => p.protocol);

test('a new Pixel Timing moves every port to a protocol it can drive, and is what a reload shows', async ({ page, request }) => {
  // The bit timing is the controller's, so one port left on a ws2811 while
  // the others go to 400kHz parts would be a dark string.
  cape('FppTestsStrings', 'BBShiftString', PINS);
  const before = config('BBShiftString', 'FppTestsStrings', ['ws2811', 'sk6812', 'tm1814']);
  putFile(BBB, JSON.stringify(before));
  await openStrings(page);
  const timing = page.locator('#PixelStringTimingGroup');
  await expect(timing).toBeVisible();
  await expect(timing).toHaveValue('ws281x');

  await timing.selectOption('ucs1903');
  for (const n of [0, 1, 2]) {
    await expect(port(page, n)).toHaveValue('ucs1903');
    expect(await offered(page, n)).toEqual(['ucs1903', 'ws2811slow']);
  }
  await port(page, 2).selectOption('ws2811slow');
  const now = await save(page, request, 'co-bbbStrings', (o) => o.outputs[2].protocol === 'ws2811slow');
  expect(protocols(now)).toEqual(['ucs1903', 'ucs1903', 'ws2811slow']);
  // The strings themselves as they were.
  now.outputs.forEach((o: any, n: number) => expect(o.virtualStrings).toMatchObject(before.channelOutputs[0].outputs[n].virtualStrings));

  await openStrings(page);
  await expect(timing).toHaveValue('ucs1903');
  await expect(port(page, 2)).toHaveValue('ws2811slow');
  // One that has a single part leaves nothing to choose, and saves that part.
  await timing.selectOption('tm1804');
  await expect(port(page, 0)).toBeHidden();
  expect(protocols(await save(page, request, 'co-bbbStrings', (o) => o.outputs[2].protocol !== 'ws2811slow'))).toEqual(['tm1804', 'tm1804', 'tm1804']);
});

test("a cape's own protocol lists are what its ports offer and start at", async ({ page, request }) => {
  // For the whole cape, and for one port that differs.
  cape('FppTestsStrings', 'BBB48String', [PINS[0], { ...PINS[1], protocols: ['ucs1903', 'tm1814'] }, PINS[2]], { protocols: ['sk6812', 'ws2811'] });
  await openStrings(page);
  await expect(port(page, 0)).toHaveValue('sk6812');
  await expect(port(page, 1)).toHaveValue('ucs1903');
  expect(await offered(page, 0)).toEqual(['sk6812', 'ws2811']);
  expect(await offered(page, 1)).toEqual(['ucs1903', 'tm1814']);
  await page.locator('#PixelString_enable').check();
  await port(page, 1).selectOption('tm1814');
  await page.locator('#PixelString tr[id$="_Output_0_0_0"] .vsPixelCount').fill('25');
  const now = await save(page, request, 'co-bbbStrings', (o) => o?.outputs?.[1]?.protocol === 'tm1814');
  expect(protocols(now)).toEqual(['sk6812', 'tm1814', 'sk6812']);
  expect(now.enabled).toBe(1);
});

for (const [subType, want, what] of [
  ['PiHat', 'PiHat-DPIPixels', 'a PiHat'],
  ['', 'PiHat-DPIPixels', 'no named hat, which was a PiHat'],
  ['FppTestsOld', 'FppTestsOld-DPIPixels', 'another hat that has a DPIPixels layout'],
]) {
  test(`an old RPIWS281X config for ${what} opens as DPIPixels, and Save writes that`, async ({ page, request }) => {
    // The driver is gone from fppd: saved again as RPIWS281X, no string would light.
    inPlayer('sh', '-c', `printf 'Raspberry Pi' > ${PLATFORM}`);
    cape(want, 'DPIPixels', PINS.slice(0, 2));
    // Listed first, where a config whose layout is not found would land.
    cape('A-FppTests-DPIPixels', 'DPIPixels', PINS);
    // The hat's EEPROM may still hold the old layout beside it: not a choice.
    if (subType) cape(subType, 'RPIWS281X', PINS.slice(0, 2));
    const before = config('RPIWS281X', subType, ['ws2801', 'ws2811']);
    putFile(PI, JSON.stringify(before));
    await openStrings(page);
    await expect(page.locator('#PixelStringSubType')).toHaveValue(want);
    await expect(page.locator('#PixelString_enable')).toBeChecked();
    await expect(page.locator('#PixelStringSubType option')).toHaveCount(2);
    const now = await save(page, request, 'co-pixelStrings', (o) => o.type !== 'RPIWS281X');
    expect([now.type, now.subType, now.enabled]).toEqual(['DPIPixels', want, 1]);
    expect(protocols(now)).toEqual(['ws2811', 'ws2811']);
    now.outputs.forEach((o: any, n: number) => expect(o.virtualStrings).toMatchObject(before.channelOutputs[0].outputs[n].virtualStrings));
  });
}

test('a cape with no usable EEPROM says what its ports are limited to, and a cape that has notes shows them', async ({ page }) => {
  cape('FppTestsStrings', 'BBB48String', PINS, { notes: 'fpp-tests: set jumper J1 for 12V' });
  putFile(BBB, JSON.stringify(config('BBB48String', 'FppTestsStrings', ['ws2811', 'ws2811', 'ws2811'])));
  await openStrings(page);
  await expect(page.locator('#capeNotes')).toBeVisible();
  await expect(page.locator('#capeNotes')).toHaveText('fpp-tests: set jumper J1 for 12V');
  await expect(page.locator('#capeLimits')).toBeHidden();

  putFile(CAPE_INFO, JSON.stringify({ id: 'Unsupported', name: 'Unsupported', version: '1.0', serialNumber: 'SN0001', provides: ['strings'] }));
  await openStrings(page);
  await expect(page.locator('#capeLimits')).toBeVisible();
  await expect(page.locator('#capeLimits')).toContainText('limitted to 200 pixels, no virtual strings');
});
