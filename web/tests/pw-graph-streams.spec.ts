import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';

// The PipeWire graph page (pipewire-graph.php): a stream with sound and
// picture drawn as one box, moving boxes about, and the panel for the one
// picked.  The graph it reads (/api/pipewire/graph) is answered here, so no
// PipeWire is needed.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

type GraphNode = { id: number; name: string; description: string; mediaClass: string; state: string; properties: object };
const node = (id: number, name: string, mediaClass: string, description: string, state = 'idle', properties: object = {}): GraphNode =>
  ({ id, name, description, mediaClass, state, properties });
const port = (id: number, nodeId: number, direction: string, channel: string) => ({ id, nodeId, direction, channel, name: `${direction}_${channel}` });
const link = (id: number, a: number, ap: number, b: number, bp: number) => ({ id, outputNodeId: a, outputPortId: ap, inputNodeId: b, inputPortId: bp, state: 'active' });

const GRAPH = () => ({
  nodes: [
    node(1, 'fppd_stream_1', 'Stream/Output/Audio', 'FPP Media Stream 1', 'idle', { 'fpp.stream.slot': 1, 'fpp.stream.target': 'fpp_input_music' }),
    node(2, 'fppd_video_stream_1', 'Stream/Output/Video', 'Video 1', 'running', { 'fpp.video.stream': true, 'fpp.video.slot': 1 }),
    node(3, 'fpp_audio_src_7_porch', 'Audio/Source', 'porch audio', 'idle'),
    node(4, 'fpp_video_src_7_porch', 'Video/Source', 'Porch Cam', 'running', { 'fpp.video.slot': 2, 'video.format': '1280x720' }),
    node(5, 'fppd_stream_2', 'Stream/Output/Audio', 'FPP Media Stream 2'),
    node(6, 'fpp_input_music', 'Audio/Sink', 'Music', 'idle'),
    node(7, 'fpp_hdmi_direct_1', 'Video/Sink', 'HDMI', 'running', { 'fpp.hdmi.connector': 'HDMI-A-1' }),
  ],
  ports: [port(11, 1, 'output', 'FL'), port(21, 2, 'output', 'V'), port(31, 3, 'output', 'FL'), port(41, 4, 'output', 'V'),
    port(51, 5, 'output', 'FL'), port(61, 6, 'input', 'FL'), port(71, 7, 'input', 'V')],
  links: [link(100, 1, 11, 6, 61), link(101, 2, 21, 7, 71)],
});

const box = (page: Page, label: RegExp | string) => page.locator('g.pw-node', { has: page.locator('.pw-node-label', { hasText: label }) });
const ends = (page: Page) => page.locator('path.pw-link').evaluateAll((ls) => ls.map((l) => {
  const n = l.getAttribute('d')!.match(/-?[\d.]+(e-?\d+)?/g)!.map(Number);
  return [n[0], n[1], n[n.length - 2], n[n.length - 1]];
}));
const at = (page: Page, label: string) => box(page, label).evaluate((g) =>
  g.getAttribute('transform')!.match(/-?[\d.]+(e-?\d+)?/g)!.slice(0, 2).map(Number));

async function openGraph(page: Page, graph: object, boxes: number) {
  await page.route((u) => u.pathname === '/api/pipewire/graph', (r) => r.fulfill({ json: graph }));
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.goto('/pipewire-graph.php');
  await expect(page.locator('g.pw-node')).toHaveCount(boxes, { timeout: 20_000 });
  await settled(page);
}

// The page glides to a view of the whole graph (d3's zoom, kept on the SVG):
// wait for that to have come to rest, so a box is where the mouse goes for it.
async function settled(page: Page) {
  let last = '';
  await expect.poll(async () => {
    const now = await page.locator('svg:has(g.pw-node)').evaluate((v) => { const z = (v as any).__zoom; return z ? `${z.k} ${z.x} ${z.y}` : ''; });
    const still = now === last && now !== '' && now !== '1 0 0';
    last = now;
    return still;
  }, { intervals: [200], message: 'the view was never fitted to the graph' }).toBe(true);
}

async function drag(page: Page, label: string) {
  const b = (await box(page, label).locator('rect').first().boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + 8);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 60, b.y + 98, { steps: 4 });
  await page.mouse.up();
}

