import { test, expect } from './fixtures';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { modalSettled } from './dialogs';
import { drawn, showTheirValue } from './drawn';
import { MEDIA } from './settings-file';
import { usesPipewirePage } from './pw-config-files';

// Pages and dialogs on a phone, a tablet and a small laptop, with the long
// names people give their files: nothing runs off the screen or is cut until
// it can't be read (FPP issue 3467).  Each test names the commit that fixed it
// and says what went wrong.  What a page shows is answered here where it can
// be, so nothing plays or lights.  (phone-status-and-pages.spec.ts: the same
// pages with little on them.)

const PHONE = { width: 390, height: 844 };
const TABLET = { width: 820, height: 1180 };
const LAPTOP = { width: 1366, height: 768 };

const P = 'fpp-tests-fit';
const LONG = 'fpp-tests_Santa_And_The_Neverending_Underscore_Name_That_Has_No_Space_At_All_v12_final';
const SPACED = 'fpp-tests made up Christmas medley title - Extended Orchestra Version (Remastered) feat. an imaginary choir';

async function pageFits(page: Page) {
  await drawn(page);
  const [scroll, width] = await page.evaluate(() => [document.scrollingElement!.scrollWidth, document.documentElement.clientWidth]);
  expect(scroll, `the page is ${scroll}px wide on a ${width}px screen`).toBeLessThanOrEqual(width + 1);
}
async function box(l: Locator) {
  const b = await l.boundingBox();
  expect(b, `${l} is not shown`).not.toBeNull();
  return { ...b!, right: b!.x + b!.width, bottom: b!.y + b!.height };
}
async function inside(l: Locator, outer: Locator) {
  const [a, o] = [await box(l), await box(outer)];
  expect(a.x, `${l} starts left of its box`).toBeGreaterThanOrEqual(o.x - 1);
  expect(a.right, `${l} ends ${Math.round(a.right - o.right)}px past its box`).toBeLessThanOrEqual(o.right + 1);
}
async function dialogFits(dialog: Locator) {
  await expect.poll(() => dialog.locator('.modal-body').evaluate((b) => b.scrollWidth - b.clientWidth),
    { message: 'the dialog\'s content is wider than the dialog by' }).toBeLessThanOrEqual(1);
  for (const field of await dialog.locator('select:visible, input[type=text]:visible').all()) await inside(field, dialog.locator('.modal-content'));
}

const pause = { type: 'pause', enabled: 1, playOnce: 0, duration: 30 };
const song = { type: 'both', enabled: 1, playOnce: 0, sequenceName: `${LONG}.fseq`, mediaName: `${LONG}.mp3`, videoOut: '--Default--', fileMode: 'single', timecode: 'Default', duration: 30 };
async function playlist(request: APIRequestContext, name: string, mainPlaylist: object[]) {
  const r = await request.post(`/api/playlist/${encodeURIComponent(name)}`, {
    data: { name, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {}, mainPlaylist },
  });
  expect(r.ok(), await r.text()).toBe(true);
}

