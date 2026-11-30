import { test, expect } from './fixtures';
import type { Page, WebSocketRoute } from '@playwright/test';

// The status WebSocket client in js/fpp.js: fppd pushes a status snapshot
// over /fppdws about once a second, and while it does the page polls
// api/system/status only for the PHP half (?systemonly=1, every 30 s);
// without it the page polls the full status every 5 s.  The socket is played
// by the test (page.routeWebSocket); the snapshots are this player's own
// fppd status with the fields under test changed.

type Status = Record<string, any>;

async function fppdStatus(page: Page): Promise<Status> {
  return (await page.request.get('/api/fppd/status')).json();
}

function snapshot(status: Status): string {
  return JSON.stringify({ type: 'snapshot', data: { status } });
}

// fpp.js's own state, read from the page: whether it takes the socket as
// feeding it status, and the snapshot it holds back while the tab is hidden.
const wsConnected = (page: Page) => page.evaluate(() => (window as any).fppdWSConnected === true);
const pendingNext = (page: Page) => page.evaluate(() =>
  (window as any).fppdWSPendingStatus?.scheduler?.nextPlaylist?.playlistName ?? null);

// Every api/system/status request the page makes, with when it was made.
function statusPolls(page: Page) {
  const polls: { at: number; url: string }[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/system/status')) polls.push({ at: Date.now(), url: r.url() });
  });
  return polls;
}

test("the player's own fppd feeds the page over the socket", async ({ page }) => {
  // The control for the tests below: the snapshots they play are the shape
  // this fppd pushes.  With its socket the page drops to the PHP half.
  const polls = statusPolls(page);
  const frames: string[] = [];
  page.on('websocket', (ws) => ws.on('framereceived', (f) => frames.push(String(f.payload))));
  await page.goto('/index.php');
  await expect.poll(() => polls.some((p) => p.url.includes('systemonly=1')), { timeout: 15_000 }).toBe(true);
  const msg = JSON.parse(frames.find((f) => f.includes('"snapshot"'))!);
  expect(msg.type).toBe('snapshot');
  expect(Object.keys(msg.data.status)).toEqual(expect.arrayContaining(['status', 'status_name', 'current_playlist']));
});

test('a frame that is not a status snapshot does not switch the page to the socket', async ({ page }) => {
  // Regression: 497f934ea.  Any frame on the socket marked it connected, so
  // a garbage first frame switched the poll to the PHP half only
  // (?systemonly=1, every 30 s) while the page had no fppd status at all.
  // Now only a parsed snapshot does.
  const polls = statusPolls(page);
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/fppdws', (ws) => {
    socket = ws;
  });
  await page.goto('/index.php');
  await expect.poll(() => socket !== undefined, { timeout: 15_000 }).toBe(true);
  // Frames often enough that the watchdog (8 s of silence) never fires.
  const since = Date.now();
  const timer = setInterval(() => socket!.send('fpp-tests: not a status snapshot'), 1000);
  try {
    socket!.send('fpp-tests: not a status snapshot');
    // Two full polls (5 s apart) after the garbage started: had a frame
    // switched the page to the socket, the next poll would be ?systemonly=1
    // and 30 s off.
    await expect.poll(() => polls.filter((p) => p.at >= since && !p.url.includes('systemonly')).length,
      { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  } finally {
    clearInterval(timer);
  }
  const after = polls.filter((p) => p.at >= since).map((p) => new URL(p.url).search);
  expect(after.filter((s) => s.includes('systemonly')), JSON.stringify(after)).toEqual([]);
  // The control: the page went on polling the full status, every 5 s.
  expect(after.length, JSON.stringify(after)).toBeGreaterThanOrEqual(2);
});