test('the sound and picture of one stream are one box, running if either half is', async ({ page }) => {
  await openGraph(page, GRAPH(), 5);
  const media = box(page, 'FPP Media Stream 1 (A+V)');
  await expect(media).toHaveCount(1);
  await expect(media).toContainText('audio + video · slot 1 · → music');
  await expect(media.locator('circle.pw-port-dot')).toHaveCount(2);
  const camera = box(page, 'Porch Cam (A+V)');
  await expect(camera).toContainText('audio + video · 1280x720 · slot 2');
  await expect(box(page, 'HDMI')).toContainText('HDMI-A-1');
  // One with no picture is left as it is.
  await expect(box(page, /^FPP Media Stream 2$/)).toHaveCount(1);
  // The picture's link leaves from the box they share.
  const [x, y] = await at(page, 'FPP Media Stream 1 (A+V)');
  const video = (await ends(page)).map(([x1, y1]) => [x1 - x, y1 - y]);
  expect(video, JSON.stringify(video)).toHaveLength(2);
  for (const [dx, dy] of video) {
    expect(dx).toBeGreaterThanOrEqual(0);
    expect(dx).toBeLessThan(400);
    expect(Math.abs(dy)).toBeLessThan(200);
  }
  await media.dispatchEvent('click');
  await expect(page.locator('#pw-detail-panel')).toHaveClass(/show/);
  await expect(page.locator('#pw-detail-panel')).toContainText('fppd_stream_1');
  await expect(page.locator('#pw-detail-panel')).toContainText('running');
  await page.locator('#btnCloseDetail').click();
  await expect(page.locator('#pw-detail-panel')).not.toHaveClass(/show/);
  await expect(page.locator('g.pw-node.selected')).toHaveCount(0);
});

test('a box dragged aside takes its links along, and Reset Layout puts it back', async ({ page }) => {
  await openGraph(page, GRAPH(), 5);
  const label = 'Music';
  const home = await at(page, label);
  const before = await ends(page);
  await drag(page, label);
  const moved = await at(page, label);
  const by = [moved[0] - home[0], moved[1] - home[1]];
  expect(by[1]).toBeGreaterThan(20);
  const after = await ends(page);
  const i = before.findIndex((l, k) => l[3] !== after[k][3]);
  expect(i, 'no link followed the box').toBeGreaterThan(-1);
  expect(after[i][2] - before[i][2]).toBeCloseTo(by[0], 0);
  expect(after[i][3] - before[i][3]).toBeCloseTo(by[1], 0);
  expect(after[i].slice(0, 2), 'the end at the other box moved').toEqual(before[i].slice(0, 2));
  expect(after[1 - i]).toEqual(before[1 - i]);

  await page.locator('#btnResetLayout').click();
  await expect.poll(() => at(page, label)).toEqual(home);
  await expect.poll(() => ends(page)).toEqual(before);
});

test('a click on a box opens its panel, also when the mouse slips a little; a drag does not', async ({ page }) => {
  // Regression: 30e1f1266.
  // A press used to move the box to the front of the drawing, and the browser
  // then sends no click for it.
  await openGraph(page, GRAPH(), 5);
  const panel = page.locator('#pw-detail-panel');
  for (const [label, name, slip] of [['Music', 'fpp_input_music', 0], ['HDMI', 'fpp_hdmi_direct_1', 2]] as const) {
    const b = (await box(page, label).locator('rect').first().boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + 8);
    await page.mouse.down();
    if (slip) await page.mouse.move(b.x + b.width / 2 + slip, b.y + 8);
    await page.mouse.up();
    await expect(panel, `${label}, slipping ${slip} px`).toHaveClass(/show/);
    await expect(panel).toContainText(name);
    await page.locator('#btnCloseDetail').click();
    await expect(panel).not.toHaveClass(/show/);
  }
  await drag(page, 'Music');
  await expect(panel).not.toHaveClass(/show/);
  // Dragged, it is in front of the others.
  expect(await box(page, 'Music').evaluate((g) => g === g.parentElement!.lastElementChild)).toBe(true);
});

test('a box stays where it was dragged when the graph refreshes itself', async ({ page }) => {
  const graph = GRAPH();
  await openGraph(page, graph, 5);
  await drag(page, 'Music');
  const moved = await at(page, 'Music');
  // The page asks again every 10 s; a new node shows that it drew the answer.
  graph.nodes.push(node(8, 'fpp_group_yard', 'Audio/Sink', 'Yard'));
  await expect(box(page, 'Yard')).toHaveCount(1, { timeout: 15_000 });
  expect(await at(page, 'Music')).toEqual(moved);
});