test.describe('playlists', () => {
  test.beforeEach(async ({ request }) => { await playlist(request, P, [song, pause]); });
  test.afterEach(async ({ request }) => {
    await request.delete(`/api/playlist/${P}`);
    await request.delete(`/api/playlist/${encodeURIComponent(SPACED)}`);
  });
  async function openEditor(page: Page) {
    await page.goto(`/playlists.php?playlist=${P}`);
    await expect(page.locator('#tblPlaylistMainPlaylist tr.playlistRow')).toHaveCount(2, { timeout: 15_000 });
  }

  for (const [where, viewport] of [['phone', PHONE], ['tablet', TABLET]] as const) {
    test(`a file name without spaces wraps in the playlist editor on a ${where}`, async ({ page }) => {
      // Regression: fdca38b4ba.  The row was as wide as the name, up to 2.7 times the screen, with the
      // row's buttons and the menu button off it.
      await page.setViewportSize(viewport);
      await openEditor(page);
      await pageFits(page);
      await inside(page.locator('#tblPlaylistMainPlaylist .psiDataSimple').first(), page.locator('.playlistEditorPanel'));
    });
  }

  test('a name keeps its room in the playlist editor between a phone and a tablet', async ({ page }) => {
    // Regression: fdca38b4ba.  Beside its kind and its length the name had 12 px
    // left, one letter a line.
    await page.setViewportSize({ width: 600, height: 960 });
    await openEditor(page);
    await pageFits(page);
    const name = await box(page.locator('#tblPlaylistMainPlaylist .psiDataSimple').first());
    expect(name.width, 'the width of the name').toBeGreaterThan(150);
  });

  test.describe('with Verbose Playlist Item Details on', () => {
    const SETTING = '/api/settings/verbosePlaylistItemDetails';
    let before = '';
    test.beforeEach(async ({ request }) => {
      before = String((await (await request.get(SETTING)).json())?.value ?? '');
      await request.put(SETTING, { data: '1' });
    });
    test.afterEach(async ({ request }) => { await request.put(SETTING, { data: before }); });

    for (const [where, viewport] of [['phone', PHONE], ['tablet', TABLET]] as const) {
      test(`a long name goes below its label on a ${where}`, async ({ page, request }) => {
        // Regression: fdca38b4ba.  The name stayed beside its label, in a strip 46 px
        // wide on a phone, and was over 400 px tall.
        // An overlay model's label is the longest, wider than the cell on a phone.
        await playlist(request, P, [song, { type: 'image', enabled: 1, playOnce: 0, imagePath: '', imageFilename: `${LONG}.png`, modelName: P }]);
        await page.setViewportSize(viewport);
        await openEditor(page);
        await pageFits(page);
        const rows = page.locator('#tblPlaylistMainPlaylist');
        for (const field of ['sequenceName', 'mediaName', 'modelName']) {
          const value = rows.locator(`.field_${field}`).first();
          const line = value.locator('xpath=ancestor::div[@class="psiDetailsArg"][1]');
          const [v, label, all] = [await box(value), await box(line.locator('.psiDetailsHeader')), await box(line)];
          expect(v.y, `${field} starts below its label`).toBeGreaterThanOrEqual(label.bottom - 1);
          expect(v.width, `${field} has the width of its cell`).toBeGreaterThanOrEqual(all.width - 2);
        }
        // A value that fits stays beside its label.
        const [length, label] = [rows.locator('.psiDuration').first(), rows.locator('.psiDuration b').first()];
        expect((await box(length)).y).toBeLessThanOrEqual((await box(label)).bottom);
      });
    }
  });

  test('a chosen playlist row\'s Edit and Delete buttons don\'t overlap on a phone', async ({ page }) => {
    // Regression: fdca38b4ba.  Delete lay over the lower third of Edit.
    await page.setViewportSize(PHONE);
    await openEditor(page);
    const row = page.locator('#tblPlaylistMainPlaylist tr.playlistRow').first();
    await row.locator('.psiHeader').first().click();
    await expect(row.locator('.playlistRowDeleteButton')).toBeVisible();
    // They grow into place; until they have, they are apart in any case.
    await row.evaluate((r) => Promise.all(r.getAnimations({ subtree: true }).map((a) => a.finished)));
    const [edit, del] = [await box(row.locator('.playlistRowEditButton')), await box(row.locator('.playlistRowDeleteButton'))];
    const apart = edit.right <= del.x || del.right <= edit.x || edit.bottom <= del.y || del.bottom <= edit.y;
    expect(apart, `Edit ${JSON.stringify(edit)}, Delete ${JSON.stringify(del)}`).toBe(true);
  });

  test('the New Entry dialog\'s fields stay in the dialog on a phone', async ({ page }) => {
    // Regression: fdca38b4ba.  The lists of files were as wide as the longest name.
    await page.setViewportSize(PHONE);
    await page.route((u) => u.pathname.endsWith('/api/files/sequences'), (r) => r.fulfill({ json: [`${SPACED}.fseq`] }));
    await page.route('**/api/sequence/*/meta', (r) => r.fulfill({ json: { NumFrames: 100, StepTime: 50 } }));
    await openEditor(page);
    await page.locator('.playlistEntriesAddNewBtn:visible').first().click();
    const dialog = page.locator('.modal.show', { has: page.locator('#pe_type') });
    await expect(dialog.locator('#playlistEntryOptions select').first()).toBeVisible();
    await drawn(page);
    await dialogFits(dialog);
  });

  test('the Bulk Add dialog\'s fields stay in the dialog on a phone', async ({ page, request }) => {
    // Regression: fdca38b4ba.  The list of playlists was as wide as the longest name.
    await playlist(request, SPACED, [pause]);
    await page.setViewportSize(PHONE);
    await page.goto('/filemanager.php');
    await drawn(page);
    await page.evaluate((f) => (window as any).AddFilesToPlaylist('Scripts', [f]), `${LONG}.sh`);
    const dialog = page.locator('#bulkAdd');
    await expect(dialog.locator('#bulkAddPlaylist')).toBeVisible();
    await expect(dialog.locator('#bulkAddPlaylist option', { hasText: SPACED })).toBeAttached();
    await dialogFits(dialog);
  });
});

