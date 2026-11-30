import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { barrier } from './fail-api';

// The Channel Outputs PWM tab (co-pwm.php) beyond an empty config
// (pwm-save-config.spec.ts): LED and servo ports, ports the cape fixes to
// one type, and the Testing dropdown.  fppd's PCA9685 output reads each
// port's type, min/max, zero, dataType, brightness, gamma and reverse from
// co-pwm.json, so the check is that a saved config comes back out of the
// page as it went in, and what a port changed to LED is saved with.  The
// Testing dropdown sends fppd the page's config with the port and value
// being dragged (PCA9685.cpp's OverlayTestData reads "manipulation"), so
// that is checked in the command the page sends; fppd, which has no
// PCA9685 here, still says the test is running.

test.skip(!container, 'gives the run-web.sh container a PWM cape');

const MEDIA = '/home/fpp/media';
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`;
const PWM_FILE = `${MEDIA}/tmp/pwm/FppTestsPWM.json`;
const CONFIG = `${MEDIA}/config/co-pwm.json`;
const CAPE_INFO_JSON = {
  id: 'FppTestsPWM', name: 'fpp-tests PWM', version: '1.0', serialNumber: 'SN0001',
  provides: ['all', 'pwm'], verifiedKeyId: 'ft',
};
// Port 2 is wired for LEDs only and has no 16 bit mode; port 3 has no label.
const PWM_CAPE = {
  name: 'FppTestsPWM', longName: 'fpp-tests 3-port PWM cape', driver: 'PCA9685',
  outputs: [{ label: 'Pan' }, { label: 'Flood', type: 'LED', supports16bit: false }, {}],
};
const SAVED = {
  type: 'PCA9685', subType: 'FppTestsPWM', enabled: 1, frequency: '100hz', startChannel: 0, channelCount: -1,
  outputs: [
    { description: 'pan servo', startChannel: 9, is16bit: 1, type: 'Servo', min: 900, max: 2100, reverse: 1, zero: 'Center', dataType: 'Absolute' },
    { description: 'flood', startChannel: 20, is16bit: 0, type: 'LED', brightness: 60, gamma: 2.2, reverse: 1 },
    { description: '', startChannel: 30, is16bit: 1, type: 'Servo', min: 1000, max: 2000, reverse: 0, zero: 'Hold', dataType: 'Scaled' },
  ],
};

function writeFile(path: string, content: string) {
  inPlayer('sh', '-c', 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1" && chmod 644 "$1"', 'sh', path, content);
}
function readFile(path: string): string | null {
  const out = inPlayer('sh', '-c', 'if [ -e "$1" ]; then echo yes; cat "$1"; else echo no; fi', 'sh', path);
  return out.startsWith('yes\n') ? out.slice(4) : null;
}
const stored = () => JSON.parse(readFile(CONFIG) ?? 'null');

let kept: Record<string, string | null> = {};
test.beforeEach(() => {
  kept = { [CAPE_INFO]: readFile(CAPE_INFO), [PWM_FILE]: readFile(PWM_FILE), [CONFIG]: readFile(CONFIG) };
  writeFile(CAPE_INFO, JSON.stringify(CAPE_INFO_JSON));
  writeFile(PWM_FILE, JSON.stringify(PWM_CAPE));
  writeFile(CONFIG, JSON.stringify({ channelOutputs: [SAVED] }));
});
test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
  for (const [p, content] of Object.entries(kept)) {
    if (content === null) inPlayer('rm', '-f', p); else writeFile(p, content);
  }
});

async function openPWM(page: Page) {
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-pwm-tab').click();
  await expect(page.locator('#savePWMButton')).toBeEnabled({ timeout: 15_000 });
}
async function save(page: Page) {
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/channel/output/co-pwm');
  await page.locator('#savePWMButton').click();
  expect((await posted).ok()).toBe(true);
  await expect(page.locator('#jGrowl')).toContainText('PWM/Servo Output Configuration Saved');
}

test('a saved config of LED and servo ports opens as saved and Save writes it back unchanged', async ({ page }) => {
  await openPWM(page);
  await expect(page.locator('#PWM_enable')).toBeChecked();
  await expect(page.locator('#PWMFrequency')).toHaveValue('100hz');
  // Port 1: a servo, with its range on the slider too.
  await expect(page.locator('#pwmMin1')).toHaveValue('900');
  await expect(page.locator('#pwmMax1')).toHaveValue('2100');
  expect(await page.evaluate(() => (window as any).$('#pwmServoSlider-1').slider('values').map(Number))).toEqual([900, 2100]);
  await expect(page.locator('#pwmZero1')).toHaveValue('Center');
  await expect(page.locator('#pwmDataType1')).toHaveValue('Absolute');
  await expect(page.locator('#pwmReverse1')).toBeChecked();
  // Port 2: fixed to LED by the cape, so its type is a label, not a choice,
  // and it has no 16 bit box.
  const row2 = page.locator('#PWM-2');
  await expect(row2.locator('td').first()).toHaveText('Flood');
  await expect(row2).toContainText('LED');
  await expect(page.locator('#PWM-PORT-TYPE-2')).toBeHidden();
  await expect(page.locator('#PWM-PORT-TYPE-1')).toBeVisible();
  await expect(page.locator('#pwm16Bit2')).toBeHidden();
  await expect(page.locator('#pwmBrightness2')).toHaveValue('60');
  await expect(page.locator('#pwmGamma2')).toHaveValue('2.2');
  await expect(page.locator('#pwmReverse2')).toBeChecked();
  await expect(page.locator('#PWM-3 td').first()).toHaveText('Port 3');
  await expect(page.locator('#pwmStartChannel1')).toHaveValue('10');

  await save(page);
  expect(stored()).toEqual({ channelOutputs: [SAVED] });
});

test('a servo port changed to LED is saved with LED settings and no servo range', async ({ page }) => {
  await openPWM(page);
  await page.locator('#PWM-PORT-TYPE-3').selectOption('LED');
  await expect(page.locator('#pwmBrightness3')).toHaveValue('100');
  await expect(page.locator('#pwmMin3')).toHaveCount(0);
  await page.locator('#pwmBrightness3').selectOption('25');
  await page.locator('#pwmGamma3').fill('1.8');
  await save(page);
  const port3 = stored().channelOutputs[0].outputs[2];
  expect(port3).toEqual({ description: '', startChannel: 30, is16bit: 1, type: 'LED', brightness: 25, gamma: 1.8, reverse: 0 });
  expect(stored().channelOutputs[0].outputs.slice(0, 2), 'the other ports').toEqual(SAVED.outputs.slice(0, 2));
});

test('a failed Save says so', async ({ page }) => {
  await page.route('**/api/channel/output/co-pwm', (r) =>
    r.request().method() === 'POST' ? r.fulfill({ status: 500, body: 'fpp-tests: no' }) : r.fallback());
  await openPWM(page);
  await page.locator('#pwmDescription3').fill('lost');
  await page.locator('#savePWMButton').click();
  await expect(page.locator('.modal.show')).toContainText('Save Failed');
  expect(stored()).toEqual({ channelOutputs: [SAVED] });
});

// Every command the page sends to fppd, parsed.
function commands(page: Page) {
  const sent: any[] = [];
  page.context().on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/command') sent.push(JSON.parse(r.postData() ?? 'null'));
  });
  return sent;
}
const testmode = async (request: APIRequestContext) => (await (await request.get('/api/testmode')).json());

test('Testing sends fppd the page\'s config and the servo end being moved, and stops when turned off or the page is left', async ({ page, request }) => {
  const sent = commands(page);
  await openPWM(page);
  // The dropdown follows fppd's test state once the first status is in.
  await page.waitForFunction(() => (window as any).lastStatusJSON && 'status_name' in (window as any).lastStatusJSON);
  await page.locator('#PWMTestPatternType').selectOption('1');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].command).toBe('Test Start');
  expect(sent[0].args.slice(0, 4)).toEqual(['2000', 'Output Specific', 'PCA9685 PWM', '1']);
  const config = JSON.parse(sent[0].args[4]);
  expect(config.outputs).toEqual(SAVED.outputs);
  expect(config.manipulation, 'nothing moved yet').toBeUndefined();
  await expect.poll(async () => { const t = await testmode(request); return t?.enabled ? `${t.mode} ${t.outputs} ${t.type}` : 'off'; },
    { timeout: 10_000 }).toBe('Outputs PCA9685 PWM 1');

  // A new end typed into port 1's range is sent as the end being tested.
  await page.locator('#pwmMax1').fill('2200');
  await page.locator('#pwmMax1').press('Tab');
  await expect.poll(() => sent.length).toBe(2);
  expect(JSON.parse(sent[1].args[4]).manipulation).toEqual({ port: 0, value: 2200, isMin: false });
  await page.locator('#pwmMin1').fill('800');
  await page.locator('#pwmMin1').press('Tab');
  await expect.poll(() => sent.length).toBe(3);
  expect(JSON.parse(sent[2].args[4]).manipulation).toEqual({ port: 0, value: 800, isMin: true });
  expect(JSON.parse(sent[2].args[4]).outputs[0]).toMatchObject({ min: 800, max: 2200 });

  // Port 3's slider: its top handle dragged left.
  const handle = page.locator('#pwmServoSlider-3 .ui-slider-handle').nth(1);
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => sent.length).toBeGreaterThan(3);
  const moved = Number(await page.locator('#pwmMax3').inputValue());
  expect(moved).toBeLessThan(2000);
  const last = JSON.parse(sent[sent.length - 1].args[4]);
  expect(last.manipulation).toEqual({ port: 2, value: moved, isMin: false });
  expect(last.outputs[2].max).toBe(moved);

  // Off stops it.
  const before = sent.length;
  await page.locator('#PWMTestPatternType').selectOption('0');
  await expect.poll(() => sent.length).toBe(before + 1);
  expect(sent[before]).toMatchObject({ command: 'Test Stop', args: [] });
  await expect.poll(async () => (await testmode(request)).enabled, { timeout: 10_000 }).toBeFalsy();

  // So does leaving the page with a test running.
  await page.locator('#PWMTestPatternType').selectOption('1');
  await expect.poll(async () => (await testmode(request)).enabled, { timeout: 10_000 }).toBeTruthy();
  const n = sent.length;
  await page.goto('/index.php');
  await expect.poll(() => sent.slice(n).map((c) => c.command)).toContain('Test Stop');
  await expect.poll(async () => (await testmode(request)).enabled, { timeout: 10_000 }).toBeFalsy();
  // The saved config was not touched by any of it.
  await barrier(page);
  expect(stored()).toEqual({ channelOutputs: [SAVED] });
});
