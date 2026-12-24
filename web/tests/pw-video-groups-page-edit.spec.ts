import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { usesPipewirePage } from './pw-config-files';

// The Video Output Groups page's editor (pipewire-video.php).  Save is real:
// the receiving end is pipewire-video-groups.json, whose way to the displays
// is in pw-video-apply.spec.ts.  The displays and overlay models to pick from
// are the test's, and so is the apply's answer.

test.skip(!container, 'saves the groups inside the run-web.sh container');

const FILE = 'pipewire-video-groups.json';
const { write, read } = usesPipewirePage(FILE);
const groups = (): any[] => read(FILE)?.videoOutputGroups ?? [];

async function openPage(page: Page, count: number, applyStatus = 200) {
  const applies: string[] = [];
  await page.route('**/api/pipewire/video/connectors', (r) => r.fulfill({ json: {
    connectors: ['HDMI-A-1', 'HDMI-A-2'].map((connector) => ({ connector, connected: true, width: 1920, height: 1080 })),
    overlayModels: [{ name: 'Matrix', width: 64, height: 32 }, { name: 'Tree', width: 20, height: 50 }],
  } }));
  await page.route('**/api/pipewire/video/input-sources', (r) => r.fulfill({ json: {
    videoInputSources: [{ id: 7, name: 'Cam', enabled: true, pipeWireNodeName: 'fpp_video_src_7_cam' }] } }));
  await page.route('**/api/pipewire/video/groups/apply', (r) => {
    applies.push(r.request().method());
    return r.fulfill(applyStatus === 200
      ? { json: { status: 'OK', message: 'fpp-tests applied' } }
      : { status: applyStatus, json: { status: 'ERROR', message: 'fpp-tests apply refusal' } });
  });
  await page.goto('/pipewire-video.php');
  await expect(page.locator('#pipewireStatus button[onclick="AddGroup()"]')).toBeEnabled({ timeout: 15_000 });
  await expect(cards(page)).toHaveCount(count);
  return applies;
}

const cards = (page: Page) => page.locator('.group-card');
const member = (page: Page, g: number, m: number) => cards(page).nth(g).locator(`tr[data-member="${m}"]`);
const typeOf = (page: Page, g: number, m: number) => member(page, g, m).locator('select[onchange^="UpdateMemberType"]');
const field = (page: Page, g: number, m: number, name: string) => member(page, g, m).locator(`[onchange*="'${name}'"]`);
const addMember = (page: Page, g: number) => cards(page).nth(g).locator('button[onclick^="AddMember"]').click();
const notice = (page: Page, text: string) => page.locator('.jGrowl-message', { hasText: text });
const toolbar = (page: Page, fn: string) => page.locator(`#bottomToolbar button[onclick="${fn}()"]`);
async function type(page: Page, g: number, m: number, name: string, value: string) {
  await field(page, g, m, name).fill(value);
  await field(page, g, m, name).press('Tab');
}
async function save(page: Page) {
  await toolbar(page, 'SaveGroups').click();
  await expect(notice(page, 'Video output groups saved')).toBeVisible();
}

test('a video group with a display, an overlay, an RTP and an RTSP output is saved as edited', async ({ page }) => {
  const old = { id: 3, name: 'Old', enabled: true, members: [{ type: 'hdmi', connector: 'HDMI-A-2', scaling: 'fill', region: 'left' }] };
  write(FILE, { videoOutputGroups: [old] });
  await openPage(page, 1);
  await page.locator('#pipewireStatus button[onclick="AddGroup()"]').click();
  await expect(cards(page)).toHaveCount(2);
  await cards(page).nth(1).locator('.group-name-input').fill('Front Wall');
  await cards(page).nth(1).locator('.group-name-input').press('Tab');

  for (let i = 0; i < 5; i++) await addMember(page, 1);
  // Each display is offered once: the second Add takes the free one.
  await expect(field(page, 1, 0, 'connector')).toHaveValue('HDMI-A-1');
  await expect(field(page, 1, 1, 'connector')).toHaveValue('HDMI-A-2');
  await field(page, 1, 0, 'region').selectOption('custom');
  await type(page, 1, 0, 'cropX', '25');
  await type(page, 1, 0, 'cropWidth', '50');
  await field(page, 1, 1, 'scaling').selectOption('stretch');
  await typeOf(page, 1, 2).selectOption('overlay');
  await field(page, 1, 2, 'overlayModel').selectOption('Tree');
  await typeOf(page, 1, 3).selectOption('rtp');
  await type(page, 1, 3, 'address', '192.0.2.10');
  await type(page, 1, 3, 'port', '5010');
  await field(page, 1, 3, 'encoding').selectOption('mjpeg');
  await typeOf(page, 1, 4).selectOption('rtsp');
  await type(page, 1, 4, 'mountPoint', '/wall');
  await type(page, 1, 4, 'width', '640');
  await field(page, 1, 4, 'audioEnabled').check();
  await expect(page.locator('#unsavedChangesBanner')).toBeVisible();

  await save(page);
  await expect(page.locator('#unsavedChangesBanner')).toHaveCount(0);
  expect(groups()[0]).toEqual(old);
  expect(groups()[1]).toEqual({ id: 4, name: 'Front Wall', enabled: true, pipeWireNodeName: 'fpp_video_group_4_front_wall', members: [
    { type: 'hdmi', connector: 'HDMI-A-1', scaling: 'fit', region: 'custom', cropX: 25, cropWidth: 50 },
    { type: 'hdmi', connector: 'HDMI-A-2', scaling: 'stretch', region: 'full' },
    // Nothing of the display it was added as is left in the others.
    { type: 'overlay', overlayModel: 'Tree' },
    { type: 'rtp', address: '192.0.2.10', port: 5010, encoding: 'mjpeg' },
    { type: 'rtsp', mountPoint: '/wall', width: 640, audioEnabled: true },
  ] });

  await openPage(page, 2);
  await expect(field(page, 1, 2, 'overlayModel')).toHaveValue('Tree');
  await expect(field(page, 1, 3, 'address')).toHaveValue('192.0.2.10');
  await expect(field(page, 1, 4, 'mountPoint')).toHaveValue('/wall');
});

