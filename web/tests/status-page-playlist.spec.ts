import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';
import { StandIn } from './standin-http';

// The status page's player section: what it shows about the playlist fppd
// is playing.  The playlists are played by the real fppd.

const NAME = 'fpp-tests-global-pause';

const command = (request: APIRequestContext, cmd: string, args: string[]) =>
  request.post('/api/command', { data: { command: cmd, args } });

// Counts the frames fppd pushes on the page's /fppdws status socket, about one
// a second.  Waiting for a few more is waiting through that many status
// updates of the page: what a thing that "stays" has to stay through.
function countPushes(page: import('@playwright/test').Page) {
  const counter = { pushes: 0 };
  page.on('websocket', (ws) => {
    if (ws.url().includes('fppdws')) ws.on('framereceived', () => counter.pushes++);
  });
  return counter;
}
async function throughPushes(counter: { pushes: number }, n = 3) {
  const seen = counter.pushes;
  await expect.poll(() => counter.pushes, { timeout: 15_000 }).toBeGreaterThanOrEqual(seen + n);
}

async function setting(request: APIRequestContext, name: string) {
  return String((await (await request.get(`/api/settings/${name}`)).json())?.value ?? '');
}

test('the Global Pause indicator follows Verbose Playlist Item Details', async ({ page, request }) => {
  // Regression: 687971406.  The Global Pause (and Randomised) indicators
  // showed whatever the verbose setting said; now they show only with it on,
  // and turning it on or off shows or hides them at once.
  const verbose = await setting(request, 'verbosePlaylistItemDetails');
  await request.put('/api/settings/verbosePlaylistItemDetails', { data: '0' });
  const saved = await request.post(`/api/playlist/${NAME}`, {
    data: {
      name: NAME, desc: '', repeat: 0, loopCount: 0, random: 1, globalPauseBetweenSequencesMS: 500, leadIn: [], leadOut: [],
      mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 60 }, { type: 'pause', enabled: 1, playOnce: 0, duration: 60 }],
    },
  });
  expect(saved.ok()).toBe(true);
  try {
    await command(request, 'Start Playlist', [NAME, 'false', 'false']);
    // The control: fppd says the playing playlist has a global pause.
    await expect.poll(async () => (await (await request.get('/api/fppd/status')).json()).global_pause?.configured).toBe(true);

    const counter = countPushes(page);
    await page.goto('/index.php');
    await expect(page.locator('#txtPlayerStatus')).toContainText('Playing', { timeout: 15_000 });
    const pause = page.locator('#globalPauseIndicator');
    const random = page.locator('#randomizeIndicator');
    const toggle = page.locator('#verbosePlaylistItemDetails');
    await expect(toggle).not.toBeChecked();
    await throughPushes(counter);
    await expect(pause).toBeHidden();
    await expect(random).toBeHidden();

    await toggle.check();
    await expect(pause).toBeVisible();
    await expect(random).toBeVisible();
    // The page saved it, for the next status push and the next page.
    await expect.poll(() => setting(request, 'verbosePlaylistItemDetails')).toBe('1');
    await throughPushes(counter);
    await expect(pause).toBeVisible();

    await toggle.uncheck();
    await expect(pause).toBeHidden();
    await expect(random).toBeHidden();
    await throughPushes(counter);
    await expect(pause).toBeHidden();
  } finally {
    await command(request, 'Stop Now', []);
    await request.put('/api/settings/verbosePlaylistItemDetails', { data: verbose });
    await request.delete(`/api/playlist/${NAME}`);
  }
});

test('Preview offers the nested table and the calendar view of the schedule', async ({ page }) => {
  // Feature: bf77ff66a.  Preview opened the nested table only; it is a menu
  // now, with the calendar view next to it.
  await page.goto('/index.php');
  const preview = page.locator('#statusPreviewActions');
  await expect(preview).toBeVisible({ timeout: 15_000 });

  await preview.click();
  const shown = page.evaluate(
    () => new Promise<void>((resolve) => document.addEventListener('shown.bs.modal', () => resolve(), { once: true })),
  );
  await page.locator('.dropdown-menu.show .dropdown-item', { hasText: 'Nested Table View' }).click();
  const table = page.locator('#schedulePreview');
  await expect(table.locator('.modal-title')).toHaveText('Schedule Preview: Nested Table View');
  // Bootstrap ignores hide() while the fade-in is still running, so a close
  // click before 'shown' leaves the modal open.  Wait for that event.
  await shown;
  await table.locator('.modal-header .close, .modal-header [data-bs-dismiss="modal"]').first().click();
  await expect(table).toBeHidden();

  // The calendar asks fppd for the schedule over the range it shows.
  const range = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/fppd/schedule/range');
  await preview.click();
  await page.locator('.dropdown-menu.show .dropdown-item', { hasText: 'Calendar View' }).click();
  const calendar = page.locator('#scheduleCalendarModal');
  await expect(calendar.locator('.modal-title')).toHaveText('Schedule Preview: Calendar View');
  const answer = await range;
  expect(answer.ok()).toBe(true);
  expect(typeof (await answer.json())).toBe('object');
  await expect(calendar.locator('.fc')).toBeVisible();
});

