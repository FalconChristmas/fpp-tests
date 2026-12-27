import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, cleanupPipeWire, exists, readFile, writeFile } from './pw-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';

// PipeWire knows an audio output group and an input group by a node name made
// from the group's name: small letters, and "_" for all but a-z and 0-9.  Two
// groups with one node name work each other's faders and routes, so the pages
// don't make such names and the API doesn't save them.
//
// Regression: 85a26e84af, except where marked as a control.

test.skip(!container, 'seeds config files inside the run-web.sh container');

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('MediaBackend', 'pipewire');
});
test.afterEach(() => {
  cleanupPipeWire();
  restoreSettings();
});

// The refused saves
test.use({ allowFailedRequests: [/^POST \/api\/pipewire\/audio\/(input-)?groups 400/] });

const PAGES = [
  { what: 'audio group', page: '/pipewire-audio.php', url: '/api/pipewire/audio/groups', file: `${CONFIG}/pipewire-audio-groups.json`,
    key: 'groups', prefix: 'Audio Group', add: 'AddGroup', remove: 'DeleteGroup', save: 'SaveGroups', apply: 'DoApplyGroups', names: () => (window as any).audioGroups.groups },
  { what: 'input group', page: '/pipewire-input-mixing.php', url: '/api/pipewire/audio/input-groups', file: `${CONFIG}/pipewire-input-groups.json`,
    key: 'inputGroups', prefix: 'Input Group', add: 'AddInputGroup', remove: 'RemoveGroup', save: 'SaveInputGroups', apply: 'ApplyInputGroups', names: () => (window as any).inputGroups.inputGroups },
] as const;
const group = (id: number, name: string) => ({ id, name, channels: 2, enabled: true, volume: 100, members: [], outputs: [] });

for (const p of PAGES) {
  const NAMED = (n: string) => `${p.prefix} ${n}`;
  // Deleting the last one is a control.
  for (const [how, before, gone] of [
    ['after deleting the first one', ['1', '2', '3'], 0],
    ['after deleting the last one', ['1', '2', '3'], 2],
    ['next to one that has the next number', ['1', '3'], null],
  ] as const) {
    test(`a new ${p.what} gets a name of its own ${how}`, async ({ page }) => {
      writeFile(p.file, { [p.key]: before.map((n, i) => group(i + 1, NAMED(n))) });
      await page.goto(p.page);
      await expect(page.locator(`button[onclick="${p.add}()"]`).first()).toBeEnabled({ timeout: 15_000 });
      page.on('dialog', (d) => d.accept());
      if (gone !== null) await page.evaluate(([f, i]) => (window as any)[f](i), [p.remove, gone] as const);
      await page.locator(`button[onclick="${p.add}()"]`).first().click();
      const names = await page.evaluate(p.names);
      const got = names.map((g: { name: string }) => g.name);
      expect(new Set(got).size, `names on the page: ${got.join(', ')}`).toBe(3);
      expect(got.slice(0, 2)).toEqual((gone === null ? before : before.filter((_, i) => i !== gone)).map(NAMED));
    });
  }

  for (const [a, b, button] of [['Front Yard', 'Front Yard', 'save'], ['Front Yard', 'front-yard', 'apply']] as const) {
    test(`${p.what}s named "${a}" and "${b}" are not saved by ${button}, and the page says why`, async ({ page }) => {
      // Saved by an older FPP: the page shows both.
      writeFile(p.file, { [p.key]: [group(3, a), group(4, b)] });
      const before = readFile(p.file);
      let applied = 0;
      await page.route(`**${p.url}/apply`, (route) => { applied++; return route.fulfill({ json: { status: 'OK' } }); });
      await page.goto(p.page);
      await expect(page.locator(`button[onclick="${p.add}()"]`).first()).toBeEnabled({ timeout: 15_000 });
      const answer = page.waitForResponse((r) => r.url().endsWith(p.url) && r.request().method() === 'POST');
      await page.evaluate((f) => (window as any)[f](), p[button]);
      const r = await answer;
      expect(r.status(), await r.text()).toBe(400);
      const { message } = await r.json();
      expect(message).toContain(`'${a}'`);
      expect(message).toContain('Rename one of them.');
      await expect(page.locator('.modal.show')).toContainText(message);
      expect(readFile(p.file)).toBe(before);
      expect(applied, 'nothing is applied after a refused save').toBe(0);
    });
  }

  test(`${p.what}s with names of their own are saved, unnamed ones too (control)`, async ({ request }) => {
    const names = ['Front Yard', 'Back Yard', 'Yard 1', 'Yard 11', '', ''];
    const r = await request.post(p.url, { data: { [p.key]: names.map((n, i) => group(i + 1, n)) } });
    expect(r.status(), await r.text()).toBe(200);
    expect(exists(p.file)).toBe(true);
    expect(JSON.parse(readFile(p.file))[p.key].map((g: { name: string }) => g.name)).toEqual(names);
  });
}