test("a video group's source and stream slots are saved as picked", async ({ page }) => {
  write(FILE, { videoOutputGroups: [
    { id: 1, name: 'Slots', enabled: true, members: [] },
    { id: 2, name: 'Cam', enabled: true, streamSlots: [2], members: [] },
    { id: 3, name: 'Back', enabled: true, videoSource: 'fpp_video_src_7_cam', members: [] },
  ] });
  await openPage(page, 3);
  const source = (n: number) => cards(page).nth(n).locator('select[onchange^="UpdateGroupSource"]');
  await page.locator('#slot_all_1').uncheck();
  for (const s of [1, 3, 5]) await page.locator(`#slot_1_${s}`).uncheck();
  await source(1).selectOption('fpp_video_src_7_cam');
  await source(2).selectOption('');
  await save(page);
  const [slots, cam, back] = groups();
  expect(slots.streamSlots).toEqual([2, 4]);
  // A camera is not a stream slot's, so the slots go with the choice.
  expect(cam).toEqual({ id: 2, name: 'Cam', enabled: true, videoSource: 'fpp_video_src_7_cam', members: [] });
  expect(back).toEqual({ id: 3, name: 'Back', enabled: true, members: [] });

  // All again is no list at all.
  await openPage(page, 3);
  await expect(page.locator('#slot_1_4')).toBeChecked();
  await expect(page.locator('#slot_1_1')).not.toBeChecked();
  await page.locator('#slot_all_1').check();
  await save(page);
  expect(groups()[0]).not.toHaveProperty('streamSlots');
});

test('removing a video output or group takes the one picked, and the last group can go too', async ({ page }) => {
  const g = (id: number, name: string) => ({ id, name, enabled: true, members: ['A', 'B', 'C'].map((m) => ({ type: 'rtsp', mountPoint: `/${name}${m}` })) });
  write(FILE, { videoOutputGroups: [g(1, 'One'), g(2, 'Two'), g(3, 'Three')] });
  await openPage(page, 3);
  await member(page, 2, 1).locator('button[onclick^="RemoveMember"]').click();
  await expect(cards(page).nth(2).locator('tr[data-member]')).toHaveCount(2);
  const del = (n: number) => cards(page).nth(n).locator('button[onclick^="DeleteGroup"]');
  page.once('dialog', (d) => d.dismiss());
  await del(1).click();
  await expect(cards(page)).toHaveCount(3);
  page.once('dialog', (d) => d.accept());
  await del(1).click();
  await expect(cards(page)).toHaveCount(2);
  await save(page);
  expect(groups().map((x) => [x.name, x.members.map((m: any) => m.mountPoint)])).toEqual([
    ['One', ['/OneA', '/OneB', '/OneC']], ['Three', ['/ThreeA', '/ThreeC']]]);

  await openPage(page, 2);
  for (const left of [1, 0]) {
    page.once('dialog', (d) => d.accept());
    await del(0).click();
    await expect(cards(page)).toHaveCount(left);
  }
  await save(page);
  expect(groups()).toEqual([]);
});

test('a video group save or apply that fails says so, and a failed save applies nothing', async ({ page }) => {
  write(FILE, { videoOutputGroups: [{ id: 1, name: 'Wall', enabled: true, members: [] }] });
  await openPage(page, 1, 500);
  await toolbar(page, 'ApplyGroups').click();
  await expect(notice(page, 'Failed to apply: fpp-tests apply refusal')).toBeVisible();
  await expect(page.locator('#applyOverlay')).toBeHidden();

  const applies = await openPage(page, 1);
  await page.route('**/api/pipewire/video/groups', (r) => r.request().method() === 'POST'
    ? r.fulfill({ status: 500, json: { status: 'ERROR', saved: false, message: 'fpp-tests save refusal' } })
    : r.continue());
  await page.locator('#pipewireStatus button[onclick="AddGroup()"]').click();
  await toolbar(page, 'SaveGroups').click();
  await expect(notice(page, 'Failed to save: fpp-tests save refusal')).toBeVisible();
  await toolbar(page, 'ApplyGroups').click();
  await expect(notice(page, 'Failed to save before apply: fpp-tests save refusal')).toBeVisible();
  await expect(page.locator('#applyOverlay')).toBeHidden();
  await expect(page.locator('#unsavedChangesBanner')).toBeVisible();
  expect(applies).toEqual([]);
});
