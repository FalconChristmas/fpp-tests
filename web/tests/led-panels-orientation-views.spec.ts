import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { barrier } from './fail-api';

// How a panel's orientation is set on the LED Panel Matrices tab, and what
// Save writes for it.  The config holds each panel's orientation as seen
// from the FRONT of the display; the page draws the grid from the back by
// default, where a quarter turn reads the other way round, so it maps the
// arrow it shows to the one it saves (and back on load).  A wrong mapping
// is a panel drawn upside down or mirrored, so the check is the saved
// panels[].orientation and fppd's matrix, not the arrow.  The simple
// grid's first click (back view, N to R saved as L) is
// led-panels-page.spec.ts's; this is every other step, the front view, the
// Advanced Layout canvas's Rotate button, and Auto Layout on a cape with
// too few outputs left.

test.skip(!container, 'writes the channel output config inside the run-web.sh container');

const OUTPUTS = '/home/fpp/media/config/channeloutputs.json';
const PLATFORM = '/etc/fpp/platform';
const CAPE = '/home/fpp/media/tmp/panels/FppTestsPanels.json';

function writeOutputs(value: unknown) {
  inPlayer('sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', JSON.stringify(value), OUTPUTS);
}

let savedOutputs: string | null = null;
test.beforeEach(() => {
  const out = inPlayer('sh', '-c', `if [ -e ${OUTPUTS} ]; then echo yes; cat ${OUTPUTS}; else echo no; fi`);
  savedOutputs = out.startsWith('yes\n') ? out.slice(4) : null;
});
test.afterEach(async ({ request }) => {
  if (savedOutputs === null) {
    writeOutputs({ channelOutputs: [] });
    await expect.poll(async () => (await panelModel(request)) ?? null, { timeout: 10_000 }).toBeNull();
    inPlayer('rm', '-f', OUTPUTS);
  } else {
    inPlayer('sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', savedOutputs, OUTPUTS);
  }
});

// A ColorLight matrix (the panel output the container's fppd builds) of
// cols x rows 32x16 panels, as the page saves one.
function colorlight(cols: number, rows: number, orientation: (r: number, c: number) => string = () => 'N', over: object = {}) {
  const panels = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      panels.push({ outputNumber: r, panelNumber: cols - c - 1, colorOrder: '', xOffset: c * 32, yOffset: r * 16,
                    orientation: orientation(r, c), row: r, col: c });
    }
  }
  return {
    cfgVersion: 3, type: 'LEDPanelMatrix', subType: 'ColorLight5a75', panelMatrixID: 1, enabled: 1, startChannel: 1,
    channelCount: cols * rows * 32 * 16 * 3, interface: 'eth0', ledPanelsWidth: 32 * cols, ledPanelsHeight: 16 * rows,
    panelWidth: 32, panelHeight: 16, panelScan: 8, ledPanelsSize: '32x16x8', ledPanelsLayout: `${cols}x${rows}`,
    LEDPanelCols: cols, LEDPanelRows: rows, colorOrder: 'RGB', gamma: '2.2', brightness: 10, ledPanelsOutputs: 24,
    ledPanelsPanelsPerOutput: 24, panels, ...over,
  };
}

async function openPanels(page: Page) {
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Y' : undefined));
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-LEDPanels-tab').click();
  await expect(page.locator('#panelMatrix1 .LEDPanelOutputNumber_0_0')).toBeAttached({ timeout: 15_000 });
}

const panelSave = (page: Page) => page.locator('#tab-LEDPanels input[type=button][value="Save"]:not(.Zebra_Pin_Clone *)');

async function savedMatrix(request: APIRequestContext, id = 1) {
  const c = await (await request.get('/api/configfile/channeloutputs.json')).json();
  return c.channelOutputs.find((o: any) => o.type === 'LEDPanelMatrix' && Number(o.panelMatrixID ?? 1) === id);
}
const savedPanel = async (request: APIRequestContext, r: number, c: number) =>
  (await savedMatrix(request))?.panels?.find((p: any) => p.row === r && p.col === c);