test("streamed output keeps its line breaks as text in a <pre>, and as <br> elsewhere", async ({ page }) => {
  // Regression: 3e100296e.  StreamURL() tested outputArea.nodename (never
  // set) instead of nodeName, so output streamed into a <pre> got <br>
  // elements on top of its own line breaks: every line doubled.
  test.skip(!container, 'writes a log inside the run-web.sh container');
  const log = '/home/fpp/media/logs/fpp-tests-stream.log';
  inPlayer('sh', '-c', `printf 'one\\ntwo\\nthree\\n' > ${log}`);
  try {
    await page.goto('/index.php');
    const result = await page.evaluate(async () => {
      const run = (tag: string) => new Promise<{ html: string; text: string }>((resolve) => {
        const el = document.createElement(tag);
        el.id = 'fppTestsStream' + tag;
        document.body.appendChild(el);
        (window as any).fppTestsStreamDone = () => resolve({ html: el.innerHTML, text: el.textContent ?? '' });
        (window as any).StreamURL('api/file/Logs/fpp-tests-stream.log', el.id, 'fppTestsStreamDone', 'fppTestsStreamDone');
      });
      return { pre: await run('PRE'), div: await run('DIV') };
    });
    // The control: the same stream in a <div> gets <br>s.
    expect(result.div.html).toContain('<br>');
    expect(result.pre.html).not.toContain('<br>');
    expect(result.pre.text).toContain('one\ntwo\nthree');
  } finally {
    inPlayer('rm', '-f', log);
  }
});

test('a sequence played outside a playlist shows on the status page as playing, by name', async ({ page, request }) => {
  // Regression: 3e100296e.  The status for a sequence playing outside a
  // playlist set playerStatusTest, a typo, so the page showed 'Playing '
  // without the sequence's name.
  // Regression: ae524f919.  And that branch could not run at all: fppd
  // reported such a sequence as status 0 (idle) beside status_name
  // "playing", and parseStatus() goes by status, so the page said Idle.
  test.skip(!container, 'writes a sequence inside the run-web.sh container');
  const seq = 'fpp-tests-solo.fseq';
  const path = `/home/fpp/media/sequences/${seq}`;
  // FSEQ v1, 3 channels, 2400 frames of 50 ms: two minutes, longer than the test.
  const header = Buffer.alloc(28);
  header.write('PSEQ', 0, 'latin1');
  header.writeUInt16LE(28, 4);
  header.writeUInt8(1, 7);
  header.writeUInt16LE(28, 8);
  header.writeUInt32LE(3, 10);
  header.writeUInt32LE(2400, 14);
  header.writeUInt8(50, 18);
  putFile(path, Buffer.concat([header, Buffer.alloc(3 * 2400, 0x40)]));
  try {
    const started = await request.get(`/api/sequence/${seq}/start/0`);
    expect(started.ok()).toBe(true);
    // The control: fppd is playing it.
    await expect.poll(async () => (await (await request.get('/api/fppd/status')).json()).current_sequence,
      { timeout: 10_000 }).toBe(seq);

    await page.goto('/index.php');
    await expect(page.locator('#txtPlayerStatus')).toHaveText(`'${seq}'`, { timeout: 15_000 });
    await expect(page.locator('#btnStopNow')).toBeEnabled();
    // fppd's side of it: status agrees with status_name.
    const s = await (await request.get('/api/fppd/status')).json();
    expect(`${s.status} ${s.status_name}`).toBe('1 playing');
  } finally {
    await request.get('/api/sequence/current/stop');
    inPlayer('rm', '-f', path);
  }
});

