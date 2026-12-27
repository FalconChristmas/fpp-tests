import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container } from './container';
import { keepingFile } from './privacy-helpers';
import { putFile } from './settings-file';
import { MAP, OTHER_OUTPUTS, fakeStreams, sendFrames, streamOpen } from './virtual-display';

// The controls under the 3D Virtual Display (virtualdisplaybody3d.php): the
// camera's sliders, what is shown and how brightly, full screen, and an
// object with its own materials.  What it draws is virtualdisplay-3d.spec.ts's
// and moving the view by hand virtualdisplay-3d-camera.spec.ts's.

test.skip(!container, 'writes the virtual display map in the run-web.sh container');
test.describe.configure({ timeout: 120_000 });

const VIEW = '/home/fpp/media/config/virtdisplay.json';
const ASSETS = '/home/fpp/media/virtualdisplay_assets';
const keeping = (fn: () => Promise<void>) => keepingFile(MAP, () => keepingFile(VIEW, () => keepingFile(OTHER_OUTPUTS, fn)));
async function open(page: Page, query = '', view: object = {}) {
  putFile(MAP, '640,480\n100,200,10,0,RGB\n300,50,-10,3,RGB\n');
  putFile(VIEW, JSON.stringify(view));
  putFile(OTHER_OUTPUTS, '{"channelOutputs": []}');
  await fakeStreams(page);
  await page.goto(`/virtualdisplaywrapper3d.php${query}`);
  await expect.poll(() => page.evaluate(() => (window as any).sceneInitialized === true), { timeout: 30_000 }).toBe(true);
  await streamOpen(page);
}
const slide = (page: Page, id: string, value: number) => page.locator(`#${id}`).evaluate((el, v) => {
  (el as HTMLInputElement).value = String(v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}, value);
const view = (page: Page) => page.evaluate(() => {
  const w = window as any, r = (v: any) => v.toArray().map(Math.round);
  return { at: r(w.camera.position), to: r(w.lookAtTarget) };
});

test('the camera sliders turn the view about what it looks at, and move that', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    for (const id of ['panXSlider', 'panYSlider', 'panZSlider', 'cameraYawSlider', 'cameraPitchSlider']) await slide(page, id, 0);
    await slide(page, 'cameraDistanceSlider', 500);
    expect(await view(page)).toEqual({ at: [0, 0, 500], to: [0, 0, 0] });
    await slide(page, 'cameraYawSlider', 90);
    expect(await view(page)).toEqual({ at: [500, 0, 0], to: [0, 0, 0] });
    await slide(page, 'cameraPitchSlider', 30);
    expect((await view(page)).at).toEqual([433, 250, 0]);
    await expect(page.locator('#cameraPitchValue')).toHaveText('30°');
    await slide(page, 'panYSlider', 100);
    expect(await view(page)).toEqual({ at: [433, 350, 0], to: [0, 100, 0] });
    await expect(page.locator('#cameraDistanceValue')).toHaveText('500 units');
  });
});

test('the lights, axes and objects are turned up, on and off', async ({ page }) => {
  await keeping(async () => {
    const grid = (name: string) => ({ name, Active: '1', DisplayAs: 'Gridlines', WorldPosX: '0', WorldPosY: '0', WorldPosZ: '0' });
    await open(page, '', { view_objects: [grid('a'), grid('b')] });
    const light = () => page.evaluate(() => { const l = (window as any).sceneLights.ambient; return l.light.intensity / l.baseIntensity; });
    await slide(page, 'ambientLightSlider', 2);
    expect(await light()).toBeCloseTo(2);

    const axes = () => page.evaluate(() => (window as any).axesHelper.visible as boolean);
    const before = await axes();
    await page.getByRole('button', { name: 'Toggle Axes' }).click();
    expect(await axes()).toBe(!before);

    const shown = () => page.evaluate(() => (window as any).loadedObjects.map((o: any) => o.object.visible));
    const all = page.getByRole('button', { name: /Toggle.*Objects/ });
    await all.click();
    expect(await shown()).toEqual([false, false]);
    await page.locator('#objectsList li button').first().click();
    expect(await shown()).toEqual([true, false]);
    // Some hidden: all are brought back.
    await all.click();
    expect(await shown()).toEqual([true, true]);
  });
});