for (const [where, viewport] of [['phone', PHONE], ['small laptop', LAPTOP]] as const) {
  test(`the Run FPP Command dialog's fields stay in the dialog on a ${where}`, async ({ page }) => {
    // Regression: fdca38b4ba.  The table was as wide as the longest preset name.
    await page.setViewportSize(viewport);
    await page.route((u) => u.pathname.endsWith('/api/configfile/commandPresets.json'), (r) =>
      r.fulfill({ json: { commands: [{ name: `${SPACED} ${SPACED}`, command: 'Volume Set', args: ['70'], presetSlot: 0 }] } }));
    await page.goto('/about.php');
    await drawn(page);
    await page.locator('button', { hasText: 'Run FPP Command' }).click();
    const dialog = page.locator('.modal.show', { has: page.locator('#editorCommand') });
    await expect(dialog.locator('#presetNames option', { hasText: SPACED })).toBeAttached({ timeout: 15_000 });
    await dialog.locator('#editorCommand').selectOption('Volume Set');
    await dialogFits(dialog);
    if (viewport === LAPTOP) {
      const lines = await dialog.locator('.presetSelect td').first().evaluate((td) => {
        const r = document.createRange();
        r.selectNodeContents(td);
        return new Set([...r.getClientRects()].map((c) => Math.round(c.top))).size;
      });
      expect(lines, 'lines of the label "Load Existing Command Preset:"').toBe(1);
    }
  });
}

test('the status page\'s Preview and Start Next are on a phone\'s screen', async ({ page }) => {
  // Regression: 79a42a9b00.  The scheduler's row was laid out 1300 px wide and more, in a scroller
  // with nothing to show there is more to the right.
  await page.setViewportSize(PHONE);
  await page.goto('/index.php');
  await page.waitForFunction(() => (document.querySelector('#schedulerStatus')?.textContent ?? '') !== '');
  await page.evaluate(() => { (window as any).parseStatus = () => {}; });   // the next status leaves these up
  for (const name of [SPACED, LONG]) {
    await page.evaluate((n) => {
      document.querySelector('#schedulerStatus')!.textContent = `Playing '${n}'`;
      document.querySelector('#nextPlaylist')!.textContent = `'${n}' on Mon @ 05:00 PM - (Everyday)`;
    }, name);
    for (const button of [page.locator('#statusPreviewActions'), page.locator('#schedulerInfo button', { hasText: 'Start Next' })]) {
      const b = await box(button);
      expect(b.right, 'the button is off the right of the screen').toBeLessThanOrEqual(PHONE.width);
      expect(b.x).toBeGreaterThanOrEqual(0);
    }
    await pageFits(page);
  }
});

for (const screen of [TABLET, { width: 1180, height: 820 }]) {
  test(`the status page's next playlist has room beside the playing one at ${screen.width} px`, async ({ page }) => {
    // Regression: 79a42a9b00.  While a playlist plays the row is three columns, and
    // Preview and Start Next left the name 77 px; one without spaces made the page too wide.
    await page.setViewportSize(screen);
    await page.goto('/index.php');
    await page.waitForFunction(() => (document.querySelector('#schedulerStatus')?.textContent ?? '') !== '');
    const next = page.locator('#nextPlaylist');
    for (const name of ['Christmas Evening Playlist', SPACED, LONG]) {
      await page.evaluate((n) => {
        const w = window as any;
        w.parseStatus = () => {};   // the next status leaves these up
        w.$('body').addClass('schedulderStatusPlaying');
        w.$('.schedulerStartTime, .schedulerEndTime').show();
        w.$('#schedulerStatus').text(`Playing '${n}'`);
        w.$('#schedulerStartTime, #schedulerEndTime').text('Mon @ 05:00 PM');
        w.$('#nextPlaylist').text(`${n} on Mon @ 05:00 PM - (Everyday)`);
      }, name);
      await pageFits(page);
      expect((await box(next)).width, `the room for ${name}`).toBeGreaterThan(200);
      if (name === LONG) continue;   // has no place to break but inside
      expect(await next.evaluate((e) => {
        const text = e.firstChild as Text, range = document.createRange();
        return [...text.data.matchAll(/\S+/g)].filter((m) => {
          range.setStart(text, m.index);
          range.setEnd(text, m.index + m[0].length);
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1;
        }).map((m) => m[0]);
      }), 'the words broken in the middle').toEqual([]);
    }
  });
}

test('a long name in a warning wraps on a phone', async ({ page }) => {
  // Regression: 79a42a9b00.  The page was as wide as the name, with the menu button off the screen.
  await page.setViewportSize(PHONE);
  await page.goto('/index.php');
  await drawn(page);
  await page.evaluate((n) => {
    const w = window as any;
    w.updateWarnings = () => {};   // the next status leaves this one up
    w.$('#warningsDiv').text(`Cannot Ping ${n}`);
    w.$('#warningsRow').show();
  }, LONG);
  await pageFits(page);
});

