import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { exists, putFile, readFile } from './settings-file';

// A cape's EEPROM can name its own connectors, and those names are what is
// printed on the board: the Channel Outputs tabs for its strings and PWM, the
// serial port it feeds, and why Port Status has nothing to measure.

test.skip(!container, 'gives the run-web.sh container a cape');

const MEDIA = '/home/fpp/media', INFO = `${MEDIA}/tmp/cape-info.json`, PLATFORM = '/etc/fpp/platform', SETTINGS = `${MEDIA}/settings`;
const FILES = [INFO, PLATFORM, SETTINGS];
let kept: (string | null)[] = [];
test.beforeEach(() => {
  kept = FILES.map((f) => (exists(f) ? readFile(f) : null));
  inPlayer('mkdir', '-p', '/etc/fpp', `${MEDIA}/tmp`);
});
test.afterEach(() => FILES.forEach((f, i) => { const k = kept[i]; if (k === null) inPlayer('rm', '-f', f); else putFile(f, k); }));
const cape = (info: object) => putFile(INFO, JSON.stringify({ id: 'fpp-tests', name: 'FtCape', serialNumber: 'SN1', ...info }));

test("the outputs tabs have the cape's own labels", async ({ page }) => {
  putFile(PLATFORM, 'Raspberry Pi\n');
  cape({ provides: ['strings', 'pwm'], verifiedKeyId: 'fp', labels: { strings: 'Ports 1-8', pwm: 'Servo Headers' } });
  await page.goto('/channeloutputs.php');
  await expect(page.locator('#stringTab-tab')).toHaveText('Ports 1-8');
  await expect(page.locator('#tab-pwm-tab')).toHaveText('Servo Headers');
  cape({ provides: ['strings', 'pwm'], verifiedKeyId: 'fp' });
  await page.goto('/channeloutputs.php?unlabelled');
  await expect(page.locator('#stringTab-tab')).toHaveText('FtCape');
  await expect(page.locator('#tab-pwm-tab')).toHaveText('PWM');
});

test("the DMX inputs offer the cape's serial port by its label", async ({ page }) => {
  cape({ provides: ['strings'], 'tty-labels': { 'DMX In': 'ttyS9' } });
  await page.goto('/channelinputs.php');
  expect(await page.evaluate(() => (window as any).SerialDevices['DMX In'])).toBe('DMX In');
});

test("Port Status gives the cape's own reason for having no readings", async ({ page }) => {
  await page.route('**/api/fppd/ports', (r) => r.fulfill({ json: [{ name: 'Port 1', row: 1, col: 1, enabled: true }] }));
  cape({ provides: ['strings'], currentMonitoringEmptyMessage: 'Fuses are on the <expansion> board.' });
  await page.goto('/currentmonitor.php');
  await expect(page.locator('#noCurrentMonitoringNote')).toHaveText('Fuses are on the <expansion> board.');
});

test('ports in named banks are totalled by bank', async ({ page }) => {
  await page.route('**/api/fppd/ports', (r) => r.fulfill({ json: [
    { name: 'Port 1', row: 1, col: 1, ma: 100, bank: 'Left' }, { name: 'Port 2', row: 1, col: 2, ma: 50, bank: 'Left' }, { name: 'Port 3', row: 1, col: 3, ma: 7, bank: 'Right' }] }));
  await page.goto('/currentmonitor.php');
  await expect(page.locator('#fppPorts')).toContainText('Left: 150 ma', { timeout: 15_000 });
  await expect(page.locator('#fppPorts')).toContainText('Right: 7 ma');
});
