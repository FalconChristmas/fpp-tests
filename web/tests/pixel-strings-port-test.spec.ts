import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The Pixel Strings tab's Test column: a box per port that limits the
// Testing dropdown to the ticked ports (fppd's Output Specific test with a
// "ports" list).  Regression: fpp 32ad918dc.  The boxes were an unlabelled
// first column, far from the Testing dropdown on the right; and choosing a
// pattern with nothing ticked lit every port while every box stayed empty,
// so ticking one port and unticking it went from all lit, to one, to none.
// Now the column is the last one, headed "Test", and choosing a pattern with
// nothing ticked ticks every port, as does a running test with no port list.
//
// Harness as in pixel-strings-more.spec.ts: the test player claims to be a
// BeagleBone with a four-port string cape for the length of each test.

test.skip(!container, 'changes the platform and config inside the run-web.sh container');

const PLATFORM = '/etc/fpp/platform';
const MEDIA = '/home/fpp/media';
const STRINGS_DIR = `${MEDIA}/tmp/strings`;
const CAPE_FILE = `${STRINGS_DIR}/FppTestsPortTest.json`;
const CAPE_INFO = `${MEDIA}/tmp/cape-info.json`;
const CONFIG = `${MEDIA}/config/co-bbbStrings.json`;

const PINS = ['P8-08', 'P8-10', 'P8-12', 'P8-14'];
const CAPE = {
  name: 'FppTestsPortTest', longName: 'fpp-tests 4-port string cape', numSerial: 0,
  outputs: PINS.map((pin) => ({ pin })),
  groups: [{ start: 1, count: PINS.length }],
};
const CAPE_INFO_JSON = {
  id: CAPE.name, name: 'fpp-tests strings', version: '1.0', serialNumber: 'SN0001',
  provides: ['strings'], verifiedKeyId: 'ft',
};
const STRINGS = {
  channelOutputs: [{
    type: 'BBB48String', subType: CAPE.name, pinoutVersion: '1.x', enabled: 1,
    startChannel: 1, channelCount: -1, outputCount: PINS.length,
    outputs: PINS.map((_, n) => ({
      portNumber: n, protocol: 'ws2811', differentialType: 0,
      virtualStrings: [{
        description: `s${n}`, startChannel: n * 150, pixelCount: 50, groupCount: 0, reverse: 0,
        colorOrder: 'RGB', nullNodes: 0, endNulls: 0, zigZag: 0, brightness: 100, gamma: '1.0',
      }],
    })),
  }],
};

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
  writeFile(CAPE_INFO, JSON.stringify(CAPE_INFO_JSON));
  writeFile(CONFIG, JSON.stringify(STRINGS));
});
test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
  for (const [p, content] of Object.entries(saved)) {
    if (content === null) inPlayer('rm', '-f', p);
    else writeFile(p, content);
  }
});

let errors: string[] = [];
// The Test Start/Stop commands the page sends, as their args.
let sent: string[][] = [];
async function openStrings(page: Page) {
  errors = [];
  sent = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('api/command')) {
      const body = JSON.parse(r.postData() ?? '{}');
      if (/^Test (Start|Stop)$/.test(body.command)) sent.push([body.command, ...(body.args ?? [])]);
    }
  });
  await page.goto('/channeloutputs.php');
  await page.locator('#stringTab-tab').click();
  await expect(page.locator('#PixelString_enable')).toBeChecked({ timeout: 15_000 });
  await expect(page.locator('#PixelString .pixelTestPort')).toHaveCount(PINS.length);
}
test.afterEach(() => {
  expect(errors, 'the page threw').toEqual([]);
});

const boxes = (page: Page) => page.locator('#PixelString tbody .pixelTestPort');
const ticked = (page: Page) => page.locator('#PixelString tbody .pixelTestPort:checked').count();
// The ports list of the last Test Start sent, or 'every port' without one.
const lastPorts = () => {
  const start = [...sent].reverse().find((s) => s[0] === 'Test Start');
  if (!start) return 'none sent';
  return start.length > 5 ? JSON.parse(start[5]).ports : 'every port';
};

test('the Test column is the last one, labelled, with its boxes under it', async ({ page }) => {
  await openStrings(page);
  for (const hideProtocol of [false, true]) {
    await page.evaluate((h) => document.body.classList.toggle('noPixelProtocolColumn', h), hideProtocol);
    const r = await page.evaluate(() => {
      const shown = (c: Element) => getComputedStyle(c).display !== 'none';
      // the header row the page shows (floatThead draws a copy over the table's own)
      const heads = [...document.querySelectorAll('#PixelString thead tr, div[aria-labelledby="PixelString"] .floatThead-table thead tr')]
        .filter((tr) => !tr.classList.contains('size-row') && tr.getBoundingClientRect().width > 0) as HTMLTableRowElement[];
      const head = [...heads[heads.length - 1].cells].filter(shown);
      const body = [...(document.querySelector('#PixelString tbody .pixelTestPort')!.closest('tr') as HTMLTableRowElement).cells].filter(shown);
      const last = head[head.length - 1];
      return {
        lastHeader: last.textContent!.trim(),
        selectAllInLastHeader: !!last.querySelector('#PixelTestPortAll'),
        boxInLastCell: !!body[body.length - 1].querySelector('.pixelTestPort'),
        sameColumns: head.length === body.length,
        lastLeftDelta: Math.abs(last.getBoundingClientRect().left - body[body.length - 1].getBoundingClientRect().left),
      };
    });
    const state = hideProtocol ? 'Protocol hidden' : 'Protocol shown';
    expect(r.lastHeader, state).toBe('Test');
    expect(r.selectAllInLastHeader, state).toBe(true);
    expect(r.boxInLastCell, state).toBe(true);
    expect(r.sameColumns, state).toBe(true);
    expect(r.lastLeftDelta, state).toBeLessThan(3);
  }
});

