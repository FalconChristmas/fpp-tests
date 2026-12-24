import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { usesPipewireConfig } from './pw-config-files';
import { MEDIA, readFile } from './settings-file';

// The RTSP Outputs page: what its status badge says when fppd cannot serve
// RTSP, and what Save & Apply reports.
// Regression: fc1de9964. Every failure read "fppd not reachable" -- including
// a running fppd built without gst-rtsp-server, which sent people to check
// whether fppd was up -- and Save & Apply re-rendered an identical page, so a
// save that worked looked like a dead button, and one whose reload fppd
// refused looked the same as one that failed.

// The page shows its controls only on the Advanced PipeWire backend.  The
// setting is written to the file directly: setting it through the API would
// switch the backend for real, which the container has no PipeWire for.
const SETTINGS = '/home/fpp/media/settings';
let savedBackend = '';

test.beforeAll(() => {
  if (!container) return;
  savedBackend = inPlayer('sh', '-c', `grep '^MediaBackend' ${SETTINGS} || true`).trim();
  inPlayer('sh', '-c', `sed -i '/^MediaBackend/d' ${SETTINGS} && echo 'MediaBackend = "pipewire"' >> ${SETTINGS}`);
});

test.afterAll(() => {
  if (!container) return;
  inPlayer('sh', '-c', `sed -i '/^MediaBackend/d' ${SETTINGS}` +
    (savedBackend ? ` && echo '${savedBackend}' >> ${SETTINGS}` : ''));
});

async function open(page: Page, status: object, apply = 200, save = 200) {
  await page.route('**/api/pipewire/rtspoutputs/status', (r) => r.fulfill({ json: status }));
  await page.route('**/api/pipewire/rtspoutputs', (r) =>
    r.request().method() === 'POST'
      ? r.fulfill({ status: save, json: save === 200 ? { status: 'OK' } : { status: 'ERROR', message: 'disk full' } })
      : r.fulfill({ json: { enabled: true, port: 8554, latencyMs: 40 } }));
  await page.route('**/api/pipewire/rtspoutputs/apply', (r) =>
    r.fulfill({ status: apply, json: apply === 200 ? { status: 'OK' } : { status: 'ERROR' } }));
  await page.goto('/pipewire-rtsp-outputs.php');
}

test('an fppd with no RTSP endpoint is not reported as unreachable', async ({ page }) => {
  test.skip(!container, 'sets the backend inside the run-web.sh container');
  await open(page, { active: false, mounts: [], unavailable: true, reason: 'unsupported' });
  await expect(page.locator('#serverStatus')).toContainText('RTSP not available in fppd');
  await page.unrouteAll();
  await open(page, { active: false, mounts: [], unavailable: true, reason: 'unreachable' });
  await expect(page.locator('#serverStatus')).toContainText('fppd not running');
  await page.unrouteAll();
  await open(page, { active: true, port: 8556, mounts: [] });
  await expect(page.locator('#serverStatus')).toContainText('Server running on port 8556');
});

test('each stream is listed with the address to open and what sound it has', async ({ page }) => {
  test.skip(!container, 'sets the backend inside the run-web.sh container');
  await open(page, { active: true, port: 8556, mounts: [
    { name: 'Wall', mountPoint: '/wall', audioEnabled: true, audioWaitingForSource: false },
    { name: 'Porch', mountPoint: '/porch', audioEnabled: true, audioWaitingForSource: true, note: 'fpp-tests: <i>waiting</i> for the mix' },
    { name: 'Sign <b>1</b>', mountPoint: '/sign', audioEnabled: false }] });
  const host = new URL(page.url()).hostname;
  // The port fppd serves on, not the 8554 that is saved.
  await expect(page.locator('#mountList tbody tr')).toHaveText([
    new RegExp(`Wall\\s*rtsp://${host}:8556/wall\\s*Included`), new RegExp(`Porch\\s*rtsp://${host}:8556/porch\\s*Waiting for source`),
    new RegExp(`Sign <b>1</b>\\s*rtsp://${host}:8556/sign\\s*Video only`)]);
  await expect(page.locator('#statusNotes .alert')).toHaveText([/Porch: fpp-tests: <i>waiting<\/i> for the mix/]);

  await page.unrouteAll();
  await open(page, { active: true, port: 8556, mounts: [] });
  await expect(page.locator('#mountList')).toContainText('No RTSP streams yet');
});