async function panelModel(request: APIRequestContext) {
  return ((await (await request.get('/api/models')).json()) as any[]).find((m) => m.Name === 'LED Panels');
}
const modelSize = async (request: APIRequestContext) => {
  const pm = await panelModel(request);
  return pm ? `${pm.ChannelCount / 3 / pm.StringCount}x${pm.StringCount}` : 'none';
};

const arrow = (page: Page, r: number, c: number) => page.locator(`#panelMatrix1 .LEDPanelOrientation_${r}_${c}`);
const shown = (page: Page, r: number, c: number) => arrow(page, r, c).getAttribute('data-orientation');

// Saves and waits for the file to have the panel's orientation.
// Each save puts up a "saved" notice, and on a slow player three of them
// stack down over the Save button (1920x1080).  jGrowl keeps its notices up
// while the pointer is on one, as a click's retries keep it, so the click
// never lands: the pointer goes elsewhere and the notices are closed first.
// The file is written before the browser has the answer, so the notice is
// waited for too: one that came up after the next save's close covered its
// button for the rest of the test.
async function saveAndExpect(page: Page, request: APIRequestContext, r: number, c: number, orientation: string) {
  await page.mouse.move(5, 5);
  await page.evaluate(() => (window as any).$('#jGrowl').jGrowl('close'));
  await expect(page.locator('#jGrowl .jGrowl-message')).toHaveCount(0, { timeout: 5_000 });
  await panelSave(page).click();
  await expect(page.locator('#jGrowl .jGrowl-message', { hasText: 'Channel Output configuration saved' }))
    .toHaveCount(1, { timeout: 15_000 });
  await expect.poll(async () => (await savedPanel(request, r, c))?.orientation, { timeout: 15_000 }).toBe(orientation);
}

test('seen from the back, each click turns the arrow a quarter turn clockwise, saved as the front view\'s mirror', async ({ page, request }) => {
  writeOutputs({ channelOutputs: [colorlight(2, 1)] });
  await openPanels(page);
  await expect(page.locator('#panelMatrix1 .LEDPanelTable')).toContainText('Back View');
  const steps: [string, string][] = [['R', 'L'], ['U', 'U'], ['L', 'R'], ['N', 'N']];
  for (const [arrowShows, saved] of steps) {
    await arrow(page, 0, 0).click();
    expect(await shown(page, 0, 0)).toBe(arrowShows);
    await saveAndExpect(page, request, 0, 0, saved);
    expect((await savedPanel(request, 0, 1)).orientation, 'the panel beside it').toBe('N');
  }
});

test('a panel saved turned right opens turned left from the back, and the Front View box shows it as saved', async ({ page, request }) => {
  writeOutputs({ channelOutputs: [colorlight(2, 1, (r, c) => (c === 0 ? 'R' : 'U'))] });
  await openPanels(page);
  expect(await shown(page, 0, 0)).toBe('L');
  expect(await shown(page, 0, 1)).toBe('U');
  await page.locator('#panelMatrix1 .LEDPanelUIFrontView').check();
  await expect(page.locator('#panelMatrix1 .LEDPanelTable')).toContainText('Front View');
  expect(await shown(page, 0, 0)).toBe('R');
  expect(await shown(page, 0, 1)).toBe('U');
  // From the front a click turns it anticlockwise, and is saved as shown.
  const steps = ['N', 'L', 'U', 'R'];
  for (const s of steps) {
    await arrow(page, 0, 0).click();
    expect(await shown(page, 0, 0)).toBe(s);
    await saveAndExpect(page, request, 0, 0, s);
  }
  const m = await savedMatrix(request);
  expect(m.LEDPanelUIFrontView).toBe(true);
  // A panel on its side is 16 wide, so the next one starts there.
  expect((await savedPanel(request, 0, 1)).xOffset).toBe(16);
  await expect.poll(() => modelSize(request), { timeout: 15_000 }).toBe('48x32');

  // Read back: the page opens in the front view with the arrows as saved.
  await openPanels(page);
  await expect(page.locator('#panelMatrix1 .LEDPanelUIFrontView')).toBeChecked();
  expect(await shown(page, 0, 0)).toBe('R');
  expect(await shown(page, 0, 1)).toBe('U');
});

