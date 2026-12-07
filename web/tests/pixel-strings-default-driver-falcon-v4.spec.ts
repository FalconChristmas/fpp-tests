import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { inPlayer, container } from './container';

// Falcon v4 receivers on a BeagleBone cape whose string config names no
// driver.  BBB48String is the default string driver on a BeagleBone, so the
// cape eeproms of the boards it drives (K8-PB, F8-B, ...) leave "driver" out
// of their strings/*.json.  The page only offered Falcon v4 when the key was
// there, so those capes never showed it, and a saved v4 port was drawn back
// as Smart v2 (and saved as v2 on the next Save).  The cape here has the
// shape of a K8-PB: direct ports, then differential groups of four.
// Regression: 2c3f3976e.

test.skip(!container, 'changes the platform and config inside the run-web.sh container');

const PLATFORM = '/etc/fpp/platform';
const MEDIA = '/home/fpp/media';
const CAPE_FILE = `${MEDIA}/tmp/strings/FppTestsNoDrv.json`;
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`;
const CONFIG = `${MEDIA}/config/co-bbbStrings.json`;

const PINS = ['P2-01', 'P2-03', 'P2-05', 'P2-07', 'P2-09', 'P2-11', 'P2-13', 'P2-15'];
// No "driver" key, as on the real eeproms.
const CAPE = {
  name: 'FppTestsNoDrv', longName: 'fpp-tests K8-PB shape', numSerial: 0, supportsSmartReceivers: true,
  outputs: PINS.map((pin) => ({ pin })),
  groups: [{ start: 1, count: 4 }, { start: 5, count: 4, type: 'differential' }],
};

function stringsConfig(ports: Record<number, object> = {}) {
  return {
    channelOutputs: [{
      type: 'BBB48String', subType: CAPE.name, pinoutVersion: '1.x', enabled: 1,
      startChannel: 1, channelCount: -1, outputCount: PINS.length,
      outputs: PINS.map((_, n) => ({
        portNumber: n, protocol: 'ws2811', differentialType: 0,
        virtualStrings: [{
          description: `s${n}`, startChannel: n * 30, pixelCount: 10, groupCount: 0, reverse: 0,
          colorOrder: 'RGB', nullNodes: 0, endNulls: 0, zigZag: 0, brightness: 100, gamma: '1.0',
        }],
        ...(ports[n] ?? {}),
      })),
    }],
  };
}

function writeFile(path: string, content: string) {
  inPlayer('sh', '-c', 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1" && chmod 644 "$1"', 'sh', path, content);
}
function readFile(path: string): string | null {
  const out = inPlayer('sh', '-c', 'if [ -e "$1" ]; then echo yes; cat "$1"; else echo no; fi', 'sh', path);
  return out.startsWith('yes\n') ? out.slice(4) : null;
}

let saved: Record<string, string | null> = {};
test.beforeEach(() => {
  saved = {};
  for (const p of [PLATFORM, CAPE_FILE, CAPE_INFO, CONFIG]) saved[p] = readFile(p);
  writeFile(PLATFORM, 'BeagleBone Black');
  writeFile(CAPE_FILE, JSON.stringify(CAPE));
  writeFile(CAPE_INFO, JSON.stringify({
    id: CAPE.name, name: CAPE.name, version: '1.0', serialNumber: 'SN0001', provides: ['strings'], verifiedKeyId: 'ft',
  }));
});
test.afterEach(() => {
  for (const [p, content] of Object.entries(saved)) {
    if (content === null) inPlayer('rm', '-f', p);
    else writeFile(p, content);
  }
});

let errors: string[] = [];
async function openStrings(page: Page) {
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#stringTab-tab').click();
  await expect(page.locator('#PixelString_enable')).toBeChecked({ timeout: 15_000 });
}
test.afterEach(() => {
  expect(errors, 'the page threw').toEqual([]);
});

const options = (page: Page, sel: string) =>
  page.locator(`${sel} option`).evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).textContent!.trim()));

test('a BeagleBone cape that names no driver offers Falcon v4 on its differential ports', async ({ page }) => {
  writeFile(CONFIG, JSON.stringify(stringsConfig()));
  await openStrings(page);
  await expect(page.locator('#DifferentialType4')).toHaveCount(1);
  // BBB48String's receivers: Falcon v4, no v5 (that needs BBShiftString's listeners).
  expect(await options(page, '#DifferentialType4')).toEqual(['Standard', 'Smart v1', 'Smart v2', 'Falcon v4']);
});

test('a saved Falcon v4 port on a cape that names no driver is drawn back as Falcon v4', async ({ page }) => {
  // 15 + 2: two v4 receivers.
  const v4 = { differentialType: 17 };
  writeFile(CONFIG, JSON.stringify(stringsConfig({ 4: v4, 5: v4, 6: v4, 7: v4 })));
  await openStrings(page);
  await expect(page.locator('#DifferentialType4')).toHaveValue('4');
  await expect(page.locator('#DifferentialCount4')).toHaveValue('2');
});
