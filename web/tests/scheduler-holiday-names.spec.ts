import { test, expect } from './fixtures';

// The Scheduler's holiday editor with display names that have a double quote
// or markup in them: each field shows the whole name, Save without a change
// stores the same names, and the date lists show them as written.  A plain
// name is the control.
//
// Regression: fpp 2580eee11e (FalconChristmas/fpp#3368).  The names went into
// the page as HTML: the field was cut at the first double quote, Save stored
// the cut name, and a name with markup lost it in the date lists.

// Disabled: it is only listed.
const entry = {
  enabled: 0, day: 7, type: 'playlist', playlist: '', command: 'Volume Set', args: ['50'],
  startTime: '12:00:00', endTime: '12:00:00', startDate: 'FppTestsDay', endDate: 'FppTestsDay', repeat: 0, stopType: 0,
};
const holiday = (name: string) => [{ name, shortName: 'FppTestsDay', year: 0, month: 6, day: 20 }];

for (const [what, name] of [
  ['a plain name', 'Family Day'],
  ['double quotes', 'Dad "The Man" Day'],
  ['markup', 'Family <b>fun</b> &amp; games'],
]) {
  test(`a holiday name with ${what} is shown and saved as written`, async ({ page, request }) => {
    const before = await request.get('/api/configfile/user-holidays.json');
    const saved = before.ok() ? await before.text() : '[]';
    const schedule = await (await request.get('/api/schedule')).json();
    try {
      expect((await request.post('/api/schedule', { data: [entry] })).ok()).toBe(true);
      expect((await request.post('/api/configfile/user-holidays.json', { data: holiday(name) })).ok()).toBe(true);
      await page.goto('/scheduler.php');
      const option = page.locator('#tblScheduleBody > tr').first().locator('select.holStartDate option:checked');
      await expect(option).toHaveAttribute('value', 'FppTestsDay');
      await expect.soft(option, 'the start date list').toHaveText(name);

      const modal = page.locator('#holidayEditorModal');
      const shown = modal.evaluate((el) => new Promise<void>((r) => el.addEventListener('shown.bs.modal', () => r(), { once: true })));
      await page.evaluate(() => (window as any).OpenHolidayEditor());
      await shown;
      await expect.soft(modal.locator('.holName').first(), 'the editor').toHaveValue(name);
      const posted = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('user-holidays.json'));
      await modal.getByRole('button', { name: 'Save', exact: true }).click();
      expect((await posted).ok()).toBe(true);
      const now = await (await request.get('/api/configfile/user-holidays.json')).json();
      expect(now.map((h: any) => h.name), 'stored after a Save without a change').toEqual([name]);
    } finally {
      await request.post('/api/schedule', { data: schedule });
      await request.post('/api/configfile/user-holidays.json', { data: JSON.parse(saved || '[]') });
    }
  });
}