// The Advanced Layout canvas: its panel groups, in panel pixels.
const canvasState = (page: Page) => page.evaluate(() => (0, eval)(`(() => {
  const c = AdvancedUIcanvas1;
  const groups = Object.values(c.panelGroups || {}).map((pg) => ({ n: pg.panelNumber,
    x: Math.round(pg.group.left / c.uiScale), y: Math.round(pg.group.top / c.uiScale), o: pg.group.orientation }));
  return { w: c.canvasWidth / c.uiScale, h: c.canvasHeight / c.uiScale, groups };
})()`));
const selectPanel = (page: Page, n: number) => page.evaluate((n) => (0, eval)(`(() => {
  const c = AdvancedUIcanvas1, g = c.panelGroups['panel-${n}'].group;
  c.ledPanelCanvas.setActiveObject(g);
  c.ledPanelCanvas.fire('selection:created', { target: g });
})()`), n);
const movePanel = (page: Page, n: number, x: number, y: number) => page.evaluate(([n, x, y]) => (0, eval)(`(() => {
  const c = AdvancedUIcanvas1, g = c.panelGroups['panel-${n}'].group;
  g.set({ left: ${x} * c.uiScale, top: ${y} * c.uiScale });
  c.ledPanelCanvas.fire('object:moving', { target: g });
})()`), [n, x, y]);

test('on the Advanced Layout canvas, Rotate turns the selected panel and Save writes the turn, its colour order and output', async ({ page, request }) => {
  writeOutputs({ channelOutputs: [colorlight(2, 1, () => 'N', { advanced: 1 })] });
  await openPanels(page);
  await expect(page.locator('#panelMatrix1 canvas#ledPanelCanvas1')).toBeVisible();
  await expect(page.locator('#panelMatrix1 .matrixSize')).toHaveText('64x16');
  const right = (await canvasState(page)).groups.find((g: any) => g.x === 32)!;
  await selectPanel(page, right.n);
  const rotate = page.locator('#panelMatrix1 button.rotate-btn');
  await rotate.click();
  // On its side the panel is 16 wide and 32 high.
  await expect(page.locator('#panelMatrix1 .matrixSize')).toHaveText('48x32');
  expect((await canvasState(page)).groups.find((g: any) => g.n === right.n).o).toBe('R');
  await selectPanel(page, right.n);
  await page.locator('#panelMatrix1 .cpColorOrder').selectOption('GRB');
  await selectPanel(page, right.n);
  await page.locator('#panelMatrix1 .cpOutputNumber').selectOption({ value: '3' });
  await saveAndExpect(page, request, 0, 1, 'R');
  const p = await savedPanel(request, 0, 1);
  expect([p.colorOrder, p.outputNumber, p.xOffset, p.yOffset]).toEqual(['GRB', 3, 32, 0]);
  expect((await savedPanel(request, 0, 0)).orientation, 'the panel not selected').toBe('N');
  await expect.poll(() => modelSize(request), { timeout: 15_000 }).toBe('48x32');

  // Three more turns go round through U and L to upright.
  for (const o of ['U', 'L', 'N']) {
    await selectPanel(page, right.n);
    await rotate.click();
    expect((await canvasState(page)).groups.find((g: any) => g.n === right.n).o).toBe(o);
  }
  await expect(page.locator('#panelMatrix1 .matrixSize')).toHaveText('64x16');
  await saveAndExpect(page, request, 0, 1, 'N');
});