test('a snapshot without breadcrumbs clears the nested playlist label', async ({ page }) => {
  // Also 404df02a6: the status heading names the playlists above a nested
  // one (the control below: "Player Status (Main -> Inner):").
  // Regression: 497f934ea.  Each snapshot was merged into the last, so a
  // key fppd sends only some of the time -- breadcrumbs, while a nested
  // playlist runs -- kept its last value, and the status heading went on
  // reading "(Main -> Inner)" after the nested playlist ended.
  const base = await fppdStatus(page);
  const playing: Status = {
    ...base, status: 1, status_name: 'playing',
    current_playlist: { count: '2', description: '', index: '1', playlist: 'Inner', type: 'sequence' },
    current_sequence: 'fpp-tests.fseq', current_song: '', time_elapsed: '00:05', time_remaining: '00:55',
    seconds_elapsed: '5', seconds_remaining: '55', seconds_played: '5',
  };
  // The playlist the page loads for the playing entry.
  await page.route('**/api/playlist/Inner*', (route) => route.fulfill({
    json: { name: 'Inner', mainPlaylist: [{ type: 'sequence', enabled: 1, playOnce: 0, sequenceName: 'fpp-tests.fseq' }], playlistInfo: { total_items: 1 } },
  }));
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/fppdws', (ws) => {
    socket = ws;
  });
  await page.goto('/index.php');
  await expect.poll(() => socket !== undefined, { timeout: 15_000 }).toBe(true);
  let current: Status = { ...playing, breadcrumbs: ['Main'] };
  const timer = setInterval(() => socket!.send(snapshot(current)), 500);
  try {
    const label = page.locator('#txtPlayerStatusLabel');
    // The control: the label shows the breadcrumb while it is sent.
    await expect(label).toHaveText('Player Status (Main -> Inner):', { timeout: 15_000 });
    current = { ...playing };
    delete (current as Status).breadcrumbs;
    await expect(label).toHaveText('Player Status:', { timeout: 10_000 });
  } finally {
    clearInterval(timer);
  }
});

test('a replaced socket closing late does not stop the page noticing the new one wedge', async ({ page }) => {
  // Regression: 497f934ea.  When the socket went 8 s without a frame the
  // watchdog closed it and opened another, but a wedged socket's close event
  // can arrive long after (a TCP timeout).  That late event ran the old
  // socket's onclose against the new connection: it stopped the watchdog,
  // which only a socket's onopen starts again, so when the new socket wedged
  // too nothing noticed and the page showed frozen status for good.  Here
  // the first socket's close is held back until the second is live (an
  // onClose handler keeps Playwright from finishing it), then let through.
  test.setTimeout(90_000);
  const base = await fppdStatus(page);
  // Counts every close event a socket on the page is sent, whatever fpp.js
  // has done with its own handlers.  (The routed sockets are Playwright's
  // stand-ins, which send their events with dispatchEvent.)
  await page.addInitScript(() => {
    const w = window as any;
    w.fppTestsSocketCloses = 0;
    const dispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (this: any, e: Event) {
      if (e.type === 'close' && typeof this.url === 'string' && this.url.includes('fppdws')) w.fppTestsSocketCloses++;
      return dispatch.call(this, e);
    };
  });
  const sockets: WebSocketRoute[] = [];
  const sending = new Set<WebSocketRoute>();
  await page.routeWebSocket('**/fppdws', (ws) => {
    sockets.push(ws);
    sending.add(ws);
    // Closed by the page: not passed on until the test says so.
    ws.onClose(() => {});
  });
  const timer = setInterval(() => {
    for (const ws of sending) ws.send(snapshot(base));
  }, 1000);
  try {
    await page.goto('/index.php');
    await expect.poll(() => sockets.length, { timeout: 15_000 }).toBe(1);
    // Fed by the first socket (the watchdog only acts on one that is), which
    // then wedges; the watchdog replaces it.
    await expect.poll(() => wsConnected(page), { timeout: 15_000 }).toBe(true);
    sending.delete(sockets[0]);
    await expect.poll(() => sockets.length, { timeout: 30_000 }).toBe(2);
    await expect.poll(() => wsConnected(page), { timeout: 15_000 }).toBe(true);
    // Its close arrives now, with the second socket live.
    await sockets[0].close();
    await expect.poll(() => page.evaluate(() => (window as any).fppTestsSocketCloses), { timeout: 10_000 }).toBe(1);
    // The second wedges too; the watchdog must replace it as well.
    sending.delete(sockets[1]);
    await expect.poll(() => sockets.length, { timeout: 30_000 }).toBe(3);
  } finally {
    clearInterval(timer);
  }
});

// A snapshot the page can be seen to draw: the status page's "Next
// Playlist" line names the marker.  (fpp.js also writes jsonStatus.time to
// a #fppTime that no page has.)
function marked(base: Status, marker: string): string {
  return snapshot({ ...base, scheduler: { ...(base.scheduler || {}),
    nextPlaylist: { playlistName: marker, scheduledStartTimeStr: 'fpp-tests' } } });
}
const nextPlaylist = (page: Page) => page.locator('#nextPlaylist');