test('Save & Apply says what happened', async ({ page }) => {
  test.skip(!container, 'sets the backend inside the run-web.sh container');
  await open(page, { active: true, port: 8554, mounts: [] });
  await page.locator('#saveBtn').click();
  await expect(page.locator('#saveResult')).toContainText('Saved and applied.');

  await page.unrouteAll();
  await open(page, { active: true, port: 8554, mounts: [] }, 500);
  await page.locator('#saveBtn').click();
  await expect(page.locator('#saveResult .alert-warning')).toContainText('Saved, but fppd did not accept the reload');
  await expect(page.locator('#saveBtn')).toBeEnabled();

  await page.unrouteAll();
  await open(page, { active: true, port: 8554, mounts: [] }, 200, 500);
  await page.locator('#saveBtn').click();
  await expect(page.locator('#saveResult .alert-danger')).toContainText('Failed to save: disk full');
});

test("the status API tells fppd's answer apart from no answer", async ({ request }) => {
  test.skip(!container, 'asks fppd directly from inside the run-web.sh container');
  const code = inPlayer('sh', '-c',
    "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:32322/rtspoutput/status || true").trim();
  const st = await (await request.get('/api/pipewire/rtspoutputs/status')).json();
  if (code === '200') {
    // fppd has RTSP: its own status is passed through.
    expect(st.unavailable, JSON.stringify(st)).toBeFalsy();
    expect(Array.isArray(st.mounts)).toBe(true);
  } else {
    expect(st.unavailable, JSON.stringify(st)).toBe(true);
    expect(st.reason, `fppd answered ${code}`).toBe('unsupported');
  }
});

test.describe('the saved settings', () => {
  const FILE = 'pipewire-rtsp-outputs.json';
  const write = usesPipewireConfig(FILE);
  const onDisk = () => JSON.parse(readFile(`${MEDIA}/config/${FILE}`));
  test.beforeEach(async ({ page }) => {
    test.skip(!container, 'saves the settings inside the run-web.sh container');
    await page.route('**/api/pipewire/rtspoutputs/status', (r) => r.fulfill({ json: { active: false, mounts: [] } }));
    await page.route('**/api/pipewire/rtspoutputs/apply', (r) => r.fulfill({ json: { status: 'OK' } }));
  });

  test('the RTSP server is saved as set on the page, a buffer of 0 included', async ({ page }) => {
    write(FILE, { enabled: true, port: 8600, latencyMs: 75 });
    await page.goto('/pipewire-rtsp-outputs.php');
    await expect(page.locator('#rtspPort')).toHaveValue('8600');
    await expect(page.locator('#rtspLatency')).toHaveValue('75');
    await expect(page.locator('#rtspEnabled')).toBeChecked();
    await page.locator('#rtspPort').fill('8700');
    await page.locator('#rtspLatency').fill('0');
    // Out of the field, whose tooltip lies over the button.
    await page.locator('#rtspLatency').press('Tab');
    await page.locator('#saveBtn').click();
    await expect(page.locator('#saveResult')).toContainText('Saved and applied.');
    expect(onDisk()).toEqual({ enabled: true, port: 8700, latencyMs: 0 });
    await expect(page.locator('#rtspLatency')).toHaveValue('0');
    await page.locator('#rtspEnabled').uncheck();
    await page.locator('#saveBtn').click();
    await expect.poll(() => onDisk().enabled).toBe(false);
  });

  test('a Save after the settings did not load does not switch the RTSP server off', async ({ page }) => {
    const saved = { enabled: true, port: 8600, latencyMs: 75 };
    write(FILE, saved);
    await page.route('**/api/pipewire/rtspoutputs', (r) => r.request().method() === 'GET'
      ? r.fulfill({ status: 500, json: { status: 'ERROR' } }) : r.continue());
    const asked = page.waitForResponse((r) => r.url().endsWith('/api/pipewire/rtspoutputs'));
    await page.goto('/pipewire-rtsp-outputs.php');
    await asked;
    await expect(page.locator('#serverStatus')).toContainText('Server stopped');
    test.fail(true, 'the page keeps Save on over its own defaults when the load fails (FUTURE.md)');
    await page.locator('#saveBtn').click({ timeout: 3_000 }).catch(() => undefined);
    await expect(page.locator('#saveResult')).not.toContainText('Saving');
    expect(onDisk()).toEqual(saved);
  });
});