test.describe('the schedule calendar', () => {
  let before: unknown;
  test.beforeEach(async ({ request }) => {
    before = await (await request.get('/api/schedule')).json();
    await playlist(request, P, [pause]);
  });
  test.afterEach(async ({ request }) => {
    await request.post('/api/schedule', { data: before });
    await request.post('/api/schedule/reload');
    for (const name of [P, SPACED]) await request.delete(`/api/playlist/${encodeURIComponent(name)}`);
  });
  async function openCalendar(page: Page, request: APIRequestContext) {
    const year = new Date().getFullYear();
    const entry = (hour: number) => ({ enabled: 1, day: 7, type: 'playlist', playlist: P, command: '', args: [],
      startTime: `${hour}:00:00`, endTime: `${hour}:30:00`, startDate: `${year - 1}-01-01`, endDate: `${year + 1}-12-31`, repeat: 0, stopType: 0 });
    expect((await request.post('/api/schedule', { data: [entry(12), entry(13), entry(14)] })).ok()).toBe(true);
    await request.post('/api/schedule/reload');
    await expect.poll(async () => ((await (await request.get('/api/fppd/schedule')).json()).schedule?.entries ?? []).length,
      { message: 'the control: fppd runs the schedule', timeout: 10_000 }).toBe(3);
    // The Scheduler has no Preview button on a phone; the status page's opens the same.
    const phone = page.viewportSize()!.width < 576;
    await page.goto(phone ? '/index.php' : '/scheduler.php');
    await page.locator(phone ? '#statusPreviewActions' : '#schedulerPreviewActions').click();
    await page.locator('.dropdown-menu.show .dropdown-item', { hasText: 'Calendar View' }).click();
    const calendar = page.locator('#scheduleCalendarModal');
    await expect(calendar.locator('.fc-view-harness')).toBeVisible({ timeout: 15_000 });
    await modalSettled(page, 'scheduleCalendarModal');
    return calendar;
  }

  test('opens as a list on a phone, with every view\'s button in reach', async ({ page, request }) => {
    // Regression: 1f75e3472c.  It opened as a month, which has no room for a name there, and the
    // buttons for Day and List were off the screen.
    await page.setViewportSize(PHONE);
    const calendar = await openCalendar(page, request);
    for (const view of ['dayGridMonth', 'timeGridWeek', 'timeGridDay', 'listWeek']) {
      await inside(calendar.locator(`.fc-${view}-button`), calendar.locator('.modal-content'));
    }
    await expect(calendar.locator('.fc-list-event-title', { hasText: P }).first()).toBeVisible();
  });

  test('the list shows seven days from today, also on a Saturday', async ({ page, request }) => {
    // Regression: 1f75e3472c.  It went from Sunday to Saturday, so on a Saturday six
    // of its seven days had passed.
    const year = new Date().getFullYear() + 1;
    const saturday = 14 - new Date(year, 1, 14, 12).getDay() - 1;   // of February, from the 7th to the 13th
    const week = (from: number) => Array.from({ length: 7 }, (_, i) => saturday + from + i)
      .map((d) => d > 0 ? `${year}-02-${String(d).padStart(2, '0')}` : `${year}-01-${31 + d}`);
    await page.clock.setFixedTime(new Date(year, 1, saturday, 12));
    await page.setViewportSize(PHONE);
    const calendar = await openCalendar(page, request);
    const days = () => calendar.locator('.fc-list-day').evaluateAll((all) => all.map((d) => d.getAttribute('data-date')));
    const title = calendar.locator('.fc-toolbar-title');
    await expect.poll(days).toEqual(week(0));
    await expect(title).toHaveText(new RegExp(`^Feb ${saturday} . ${saturday + 6}, ${year}$`));
    for (const [button, name] of [['prev', 'Previous 7 days'], ['next', 'Next 7 days'], ['today', 'Today']]) {
      await expect(calendar.locator(`.fc-${button}-button`)).toHaveAttribute('title', name);
    }
    await calendar.locator('.fc-next-button').click();
    await expect.poll(days).toEqual(week(7));
    await expect(title).toHaveText(new RegExp(`^Feb ${saturday + 7} . ${saturday + 13}, ${year}$`));
    await calendar.locator('.fc-today-button').click();
    await expect.poll(days).toEqual(week(0));
    await calendar.locator('.fc-prev-button').click();
    await expect.poll(days).toEqual(week(-7));
  });

  test('has room for a name in the month on a small laptop', async ({ page, request }) => {
    // Regression: 1f75e3472c.  Six weeks whatever the month left each day 70 px: "+3 more" and no name.
    // A month that does have six weeks still shows none, so not today's month
    // but February, which never has.
    await page.clock.setFixedTime(new Date(new Date().getFullYear() + 1, 1, 10, 12));
    await page.setViewportSize(LAPTOP);
    const calendar = await openCalendar(page, request);
    await expect(calendar.locator('.fc-more-link').first()).toBeVisible();
    // FullCalendar hides the entries that don't fit with visibility.
    await expect(calendar.locator('.fc-daygrid-event:visible', { hasText: P }).first()).toBeVisible();
  });

  for (const viewport of [LAPTOP, { width: 1920, height: 1080 }]) {
    test(`the scheduler's End Time and Schedule Type can be read at ${viewport.width} px`, async ({ page, request }) => {
      // Regression: f955c46b18.  "05:14 P" and "Comma": the fields were narrower than their text.
      await page.setViewportSize(viewport);
      const year = new Date().getFullYear();
      await playlist(request, SPACED, [pause]);
      const entry = { enabled: 1, day: 7, playlist: SPACED, startTime: '17:00:00', endTime: '17:14:00', startTimeOffset: 0, endTimeOffset: 0,
        startDate: `${year}-01-01`, endDate: `${year}-12-31`, repeat: 1, stopType: 0 };
      // A command, a time by the sun, holidays and a day mask, which take their share of the table.
      expect((await request.post('/api/schedule', { data: [entry, { ...entry, startTime: 'SunSet', startTimeOffset: -30, stopType: 2 },
        { ...entry, day: 0x15000, startDate: 'Thanksgiving', endDate: 'Christmas' },
        { ...entry, playlist: '', command: 'Overlay Model Effect', multisyncCommand: false, multisyncHosts: '',
          args: ['--All Models--', 'Enabled', 'Text', '#ff0000', 'DejaVuSans', '14', 'true', 'Right to Left', '30', '0', SPACED] }] })).ok()).toBe(true);
      await page.goto('/scheduler.php');
      const end = page.locator('#tblScheduleBody .schEndTime').first();
      await expect(end).toHaveValue(/^0?5:14 PM$/i, { timeout: 15_000 });
      await drawn(page);
      expect(await end.evaluate((e) => e.scrollWidth - e.clientWidth), 'px of the time that are cut off').toBeLessThanOrEqual(0);
      await showTheirValue(page.locator('#tblScheduleBody .schType'));
    });
  }
});

