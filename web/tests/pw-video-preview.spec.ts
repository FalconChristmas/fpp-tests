import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, commandLog, standInCommand, writeFile } from './pw-helpers';

// The Video Input page's preview of a test-pattern source that is not
// running (saved disabled, so fppd has no pipeline for it): the API renders
// the pattern itself, honouring the pattern and size the page has selected
// but not saved yet, from a fixed list.
// Feature: 95e06650d.  Before it a source that wasn't running previewed only
// if it was a V4L2 device; a test pattern got a 503.

test.skip(!container, 'writes the video input config inside the run-web.sh container');

const FILE = `${CONFIG}/pipewire-video-input-sources.json`;
const GST = '/usr/local/bin/gst-launch-1.0';
let applied = false;
test.afterEach(async ({ request }) => {
  inPlayer('rm', '-f', GST);
  cleanupPipeWire();
  // fppd is put back on no sources.
  if (applied) await request.post('/api/pipewire/video/input-sources/apply', { data: {} });
  applied = false;
});

// Fetch a preview in the page and decode it: its size, and the colour at a
// point given as fractions of the width and height.
async function preview(page: Page, query: string, at: [number, number] = [0.05, 0.3]) {
  return page.evaluate(async ({ query, at }) => {
    const r = await fetch('/api/pipewire/video/input-sources/1/preview?' + query);
    const type = r.headers.get('Content-Type');
    if (!r.ok) return { status: r.status, type, text: (await r.text()).slice(0, 300) };
    const img = await createImageBitmap(await r.blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(Math.floor(img.width * at[0]), Math.floor(img.height * at[1]), 1, 1).data;
    return { status: r.status, type, width: img.width, height: img.height, rgb: [px[0], px[1], px[2]] };
  }, { query, at });
}

const on = (v: number) => v > 160;
const off = (v: number) => v < 90;

test('a stopped test pattern previews the pattern asked for, at the size asked for', async ({ page }) => {
  writeFile(`${CONFIG}/pipewire-video-input-sources.json`, {
    videoInputSources: [{ id: 1, name: 'Bars', type: 'videotestsrc', pattern: 'smpte', enabled: false,
      width: 320, height: 240, framerate: 10, pipeWireNodeName: 'fpp_video_src_1_bars' }],
  });
  await page.goto('/pipewire-video-inputs.php');

  // The saved pattern: SMPTE bars, white-ish at the left a third of the way down.
  const saved = await preview(page, 'width=64');
  expect(saved.status, JSON.stringify(saved)).toBe(200);
  expect(saved.type).toBe('image/jpeg');
  expect([saved.width, saved.height]).toEqual([64, 48]);
  expect(saved.rgb!.every(on), `not the bars' white: ${saved.rgb}`).toBe(true);

  // An unsaved selection wins over the saved one.
  const red = await preview(page, 'width=64&pattern=red');
  expect(red.status, JSON.stringify(red)).toBe(200);
  const [r, g, b] = red.rgb!;
  expect(on(r) && off(g) && off(b), `not red: ${red.rgb}`).toBe(true);

  // A pattern not on the list -- here with pipeline syntax -- falls back to
  // the saved pattern rather than reaching gst-launch.
  const hostile = await preview(page, 'width=64&pattern=' + encodeURIComponent('red ! filesink location=/tmp/x'));
  expect(hostile.status, JSON.stringify(hostile)).toBe(200);
  expect(hostile.rgb!.every(on), `not the saved bars: ${hostile.rgb}`).toBe(true);

  // The unsaved source size sets the aspect; an absurd one is clamped.
  const wide = await preview(page, 'width=64&pattern=red&srcw=640&srch=160');
  expect([wide.width, wide.height]).toEqual([64, 16]);
  const huge = await preview(page, 'width=64&pattern=red&srcw=7680&srch=100000');
  expect(huge.status, JSON.stringify(huge)).toBe(200);
  expect([huge.width, huge.height]).toEqual([64, Math.round((64 * 4320) / 7680)]);
});

test('a running source previews the frames fppd has', async ({ page, request }) => {
  const source = (extra: object) => ({ id: 1, name: 'Live', type: 'videotestsrc', pattern: 'red', enabled: true,
    width: 320, height: 240, framerate: 10, pipeWireNodeName: 'fpp_video_src_1_live', ...extra });
  writeFile(FILE, { videoInputSources: [source({})] });
  applied = true;
  const r = await request.post('/api/pipewire/video/input-sources/apply', { data: {}, timeout: 60_000 });
  expect(r.ok(), await r.text()).toBe(true);
  // Saved as a stream since: only fppd, still on red, can have a frame.
  writeFile(FILE, { videoInputSources: [source({ type: 'rtspsrc', uri: 'rtsp://cam.fpp-tests.invalid/live' })] });
  await page.goto('/pipewire-video-inputs.php');
  let shot: any;
  await expect.poll(async () => (shot = await preview(page, 'width=64')).status, { timeout: 20_000 }).toBe(200);
  expect(shot.type).toBe('image/jpeg');
  expect([shot.width, shot.height]).toEqual([64, 48]);
  expect(on(shot.rgb[0]) && off(shot.rgb[1]) && off(shot.rgb[2]), `not red: ${shot.rgb}`).toBe(true);
});

test.describe('a camera that is not running', () => {
  test.use({ allowFailedRequests: [/\/preview\?/] });
  test('is read directly, and says so when it gives no frame; a stream is never opened', async ({ page }) => {
    const camera = (device: string, type = 'v4l2src') => writeFile(FILE, { videoInputSources: [
      { id: 1, name: 'Cam', type, device, uri: 'rtsp://cam.fpp-tests.invalid/live', enabled: false, width: 1280, height: 720 }] });
    // A camera of a test pattern: the rest of the pipeline is the real one.
    standInCommand('gst-launch-1.0', "exec /usr/bin/gst-launch-1.0 $(echo \"$*\" | sed 's#v4l2src device=/dev/video0#videotestsrc pattern=blue#') 2>&1\n");
    camera('/dev/video0');
    await page.goto('/pipewire-video-inputs.php');
    const shot = await preview(page, 'width=64');
    expect(shot.status, JSON.stringify(shot)).toBe(200);
    expect(shot.width).toBe(64);
    expect(on(shot.rgb![2]) && off(shot.rgb![0]) && off(shot.rgb![1]), `not blue: ${shot.rgb}`).toBe(true);
    expect(commandLog('gst-launch-1.0').at(-1)).toContain('v4l2src device=/dev/video0');

    camera('/dev/video9');
    const none = await preview(page, 'width=64');
    expect(none.status).toBe(503);
    expect(JSON.parse(none.text!).message).toContain('Could not read a frame from /dev/video9');

    const ran = commandLog('gst-launch-1.0').length;
    for (const set of [() => camera('/dev/video0', 'rtspsrc'), () => camera('/dev/video0 ! filesink location=/tmp/x'), () => camera('/dev/sda')]) {
      set();
      const refused = await preview(page, 'width=64');
      expect(refused.status).toBe(503);
      expect(JSON.parse(refused.text!).message).toContain('Enable and save the source');
    }
    expect(commandLog('gst-launch-1.0'), 'a pipeline was started').toHaveLength(ran);
  });
});