test('the progress of a script, and of an item with nothing elapsed or remaining, is 0%', async ({ page, request }) => {
  // Regression: 3f24822764.  A script's length isn't known, so in its first
  // second fppd says 0 s elapsed and 0 s remaining: 0 / 0 showed as "NaN%".
  const saved = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 60 }] },
  });
  expect(saved.ok()).toBe(true);
  try {
    await command(request, 'Start Playlist', [NAME, 'false', 'false']);
    await page.goto('/index.php');
    await expect(page.locator('#txtPlayerStatus')).toContainText('Playing', { timeout: 15_000 });
    // The page's own update, with fppd's status but for these; read back
    // before the next one comes in.
    const shown = (elapsed: string, remaining: string, type = 'pause', inGlobalPause = false) => page.evaluate(async ([elapsed, remaining, type, active]) => {
      const status = await (await fetch('/api/system/status')).json();
      const current_playlist = { ...status.current_playlist, type };
      const global_pause = { ...status.global_pause, active };
      (window as any).parseStatus({ ...status, current_playlist, global_pause, seconds_elapsed: elapsed, seconds_remaining: remaining });
      return [document.querySelector('#txtPercentageComplete p')!.textContent,
        document.querySelector<HTMLElement>('#playerTime .progress > .progress-bar')!.style.width];
    }, [elapsed, remaining, type, inGlobalPause] as const);
    expect(await shown('3', '1'), 'the control').toEqual(['75%', '75%']);
    expect(await shown('0', '0')).toEqual(['0%', '0%']);
    expect(await shown('59', '0'), 'the last second of an item').toEqual(['100%', '100%']);
    // Regression: a88827bf94.  A script has 0 s remaining all along, which
    // showed as done from its second second on.
    expect(await shown('5', '0', 'script'), '5 s into a script').toEqual(['0%', '0%']);
  } finally {
    await request.post('/api/playlists/stop');
    await request.delete(`/api/playlist/${NAME}`);
  }
});

test('the progress of a Dynamic item that waits for its URL is 0%', async ({ page, request }) => {
  // Regression: 4d471157b2.  Until the URL's answer is there the item has no
  // entry to play, and fppd's status had no seconds_elapsed: "NaN%".
  test.skip(!container, 'serves the URL inside the run-web.sh container');
  // The answer is complete after 14 s; fppd gives up after 15.
  const answer = Buffer.from(JSON.stringify({ mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 60 }] })).toString('base64');
  const slow = new StandIn('slow-dynamic', '127.0.0.1', 8123, { '/items': { chunks: [answer], pause: 14 } });
  slow.start();
  try {
    const saved = await request.post(`/api/playlist/${NAME}`, {
      data: { name: NAME, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [],
              mainPlaylist: [{ type: 'dynamic', enabled: 1, playOnce: 0, subType: 'url', url: 'http://127.0.0.1:8123/items', drainQueue: 0 }] },
    });
    expect(saved.ok()).toBe(true);
    await page.goto('/index.php');
    await command(request, 'Start Playlist', [NAME, 'false', 'false']);
    await expect(page.locator('#txtPlayerStatus')).toContainText('Playing', { timeout: 10_000 });
    const shown = await page.evaluate(() => [document.querySelector('#txtPercentageComplete p')!.textContent,
      document.querySelector<HTMLElement>('#playerTime .progress > .progress-bar')!.style.width]);
    // The control: the item was still waiting then.
    expect((await (await request.get('/api/fppd/status')).json()).current_playlist.type).toBe('unknown');
    expect(shown).toEqual(['0%', '0%']);
  } finally {
    await request.post('/api/playlists/stop');
    await request.delete(`/api/playlist/${NAME}`);
    slow.stop();
  }
});

for (const next of ['pause', 'script']) {
  test(`the progress bar moves in a global pause before a ${next}`, async ({ page, request }) => {
    // Regression: bf55c801d0.  In a global pause fppd gives the type of the
    // next item with the times of the pause.  a88827bf94 took it for a running
    // script: the bar stayed at 0% all through the pause.  A pause passes on
    // both sides.
    const SCRIPT = 'fpp-tests-global-pause.sh';
    if (next === 'script') {
      test.skip(!container, 'writes a script inside the run-web.sh container');
      putFile(`/home/fpp/media/scripts/${SCRIPT}`, '#!/bin/sh\nexit 0\n');
    }
    const item = next === 'script' ?
      { type: 'script', enabled: 1, playOnce: 0, scriptName: SCRIPT, scriptArgs: '', blocking: true }
      : { type: 'pause', enabled: 1, playOnce: 0, duration: 60 };
    const saved = await request.post(`/api/playlist/${NAME}`, {
      data: { name: NAME, desc: '', repeat: 0, loopCount: 0, globalPauseBetweenSequencesMS: 60_000, leadIn: [], leadOut: [],
              mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 1 }, item] },
    });
    expect(saved.ok()).toBe(true);
    try {
      await page.goto('/index.php');
      await command(request, 'Start Playlist', [NAME, 'false', 'false']);
      const status = async () => (await request.get('/api/fppd/status')).json();
      await expect.poll(async () => { const s = await status(); return s.global_pause?.active && Number(s.seconds_elapsed) >= 3; },
        { timeout: 20_000 }).toBe(true);
      // The control: this is the status the fault is about.
      expect((await status()).current_playlist.type).toBe(next);
      // 3 s of 60 are 5%.
      await expect.poll(async () => parseInt(await page.locator('#txtPercentageComplete p').innerText()), { timeout: 5_000 }).toBeGreaterThanOrEqual(5);
    } finally {
      await request.post('/api/playlists/stop');
      await request.delete(`/api/playlist/${NAME}`);
      if (next === 'script') inPlayer('rm', '-f', `/home/fpp/media/scripts/${SCRIPT}`);
    }
  });
}