test('the E1.31 output table\'s lists show their value on a small laptop', async ({ page, request }) => {
  // Regression: f955c46b18.  The lists were squeezed to 49 px, room for the first letter of the type.
  await page.setViewportSize(LAPTOP);
  // From the Advanced UI level up, the table has all its columns.
  const uiLevel = (await (await request.get('/api/settings/uiLevel')).json()).value ?? '0';
  await request.put('/api/settings/uiLevel', { data: '1' });
  await page.route((u) => u.pathname.endsWith('/api/channel/output/universeOutputs'), (r) => r.fulfill({ json: { channelOutputs: [{
    type: 'universes', enabled: 0, interface: 'eth0', threaded: 1, pacingRate: 0, startChannel: 1, channelCount: -1,
    universes: [0, 1].map((type) => ({ active: 1, description: P, id: type + 1, startChannel: 1 + type * 510, universeCount: 1, channelCount: 510,
      type, address: type ? '192.0.2.1' : '', priority: 0, monitor: 1, deDuplicate: 0 })) }] } }));
  await page.goto('/channeloutputs.php#tab-e131');
  const lists = page.locator('#tblUniverses select.universeType, #tblUniverses select.pacingRate');
  try {
    await expect(lists.first()).toBeVisible({ timeout: 15_000 });
    await showTheirValue(lists);
  } finally {
    await request.put('/api/settings/uiLevel', { data: uiLevel });
  }
});

test('the Pixel Overlay Models table\'s lists show their value on a tablet', async ({ page }) => {
  // Regression: f955c46b18.  Orientation and Start Corner were squeezed until neither could be read.
  await page.setViewportSize(TABLET);
  await page.route((u) => u.pathname.endsWith('/api/overlays/models'), (r) => r.fulfill({ json: ['TL', 'BR'].map((corner, i) => ({
    Name: `fpp-tests model of the front yard ${i}`, Type: 'Channel', StartChannel: 1 + i * 900, ChannelCount: 900, ChannelCountPerNode: 3,
    Orientation: 'horizontal', StartCorner: corner, StringCount: 10, StrandsPerString: 1, autoCreated: false })) }));
  await page.goto('/pixeloverlaymodels.php');
  const lists = page.locator('select.orientation, select.corner');
  await expect(lists.first()).toBeVisible({ timeout: 15_000 });
  await showTheirValue(lists);
});