test('a panel dragged past the canvas\'s top left stops there, and one dragged or turned past its bottom right grows the canvas', async ({ page, request }) => {
  writeOutputs({ channelOutputs: [colorlight(2, 1, () => 'N', { advanced: 1, LEDPanelCanvasUIPixelsWide: 96, LEDPanelCanvasUIPixelsHigh: 32 })] });
  await openPanels(page);
  await expect(page.locator('#panelMatrix1 canvas#ledPanelCanvas1')).toBeVisible();
  const wide = page.locator('#panelMatrix1 .LEDPanelCanvasUIPixelsWide');
  const high = page.locator('#panelMatrix1 .LEDPanelCanvasUIPixelsHigh');
  await expect(wide).toHaveValue('96');
  await expect(high).toHaveValue('32');
  const left = (await canvasState(page)).groups.find((g: any) => g.x === 0)!;
  await movePanel(page, left.n, -40, -40);
  let g = (await canvasState(page)).groups.find((x: any) => x.n === left.n);
  expect([g.x, g.y]).toEqual([0, 0]);
  await movePanel(page, left.n, 100, 40);
  g = (await canvasState(page)).groups.find((x: any) => x.n === left.n);
  expect([g.x, g.y]).toEqual([100, 40]);
  await expect(page.locator('#panelMatrix1 .matrixSize')).toHaveText('132x56');
  await expect(wide).toHaveValue('132');
  await expect(high).toHaveValue('56');
  // On its side there it is 32 high, 16 more than the canvas holds.
  await selectPanel(page, left.n);
  await page.locator('#panelMatrix1 button.rotate-btn').click();
  await expect(page.locator('#panelMatrix1 .matrixSize')).toHaveText('116x72');
  await expect(high).toHaveValue('72');
  await saveAndExpect(page, request, 0, 0, 'R');
  const m = await savedMatrix(request);
  const p = m.panels.find((x: any) => x.row === 0 && x.col === 0);
  expect([p.xOffset, p.yOffset]).toEqual([100, 40]);
  expect([m.LEDPanelCanvasUIPixelsWide, m.LEDPanelCanvasUIPixelsHigh]).toEqual([132, 72]);
  await expect.poll(() => modelSize(request), { timeout: 15_000 }).toBe('116x72');
});

test('a panel can be dragged anywhere on a canvas sized larger than 300x133', async ({ page, request }) => {
  // snapToGrid() keeps a dragged panel inside AdvancedUIcanvas.canvasWidth
  // and canvasHeight, which are the 900x400 screen pixels the canvas starts
  // at (300x133 panel pixels at its 3x scale) and never change: the canvas
  // size settings resize the canvas, not those.  So on a canvas set to 400
  // pixels wide a panel stops at x 268, and a display wider than 300 pixels
  // cannot be laid out.  (The test above is the control: inside 300x133 a
  // drag lands where it is put.)
  test.fail(true, 'snapToGrid bounds a drag by the canvas\'s first size, not its size settings (FUTURE.md)');
  writeOutputs({ channelOutputs: [colorlight(2, 1, () => 'N', { advanced: 1, LEDPanelCanvasUIPixelsWide: 400, LEDPanelCanvasUIPixelsHigh: 200 })] });
  await openPanels(page);
  await expect(page.locator('#panelMatrix1 canvas#ledPanelCanvas1')).toBeVisible();
  await expect(page.locator('#panelMatrix1 .LEDPanelCanvasUIPixelsWide')).toHaveValue('400');
  const right = (await canvasState(page)).groups.find((g: any) => g.x === 32)!;
  await movePanel(page, right.n, 350, 150);
  const g = (await canvasState(page)).groups.find((x: any) => x.n === right.n);
  expect([g.x, g.y], 'a 32x16 panel at 350,150 is inside a 400x200 canvas').toEqual([350, 150]);
});

// A BeagleBone panel cape (BBShiftPanel, 8 outputs): the page lays a second
// matrix out after the outputs the first one uses.
const capeMatrix = (id: number, start: number, outputs: number[]) => ({
  cfgVersion: 3, type: 'LEDPanelMatrix', subType: 'BBShiftPanel', panelMatrixID: id, enabled: 1, startChannel: start,
  channelCount: outputs.length * 64 * 32 * 3, ledPanelsWidth: 64, ledPanelsHeight: 32 * outputs.length, ledPanelsScan: 8,
  panelWidth: 64, panelHeight: 32, panelScan: 8, ledPanelsSize: '64x32x8', colorOrder: 'RGB', gamma: '2.2',
  brightness: 10, ledPanelsLayout: `1x${outputs.length}`, LEDPanelCols: 1, LEDPanelRows: outputs.length,
  ledPanelsOutputs: 8, ledPanelsPanelsPerOutput: 16, panelColorDepth: 8, invertedData: 0, panelOutputOrder: false,
  panelOutputBlankRow: false, panelRowAddressType: 0, panelType: 0, panelInterleave: '8', panelDataLayout: 0,
  panels: outputs.map((o, r) => ({ outputNumber: o, panelNumber: 0, colorOrder: '', xOffset: 0, yOffset: r * 32, orientation: 'N', row: r, col: 0 })),
});