test('a socket fppd closes (a restart) falls back to the full poll, reconnects, and shows the new data', async ({ page }) => {
  test.setTimeout(60_000);
  const base = await fppdStatus(page);
  const polls = statusPolls(page);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/fppdws', (ws) => { sockets.push(ws); });
  let time = 'fpp-tests 09:00:01';
  const timer = setInterval(() => {
    const live = sockets[sockets.length - 1];
    if (live) live.send(marked(base, time));
  }, 1000);
  try {
    await page.goto('/index.php');
    await expect(nextPlaylist(page)).toContainText(time, { timeout: 15_000 });
    // Settled on the socket: its first snapshot's ?systemonly=1 poll is made.
    await expect.poll(() => polls.some((p) => p.url.includes('systemonly')), { timeout: 10_000 }).toBe(true);
    const before = polls.length;
    const closedAt = Date.now();
    // fppd restarting closes the socket from its end.
    await sockets[0].close({ code: 1001, reason: 'fpp-tests restart' });
    // The full status (not ?systemonly=1) is asked for at once.
    await expect.poll(() => polls.slice(before).filter((p) => !p.url.includes('systemonly')).length, { timeout: 5_000 }).toBeGreaterThan(0);
    // A new socket within a couple of seconds, and what it sends is shown.
    await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(2);
    expect(Date.now() - closedAt).toBeLessThan(5_000);
    time = 'fpp-tests 09:05:42';
    await expect(nextPlaylist(page)).toContainText(time, { timeout: 10_000 });
  } finally {
    clearInterval(timer);
  }
});

// A phone switching to another app hides the tab; document.hidden is played
// by the test.
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('a hidden tab stops drawing and polling, and is current the moment it is shown again', async ({ page }) => {
  test.setTimeout(90_000);
  const base = await fppdStatus(page);
  const polls = statusPolls(page);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/fppdws', (ws) => { sockets.push(ws); });
  let time = 'fpp-tests 10:00:01';
  const timer = setInterval(() => {
    const live = sockets[sockets.length - 1];
    if (live) live.send(marked(base, time));
  }, 1000);
  try {
    await page.goto('/index.php');
    await expect(nextPlaylist(page)).toContainText(time, { timeout: 15_000 });
    await setHidden(page, true);
    const hiddenAt = polls.length;
    time = 'fpp-tests 10:07:30';
    // Received, but not drawn while nobody is looking.
    await expect.poll(() => pendingNext(page), { timeout: 5_000 }).toBe(time);
    await expect(nextPlaylist(page)).not.toContainText(time);
    // The socket closes while hidden: still no poll in a hidden tab.
    await sockets[0].close({ code: 1001 });
    await expect.poll(() => wsConnected(page), { timeout: 5_000 }).toBe(false);
    expect(polls.slice(hiddenAt), 'polled while hidden').toEqual([]);

    // The page reconnects in a hidden tab too (1 s), so it is current when
    // shown, and the new socket feeding it does not start a poll either.
    await expect.poll(() => sockets.length, { timeout: 10_000 }).toBeGreaterThan(1);
    await expect.poll(() => wsConnected(page), { timeout: 5_000 }).toBe(true);
    expect(polls.slice(hiddenAt), 'polled while hidden').toEqual([]);

    // Shown again: the new socket's data is drawn, and polling resumes (the
    // PHP half, as the socket is live again).
    await setHidden(page, false);
    await expect(nextPlaylist(page)).toContainText(time, { timeout: 2_000 });
    await expect.poll(() => polls.slice(hiddenAt).length, { timeout: 5_000 }).toBeGreaterThan(0);
  } finally {
    clearInterval(timer);
  }
});

test('a snapshot received while hidden is drawn as soon as the tab is shown', async ({ page }) => {
  const base = await fppdStatus(page);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/fppdws', (ws) => { sockets.push(ws); });
  await page.goto('/index.php');
  await expect.poll(() => sockets.length, { timeout: 15_000 }).toBe(1);
  sockets[0].send(marked(base, 'fpp-tests 11:00:00'));
  await expect(nextPlaylist(page)).toContainText('fpp-tests 11:00:00', { timeout: 10_000 });
  await setHidden(page, true);
  sockets[0].send(marked(base, 'fpp-tests 11:00:05'));
  // Received, and held back undrawn.
  await expect.poll(() => pendingNext(page), { timeout: 5_000 }).toBe('fpp-tests 11:00:05');
  await expect(nextPlaylist(page)).toContainText('fpp-tests 11:00:00');
  await setHidden(page, false);
  // No new frame needed: the one held while hidden is applied.
  await expect(nextPlaylist(page)).toContainText('fpp-tests 11:00:05', { timeout: 2_000 });
});