test.describe('while bridging', () => {
  // fppd says it is bridging (channel inputs on) in its status pushes; the
  // input stats come back empty.  The playlist list is slowed down so it
  // arrives after the first status, as on a busy player.
  // Returns the status pushes passed on to the page so far, and whether the
  // slowed playlist list has been answered.
  async function bridgingPage(page: import('@playwright/test').Page, edit: Record<string, unknown> = {}, playlists?: unknown) {
    const seen = { pushes: 0, listed: false };
    await page.routeWebSocket('**/fppdws', (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        seen.pushes++;
        if (typeof message !== 'string') return ws.send(message);
        try {
          const msg = JSON.parse(message);
          if (msg?.type === 'snapshot' && msg.data?.status) Object.assign(msg.data.status, { bridging: true, ...edit });
          return ws.send(JSON.stringify(msg));
        } catch {
          return ws.send(message);
        }
      });
    });
    // The page's first status says so too: PHP's copy of it is taken out of
    // the page (as when PHP's own fetch fails) and the poll answers bridging.
    await page.route('**/index.php', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/<script type="text\/javascript">lastStatusJSON = [\s\S]*?<\/script>/, '');
      return route.fulfill({ response, body });
    });
    await page.route('**/api/system/status**', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      if (!new URL(route.request().url()).searchParams.has('systemonly')) Object.assign(json, { bridging: true, ...edit });
      return route.fulfill({ response, json });
    });
    await page.route('**/api/channel/input/stats**', (route) => route.fulfill({ json: { status: 'OK', universes: [] } }));
    await page.route('**/api/playlists/validate**', async (route) => {
      await new Promise((r) => setTimeout(r, 2500));
      if (playlists !== undefined) await route.fulfill({ json: playlists }).catch(() => {});
      else await route.continue().catch(() => {});
      seen.listed = true;
    });
    if (playlists !== undefined) await page.route('**/api/sequence', (route) => route.fulfill({ json: [] }));
    await page.goto('/index.php');
    await expect(page.locator('#bridgeModeInfo')).toBeVisible({ timeout: 15_000 });
    return seen;
  }

  test.beforeEach(async ({ request }) => {
    await request.post(`/api/playlist/${NAME}`, {
      data: { name: NAME, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }] },
    });
  });
  test.afterEach(async ({ request }) => {
    await request.delete(`/api/playlist/${NAME}`);
  });

  test('the player controls show once a slow playlist list arrives', async ({ page }) => {
    // Regression: 45ad90e73.  Whether to show them was decided when the
    // input stats came back, before the playlists had loaded, so a bridging
    // player with playlists hid them until a reload.
    await bridgingPage(page);
    await expect(page.locator('#playlistSelect option', { hasText: NAME })).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('#playerModeInfo')).toBeVisible({ timeout: 3_000 });
  });

  test('with nothing to play they stay hidden', async ({ page }) => {
    // The control for the test above.
    // Regression: ed4687ce6.  A player that was only bridging, with no
    // playlist or sequence, showed the player controls all the same.
    const seen = await bridgingPage(page, {}, []);
    // The empty list is in, and the page has had status pushes since.
    await expect.poll(() => seen.listed, { timeout: 15_000 }).toBe(true);
    await throughPushes(seen);
    await expect(page.locator('#playerModeInfo')).toBeHidden();
  });

  test('in remote mode they stay hidden though there is a playlist', async ({ page }) => {
    // Regression: f6fc5d6f6 (#1028).  A remote with E1.31 stats on is
    // bridging too; with a playlist on it the controls were shown by the
    // bridging check and hidden again by remote mode, every status update.
    const seen = await bridgingPage(page, { mode: 8, mode_name: 'remote' });
    // Watch for it being shown at all, however briefly, from here on.
    await page.evaluate(() => {
      const el = document.getElementById('playerModeInfo')!;
      (window as any).fppTestsShown = 0;
      new MutationObserver(() => {
        if (getComputedStyle(el).display !== 'none') (window as any).fppTestsShown++;
      }).observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
    });
    await expect(page.locator('#playlistSelect option', { hasText: NAME })).toHaveCount(1, { timeout: 15_000 });
    // Through several status updates with the playlist listed.
    await throughPushes(seen, 4);
    await expect(page.locator('#playerModeInfo')).toBeHidden();
    expect(await page.evaluate(() => (window as any).fppTestsShown), 'the controls were shown').toBe(0);
  });
});