test('full screen fills the screen, and its own button leaves it at the size it was', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    const size = () => page.evaluate(() => { const c = (window as any).renderer.domElement; return [c.clientWidth, c.clientHeight]; });
    const before = await size();
    const exit = page.locator('#exit-fullscreen-btn');
    await expect(exit).toBeHidden();
    await page.locator('input[type=button][value*="ullscreen"]').click();
    await expect(exit).toBeVisible();
    expect(await size()).toEqual(await page.evaluate(() => [innerWidth, innerHeight]));
    await exit.click();
    await expect(exit).toBeHidden();
    expect(await size()).toEqual(before);
  });
});

test('Holiday Mode adds its scene, and takes all of it away again', async ({ page }) => {
  await keeping(async () => {
    await open(page);
    const count = () => page.evaluate(() => { let n = 0; (window as any).scene.traverse(() => { n++; }); return n; });
    const plain = await count();
    const button = page.getByRole('button', { name: /Holiday/ });
    await button.click();
    expect(await count()).toBeGreaterThan(plain + 10);
    // It moves, and the pixels are lit all the same.
    const santa = () => page.evaluate(() => (window as any).holidayAnimations.santa.position.x as number);
    const was = await santa();
    await expect.poll(santa).not.toBe(was);
    await sendFrames(page, '/00:0');
    await expect.poll(() => page.evaluate(() => (window as any).pixelMesh.instanceColor.array[0])).toBe(1);
    await button.click();
    expect(await count()).toBe(plain);
    // Copied with it on, the address turns it on.
    await open(page, '?holidayMode=true');
    await expect.poll(count).toBeGreaterThan(plain + 10);
  });
});

test('without a clipboard, as over plain http, the address of the view is still copied', async ({ page }) => {
  await keeping(async () => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await open(page);
    await page.evaluate(() => {
      document.addEventListener('copy', () => { (window as any).fppTestsCopied = (document.activeElement as HTMLTextAreaElement).value; });
    });
    await page.locator('input[type=button][value*="Copy View URL"]').click();
    await expect(page.locator('#copyFeedback')).toHaveText('URL copied to clipboard!');
    const copied = await page.evaluate(() => [(window as any).fppTestsCopied, (window as any).getCurrentViewURL()]);
    expect(copied[0]).toContain('/virtualdisplaywrapper3d.php?camera');
    expect(copied[0]).toBe(copied[1]);
    // The message goes away by itself.
    await expect(page.locator('#copyFeedback')).toBeHidden({ timeout: 10_000 });
  });
});

test('the standalone view follows the window, and ?width= sets the size of the other', async ({ page }) => {
  await keeping(async () => {
    const box = () => page.locator('#canvas-container canvas').boundingBox();
    await page.setViewportSize({ width: 900, height: 500 });
    await open(page, '?standalone=true');
    await page.setViewportSize({ width: 700, height: 600 });
    await expect.poll(box).toEqual({ x: 0, y: 0, width: 700, height: 600 });
    expect(await page.evaluate(() => (window as any).camera.aspect)).toBeCloseTo(700 / 600);
    await page.setViewportSize({ width: 1920, height: 1080 });
    await open(page, '?width=800');
    expect(await box()).toMatchObject({ width: 800, height: 600 });
  });
});

test('an object is drawn in its own materials, turned and scaled as in xLights', async ({ page }) => {
  await keeping(() => keepingFile(`${ASSETS}/fpp-tests-arch.obj`, () => keepingFile(`${ASSETS}/fpp-tests-arch.mtl`, async () => {
    putFile(`${ASSETS}/fpp-tests-arch.obj`, 'mtllib fpp-tests-arch.mtl\no arch\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl gold\nf 1 2 3\n');
    putFile(`${ASSETS}/fpp-tests-arch.mtl`, 'newmtl gold\nKd 1.0 0.5 0.0\n');
    await open(page, '', { view_objects: [{ name: 'arch', DisplayAs: 'Mesh', ObjFile: 'fpp-tests-arch.obj', Active: '1',
      WorldPosX: '20', WorldPosY: '30', WorldPosZ: '0', RotateY: '90', ScaleX: '50', ScaleY: '200' }] });
    await expect.poll(() => page.evaluate(() => {
      const o = (window as any).loadedObjects[0]?.object;
      return o && { material: o.children[0].material.name, at: o.position.toArray(), turned: Math.round((o.rotation.y * 180) / Math.PI), scale: o.scale.toArray() };
    }), { timeout: 15_000 }).toEqual({ material: 'gold', at: [20, 30, 0], turned: 90, scale: [50, 200, 100] });
    await expect(page.locator('#objectsList li')).toHaveCount(1);
  })));
});