test('hiding the Protocol column on a single-protocol cape leaves the Port column', async ({ page }) => {
  // Regression: fpp bceb0a8c4.  The Protocol column was hidden by position
  // (the 2nd cell of every row); the Test column put in front of it made the
  // 2nd body cell the port's, so on a ws281x-only cape every port label
  // vanished.  It is now hidden by class.
  await openStrings(page);
  await page.evaluate(() => document.body.classList.add('noPixelProtocolColumn'));
  const label = page.locator('#PixelString tbody tr td.vsPortLabel').first();
  await expect(label, 'the port label hides with the Protocol column').toBeVisible();
  await expect(label).not.toHaveText('');
  // The control: the Protocol cells are what went.
  await expect(page.locator('#PixelString tbody td.pixelProtocolCell').first()).toBeHidden();
});

test('choosing a pattern with nothing ticked ticks every port, and the boxes then say what is lit', async ({ page }) => {
  await openStrings(page);
  expect(await ticked(page)).toBe(0);

  await page.locator('#PixelTestPatternType').selectOption('1');
  await expect.poll(() => ticked(page)).toBe(PINS.length);
  await expect(page.locator('#PixelTestPortAll')).toBeChecked();
  // sent without a list: every port, as before the boxes existed
  await expect.poll(lastPorts).toBe('every port');

  // a status push after the start, once applied, must not untick them
  // (pixelTestPortsApplied is the last test status the page applied)
  await page.waitForFunction(() => {
    const a = (window as any).pixelTestPortsApplied;
    return !!a && JSON.parse(a).enabled == 1;
  }, null, { timeout: 15_000 });
  expect(await ticked(page)).toBe(PINS.length);

  await boxes(page).nth(0).uncheck();
  await expect.poll(lastPorts).toEqual([1, 2, 3]);
  expect(await page.locator('#PixelTestPortAll').evaluate((e) => (e as HTMLInputElement).indeterminate)).toBe(true);

  // unticking the rest lights nothing, rather than every port again
  for (const n of [1, 2, 3]) await boxes(page).nth(n).uncheck();
  await expect.poll(lastPorts).toEqual([]);
  expect(await ticked(page)).toBe(0);

  // Off stops the test and leaves the ticks alone
  await boxes(page).nth(2).check();
  await expect.poll(lastPorts).toEqual([2]);
  await page.locator('#PixelTestPatternType').selectOption('0');
  await expect.poll(() => sent[sent.length - 1]?.[0]).toBe('Test Stop');
  expect(await ticked(page)).toBe(1);

  // a pattern chosen with some ports ticked tests just those
  await page.locator('#PixelTestPatternType').selectOption('4');
  await expect.poll(lastPorts).toEqual([2]);
  expect(await ticked(page)).toBe(1);
});

test('a test started elsewhere without a port list shows every port ticked', async ({ page, request }) => {
  await openStrings(page);
  expect(await ticked(page)).toBe(0);
  await request.post('/api/command', {
    data: { command: 'Test Start', args: ['2000', 'Output Specific', 'BBB Pixel Strings', '1'] },
  });
  await expect.poll(() => ticked(page), { timeout: 10_000 }).toBe(PINS.length);

  // and one started with a list shows just those
  await request.post('/api/command', {
    data: { command: 'Test Start', args: ['2000', 'Output Specific', 'BBB Pixel Strings', '1', JSON.stringify({ ports: [1, 3] })] },
  });
  await expect.poll(() => boxes(page).evaluateAll((b) => b.map((e) => (e as HTMLInputElement).checked)), { timeout: 10_000 })
    .toEqual([false, true, false, true]);
});

test('the box in the Test heading ticks and clears every port, and a running test follows', async ({ page }) => {
  await openStrings(page);
  const all = page.locator('#PixelTestPortAll');
  await boxes(page).nth(2).check();
  await page.locator('#PixelTestPatternType').selectOption('1');
  await expect.poll(lastPorts).toEqual([2]);
  await all.check();
  expect(await ticked(page)).toBe(PINS.length);
  await expect.poll(lastPorts).toEqual([0, 1, 2, 3]);
  await all.uncheck();
  expect(await ticked(page)).toBe(0);
  await expect.poll(lastPorts).toEqual([]);
});