test.describe('Display Testing', () => {
  const MODEL = { Name: 'fpp-tests-mover', StartChannel: 1, ChannelCount: 20, StringCount: 1, ChannelCountPerNode: 1 };
  async function open(page: Page, models = [MODEL]) {
    await page.route((u) => u.pathname.endsWith('/api/models'), (r) => r.fulfill({ json: models }));
    await page.route((u) => u.pathname.endsWith('/api/testmode'), (r) => r.fulfill({ json: { enabled: 0 } }));
    await page.route((u) => u.pathname.endsWith('/api/command'), (r) => r.fulfill({ status: 200, body: 'OK' }));
    await page.goto('/testing.php');
    await expect(page.locator('#dmxModelName option', { hasText: MODEL.Name })).toBeAttached({ timeout: 15_000 });
  }

  for (const [where, viewport] of [['phone', PHONE], ['tablet', TABLET], ['small laptop', LAPTOP]] as const) {
    test(`Channel Fader fits a ${where} when the channels belong to a model`, async ({ page }) => {
      // Regression: bdd1d0e6b9.  The model's name was given the width of all its faders in one row,
      // though the faders wrap.
      await page.setViewportSize(viewport);
      await open(page);
      await page.locator('#tab-dmx-tab').click();
      const name = page.locator('.dmxFixtureName', { hasText: MODEL.Name }).first();
      await expect(name).toBeVisible();
      await pageFits(page);
      // Its start, at least, is still on the screen.
      const left = await name.evaluate((e) => { const r = document.createRange(); r.selectNodeContents(e); return r.getBoundingClientRect().left; });
      expect(left, 'where the name starts').toBeGreaterThan(0);
      expect(left, 'where the name starts').toBeLessThan(viewport.width - 60);
    });
  }

  for (const width of [1366, 1400, 1440, 1920]) {
    test(`the name of the second of two models on Channel Fader can be read at ${width} px`, async ({ page }) => {
      // Regression: bdd1d0e6b9.  The name was centred over all nine faders, though
      // they wrap after the third: it was cut off completely.
      await page.setViewportSize({ width, height: 900 });
      const second = 'fpp-tests-second';
      await open(page, [{ ...MODEL, ChannelCount: 7 }, { ...MODEL, Name: second, StartChannel: 8, ChannelCount: 9 }]);
      await page.locator('#tab-dmx-tab').click();
      for (const text of [MODEL.Name, second]) {
        const name = page.locator('.dmxFixtureName', { hasText: text }).first();
        await expect(name).toBeVisible();
        await drawn(page);
        const at = await name.evaluate((e) => {
          const r = document.createRange();
          r.selectNodeContents(e);
          const t = r.getBoundingClientRect(), fader = e.parentElement!.getBoundingClientRect();
          const column = e.closest('#dmxSliderTabsContent')!.parentElement!.getBoundingClientRect();
          return { fromFader: t.left - fader.left, pastColumn: t.right - column.right };
        });
        expect(at.fromFader, `how far ${text} starts from the left of its first fader`).toBeLessThan(20);
        expect(at.pastColumn, `px of ${text} that are cut off`).toBeLessThanOrEqual(0);
      }
    });
  }

  test('the custom colour patterns fit a phone', async ({ page }) => {
    // Regression: bdd1d0e6b9.  Two fields of 36 characters, wider than the screen.
    await page.setViewportSize(PHONE);
    await open(page);
    await expect(page.locator('#testModeRGBCustomPattern')).toBeVisible();
    await pageFits(page);
  });

  test('Sequence fits a phone when a sequence has a long name', async ({ page }) => {
    // Regression: bdd1d0e6b9.  The list was as wide as the longest name.
    await page.setViewportSize(PHONE);
    await open(page);
    await page.locator('#tab-sequence-tab').click();
    const list = page.locator('#selSequence');
    await list.evaluate((s: HTMLSelectElement, n) => s.add(new Option(n)), `${SPACED}.fseq`);
    await expect(list).toBeVisible();
    await pageFits(page);
  });
});

test('the headings of the Recurring Tasks table move with its columns', async ({ page }) => {
  // Regression: f955c46b18.  The sticky heading stayed where it was, wider than the screen, when the
  // table was scrolled sideways: names stood over other columns.
  await page.setViewportSize(PHONE);
  await page.route((u) => u.pathname.endsWith('/api/configfile/recurringtasks.json'), (r) => r.fulfill({ json: Array.from({ length: 8 }, (_, i) => ({
    name: `${P} ${i}`, enabled: false, intervalMS: 60000, type: 'preset', preset: '', command: '', args: [], resultVariable: '', persistResult: false })) }));
  await page.goto('/recurringtasks.php');
  await expect(page.locator('#tblTasksBody > tr')).toHaveCount(8, { timeout: 15_000 });
  await headingsFollow(page, '#taskTable');
});

// Scrolls the table to the middle and its box sideways: the floating heading
// is in the box, and its cells are over their columns.
async function headingsFollow(page: Page, table: string) {
  await drawn(page);
  await page.locator(table).evaluate((t) => scrollTo(0, t.getBoundingClientRect().top + scrollY + 60));
  const scroller = page.locator(table).locator('xpath=ancestor::div[contains(concat(" ", @class, " "), " fppTableContents ")][1]');
  await scroller.evaluate((s) => { s.scrollLeft = 144; });
  expect(await scroller.evaluate((s) => s.scrollLeft), 'the control: the table scrolls sideways').toBe(144);
  await expect.poll(() => page.evaluate((sel) => {
    const t = document.querySelector(sel)!;
    const row = t.querySelector('tbody tr')!;
    const float = [...document.querySelectorAll('.floatThead-container')].find((e) => e.getBoundingClientRect().width > 0);
    if (!float) return 'no floating heading';
    const s = t.closest('.fppTableContents')!.getBoundingClientRect(), f = float.getBoundingClientRect();
    if (f.left < s.left - 1 || f.right > s.right + 1) return `the heading is at ${f.left}-${f.right}, its box at ${s.left}-${s.right}`;
    const heads = [...float.querySelectorAll('th')], cells = [...row.children];
    const off = heads.map((h, i) => Math.round(h.getBoundingClientRect().left - cells[i].getBoundingClientRect().left)).filter((d) => Math.abs(d) > 2);
    return off.length ? `headings off their columns by ${off} px` : '';
  }, table), { timeout: 5_000 }).toBe('');
}