test.describe('on a BeagleBone panel cape', () => {
  let savedPlatform = '';
  test.beforeEach(() => {
    savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
    inPlayer('sh', '-c', `mkdir -p /etc/fpp && printf '%s' 'BeagleBone Black' > ${PLATFORM}`);
    // What cape detection leaves for a panel cape.
    inPlayer('sh', '-c', 'mkdir -p "$(dirname "$2")" && printf "%s" "$1" > "$2"', 'sh',
      JSON.stringify({ name: 'FppTestsPanels', longName: 'fpp-tests panel cape', driver: 'BBShiftPanel',
        defaults: { LEDPanelsConnection: 'BBShiftPanel' }, controls: {}, outputs: Array.from({ length: 8 }, () => ({})) }), CAPE);
  });
  test.afterEach(() => {
    inPlayer('rm', '-f', CAPE);
    inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  });

  test('Auto Layout of more rows than the cape has outputs left warns, keeps every row on a real output, and Save refuses the overlap', async ({ page, request }) => {
    // The first matrix takes outputs 1-6 of 8; four rows for the second
    // cannot fit after it.
    writeOutputs({ channelOutputs: [capeMatrix(1, 1, [0, 1, 2, 3, 4, 5]), capeMatrix(2, 36865, [6])] });
    const before = JSON.stringify(await (await request.get('/api/configfile/channeloutputs.json')).json());
    await openPanels(page);
    await page.locator('#matrixPanelTab2 a').click();
    await expect(page.locator('#panelMatrix2.active')).toBeVisible();
    await page.locator('#panelMatrix2 .LEDPanelsLayoutRows').selectOption('4');
    await page.locator('#panelMatrix2 input[value="Auto Layout"]').click();
    await expect(page.locator('.jGrowl-notification', { hasText: 'This cape has 8 outputs and 6 are already in use' }))
      .toContainText('4 more rows will not fit');
    // The rows are moved back onto the last four outputs, not run past the
    // eighth (an output the cape does not have).
    const rows = [];
    for (let r = 0; r < 4; r++) rows.push(await page.locator(`#panelMatrix2 .LEDPanelOutputNumber_${r}_0`).inputValue());
    expect(rows).toEqual(['4', '5', '6', '7']);
    await panelSave(page).click();
    await expect(page.locator('#dialogOKPopup')).toContainText('Two panel matrices are configured to use the same cape output');
    // The refusal comes before any write; a save would have been sent by now.
    await barrier(page);
    expect(JSON.stringify(await (await request.get('/api/configfile/channeloutputs.json')).json())).toBe(before);
  });

  test('Auto Layout of rows that fit after the first matrix starts at its first free output, with no warning', async ({ page, request }) => {
    // The control for the test above.
    writeOutputs({ channelOutputs: [capeMatrix(1, 1, [0, 1, 2, 3]), capeMatrix(2, 24577, [7])] });
    await openPanels(page);
    await page.locator('#matrixPanelTab2 a').click();
    await page.locator('#panelMatrix2 .LEDPanelsLayoutRows').selectOption('3');
    await page.locator('#panelMatrix2 input[value="Auto Layout"]').click();
    const rows = [];
    for (let r = 0; r < 3; r++) rows.push(await page.locator(`#panelMatrix2 .LEDPanelOutputNumber_${r}_0`).inputValue());
    expect(rows).toEqual(['4', '5', '6']);
    await expect(page.locator('.jGrowl-notification', { hasText: 'will not fit' })).toHaveCount(0);
    await panelSave(page).click();
    await expect.poll(async () => (await savedMatrix(request, 2))?.panels?.map((p: any) => p.outputNumber).sort(), { timeout: 15_000 })
      .toEqual([4, 5, 6]);
  });
});