test('Audio in the File Manager fits a phone', async ({ page }) => {
  // Regression: bdd1d0e6b9.  The heading's list of file types had no place to break.
  await page.setViewportSize(PHONE);
  await page.goto('/filemanager.php');
  await page.locator('#tab-audio-tab').click();
  await expect(page.locator('#tab-audio h2')).toHaveText(/Music Files \(\.mp3/);
  await pageFits(page);
});

test('a dialog with a long name in its title keeps its close button on a phone', async ({ page }) => {
  // Regression: fdca38b4ba.  The title pushed the X out of the dialog (View and Edit of a script).
  await page.setViewportSize(PHONE);
  await page.goto('/filemanager.php');
  await drawn(page);
  await page.evaluate((n) => (window as any).DoModalDialog({ id: 'fppTestsFit', title: `File Viewer: ${n}`, body: 'text', backdrop: true, keyboard: true }), LONG);
  const dialog = page.locator('#fppTestsFit');
  await expect(dialog).toBeVisible();
  await modalSettled(page, 'fppTestsFit');
  await inside(dialog.locator('.modal-header .btn-close'), dialog.locator('.modal-content'));
});

test('File Copy Backup fits a phone', async ({ page }) => {
  // Regression: bdd1d0e6b9.  The boxes for what to copy were columns of a table; the last ones were off the card.
  await page.setViewportSize(PHONE);
  await page.goto('/backup.php');
  await page.locator('#backups-fileCopy-tab').click();
  await expect(page.locator('[id="backup.Direction"]')).toBeVisible();
  await pageFits(page);
  for (const flag of await page.locator('#CopyFlagsTable input:visible').all()) await inside(flag, page.locator('#tab-fileCopy .backdrop').first());
});

test('a GPIO input with a long description fits a phone', async ({ page }) => {
  // Regression: bdd1d0e6b9.  The card was as wide as the description.
  await page.setViewportSize(PHONE);
  await page.route((u) => u.pathname.endsWith('/api/configfile/gpio.json'), (r) => r.fulfill({ json: [{ pin: 'TF-1', enabled: true, mode: 'gpio_pu',
    desc: LONG, debounceTime: 100, debounceEdge: 'both', rising: [], falling: [], hold: [], holdTime: 0 }] }));
  await page.goto('/gpio.php');
  await expect(page.locator('.gpio-trigger-card', { hasText: LONG })).toBeVisible({ timeout: 15_000 });
  await pageFits(page);
});

test('Global Network Settings fits a phone', async ({ page }) => {
  // Regression: bdd1d0e6b9.  The Default Gateway field was wider than the card.
  await page.setViewportSize(PHONE);
  await page.goto('/networkconfig.php');
  await page.locator('.nav-link', { hasText: 'Global Network Settings' }).click();
  await expect(page.locator('#global_gateway')).toBeVisible();
  await pageFits(page);
});

test.describe('with a cape', () => {
  test.skip(!container, 'gives the run-web.sh container a cape');
  const files = { [`${MEDIA}/tmp/cape-info.json`]: '', [`${MEDIA}/tmp/pwm/FppTestsFit.json`]: '' };
  const put = (path: string, json: object) => inPlayer('sh', '-c', 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1" && chmod 644 "$1"', 'sh', path, JSON.stringify(json));
  test.beforeEach(() => {
    for (const f of Object.keys(files)) files[f] = inPlayer('sh', '-c', `[ ! -e ${f} ] || base64 -w0 ${f}`).trim();
    put(`${MEDIA}/tmp/cape-info.json`, { id: 'FppTestsFit', name: 'fpp-tests cape', version: '1.0', serialNumber: 'SN0001', provides: ['all', 'pwm'], verifiedKeyId: 'ft' });
    put(`${MEDIA}/tmp/pwm/FppTestsFit.json`, { name: 'FppTestsFit', longName: 'fpp-tests PWM cape', driver: 'PCA9685', outputs: Array.from({ length: 8 }, (_, i) => ({ label: `Port ${i + 1}` })) });
  });
  test.afterEach(() => {
    for (const [f, was] of Object.entries(files)) inPlayer('sh', '-c', was ? `echo '${was}' | base64 -d > ${f}` : `rm -f ${f}`);
  });

  test('the headings of the PWM table move with its columns', async ({ page }) => {
    // Regression: f955c46b18.  As in Recurring Tasks: "Settings" stood over another column.
    await page.setViewportSize(PHONE);
    await page.goto('/channeloutputs.php');
    await page.locator('#tab-pwm-tab').click();
    await expect(page.locator('#PWM tbody tr').first()).toBeVisible();
    await headingsFollow(page, '#PWM');
  });

  test('EEPROM Upgrade\'s lists fit a phone, with nothing over them', async ({ page }) => {
    // Regression: bdd1d0e6b9.  The lists were as wide as the longest name, under the column beside
    // them: a tap on the arrow of the Vendor list went to that column.
    await page.setViewportSize(PHONE);
    // The list of vendors comes from the internet.
    await page.route('**/eepromVendors.json', (r) => r.fulfill({ json: { vendors: [] }, headers: { 'Access-Control-Allow-Origin': '*' } }));
    await page.goto('/cape-info.php');
    await page.locator('#eeprom-upgrade-tab').click();
    for (const id of ['eepromVendorList', 'eepromVendorCapes']) {
      const list = page.locator(`#${id}`);
      await list.evaluate((s: HTMLSelectElement, n) => s.add(new Option(n)), SPACED);
      await inside(list, page.locator('#eeprom-upgrade'));
      await list.scrollIntoViewIfNeeded();
      const hit = await list.evaluate((e) => {
        const r = e.getBoundingClientRect();
        const at = document.elementFromPoint(Math.min(r.right, innerWidth) - 6, r.top + r.height / 2);
        return at?.id || at?.className;
      });
      expect(hit, 'what a tap on the list\'s arrow lands on').toBe(id);
    }
  });
});

test.describe('PipeWire pages', () => {
  test.skip(!container, 'writes the PipeWire config inside the run-web.sh container');
  const NAME = 'Whole yard speakers and the FM transmitter in the attic';
  const eq = { enabled: true, bands: [{ type: 'bq_peaking', freq: 250, gain: -3, q: 1 }] };
  const pages: [string, string, object, string][] = [
    ['pipewire-audio.php', 'pipewire-audio-groups.json', { groups: [{ id: 1, name: NAME, enabled: true, channels: 2, latencyCompensate: true, volume: 90,
      members: [{ cardId: 'S3', cardName: 'USB Audio CODEC on the porch', channels: 2, volume: 80, delayMs: 12.5, eq }] }] }, '.group-card'],
    ['pipewire-video.php', 'pipewire-video-groups.json', { videoOutputGroups: [{ id: 1, name: NAME, enabled: true,
      members: [{ type: 'hdmi', connector: 'HDMI-A-1', scaling: 'fit', region: 'full' }] }] }, '.group-card'],
    ['pipewire-input-mixing.php', 'pipewire-input-groups.json', { inputGroups: [{ id: 1, name: NAME, enabled: true, channels: 2, volume: 90, outputs: [],
      members: [{ type: 'fppd_stream', sourceId: 'fppd_stream_1', name: 'Media Playback', volume: 100, mute: false }] }] }, '.member-table'],
    ['pipewire-video-inputs.php', 'pipewire-video-input-sources.json', { videoInputSources: [{ id: 1, name: NAME, enabled: false, type: 'rtspsrc',
      uri: 'rtsp://camera.fpp-tests.invalid:554/main', latency: 200, width: 1920, height: 1080, framerate: 25 }] }, '.source-card'],
    ['aes67-config.php', 'pipewire-aes67-instances.json', { ptpEnabled: false, instances: [{ id: 1, name: NAME, enabled: false, mode: 'send',
      multicastIP: '239.69.0.1', port: 5004, channels: 2, interface: 'eth0', sessionName: NAME, ptime: 4, latency: 10, sapEnabled: false }] }, '.instance-card'],
    ['opus-rtp-config.php', 'pipewire-opus-rtp-instances.json', { instances: [{ id: 1, name: NAME, enabled: false, mode: 'send',
      destIP: '192.0.2.9', port: 5005, channels: 2, interface: '', bitrate: 128000, latency: 100 }] }, '.instance-card'],
  ];
  const { write } = usesPipewirePage(...pages.map(([, file]) => file));

  for (const [path, file, config, shown] of pages) {
    test(`${path} fits a phone`, async ({ page }) => {
      // Regression: bdd1d0e6b9.  The table of members and the node's name ran out of the card, so the
      // whole page scrolled sideways and the menu button was off the screen.
      write(file, config);
      await page.setViewportSize(PHONE);
      await page.goto(`/${path}`);
      await expect(page.locator(shown).first()).toBeVisible({ timeout: 15_000 });
      await pageFits(page);
    });
  }
});
