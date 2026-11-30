import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, inPlayer } from './container';

// The File Manager's Delete deletes the selected files, only those, and
// takes exactly their rows out of the table (RemoveFileManagerRow in
// fpp-filemanager.js), so what the table shows is what is on disk.

test.skip(!container, 'seeds files inside the run-web.sh container');

const MEDIA = '/home/fpp/media';

function sh(cmd: string): string {
  return inPlayer('sh', '-c', cmd);
}

// Names on disk under dir that start with prefix, sorted.
function onDisk(dir: string, prefix: string): string[] {
  return sh(`cd "${dir}" && ls -A`).split('\n').filter((f) => f && f.startsWith(prefix)).sort();
}

function put(path: string) {
  inPlayer('sh', '-c', 'echo x > "$1"', 'sh', path);
}

function row(page: Page, table: string, name: string) {
  return page.locator(`#tbl${table} tbody tr`).filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

// The first cell of every row of the table whose text starts with prefix, sorted.
async function inTable(page: Page, table: string, prefix: string): Promise<string[]> {
  return (await page.locator(`#tbl${table} tbody tr td:first-child`).allTextContents())
    .filter((t) => t.startsWith(prefix)).sort();
}

test('Delete with several files selected deletes those files and takes out only their rows', async ({ page }) => {
  // Names the table holds escaped (&amp;, &lt;, &#39;): the row of
  // "x&y.mp3" is stored as "x&amp;y.mp3", which is the real name of another
  // file here, so a match on the stored text rather than the name takes the
  // wrong row out.
  const P = 'fpp-tests-del ';
  const doomed = [`${P}a&b.mp3`, `${P}<i>.mp3`, `${P}it's.mp3`, `${P}x&amp;y.mp3`];
  const kept = [`${P}keep.mp3`, `${P}x&y.mp3`];
  const dir = `${MEDIA}/music`;
  for (const f of [...doomed, ...kept]) put(`${dir}/${f}`);
  try {
    await page.goto('/filemanager.php#tab-audio');
    await page.locator('#tab-audio-tab').click();
    await expect(page.locator('#tab-audio')).toBeVisible();
    await expect(row(page, 'Music', kept[0])).toHaveCount(1);
    expect(await inTable(page, 'Music', P)).toEqual([...doomed, ...kept].sort());

    for (const [i, f] of doomed.entries()) await row(page, 'Music', f).click({ modifiers: i ? ['ControlOrMeta'] : [] });
    await expect(page.locator('#tblMusic tr.selectedEntry')).toHaveCount(doomed.length);
    await page.locator('#btnDeleteMusic').click();
    const confirm = page.locator('#confirmDeleteFile');
    await expect(confirm.locator('.modal-title')).toHaveText('Delete Files');
    expect((await confirm.locator('li').allTextContents()).sort()).toEqual([...doomed].sort());
    await confirm.getByRole('button', { name: 'Yes' }).click();

    await expect.poll(() => onDisk(dir, P)).toEqual([...kept].sort());
    await expect.poll(() => inTable(page, 'Music', P)).toEqual([...kept].sort());
    // Sorting redraws from the table's data, which must have lost them too.
    const byName = page.locator('#divMusic th[data-field="filename"] .sortable:visible').first();
    await byName.click();
    await byName.click();
    expect(await inTable(page, 'Music', P)).toEqual([...kept].sort());
    await expect(page.locator('#fileCount_Music')).toHaveText(String(await page.locator('#tblMusic tbody tr:visible').count()));
  } finally {
    inPlayer('sh', '-c', 'cd "$1" && rm -f -- "$2"*', 'sh', dir, P);
  }
});

test.describe('a plugin\'s own File Manager tab', () => {
  // A plugin tab's table has no Bootstrap Table options, so the page leaves
  // it a plain table, and a delete takes the row out of the tbody itself.
  const PLUGIN = 'fpp-tests-del-plugin';
  const PDIR = `${MEDIA}/plugins/${PLUGIN}`;
  const EXT = 'fptdel';
  const FDIR = `${MEDIA}/${EXT}`;

  test.afterEach(() => {
    inPlayer('rm', '-rf', PDIR, FDIR);
  });

  test('Delete there deletes the selected files, takes out their rows, and says when none are left', async ({ page }) => {
    const tab = `<div class="tab-pane fade" id="tab-${EXT}" role="tabpanel">
<table id="tbl${EXT}"><thead><tr><th>Name</th><th>Size</th><th>Date</th></tr></thead><tbody></tbody></table>
<input id="btnDelete${EXT}" onclick="ButtonHandler('${EXT}', 'delete');" class="disableButtons single${EXT}Button multi${EXT}Button" type="button" value="Delete" />
<script>$('#tbl${EXT}').on('mousedown', 'tbody tr', function (event) { HandleMouseClick(event, $(this), '${EXT}'); });</script>
</div>`;
    inPlayer('mkdir', '-p', PDIR, FDIR);
    inPlayer('sh', '-c', 'printf "%s" "$1" > "$2"', 'sh',
      JSON.stringify({ name: PLUGIN, fileExtensions: { [EXT]: { tab: 'FPDel', folder: EXT } } }), `${PDIR}/pluginInfo.json`);
    inPlayer('sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', tab, `${PDIR}/${EXT}-tab.inc`);
    const one = `one.${EXT}`;
    const two = `two & <b>.${EXT}`;
    const three = `three.${EXT}`;
    for (const f of [one, two, three]) put(`${FDIR}/${f}`);

    await page.goto('/filemanager.php');
    await page.locator(`#tab-${EXT}-tab`).click();
    await expect(page.locator(`#tab-${EXT}`)).toBeVisible();
    await expect.poll(() => inTable(page, EXT, '')).toEqual([one, three, two].sort());
    // The control: the page did leave this table a plain one.
    expect(await page.locator(`#tbl${EXT}`).evaluate((t) => !t.closest('.bootstrap-table'))).toBe(true);

    await row(page, EXT, two).click();
    await row(page, EXT, three).click({ modifiers: ['ControlOrMeta'] });
    await page.locator(`#btnDelete${EXT}`).click();
    await page.locator('#confirmDeleteFile').getByRole('button', { name: 'Yes' }).click();
    await expect.poll(() => onDisk(FDIR, '')).toEqual([one]);
    await expect.poll(() => inTable(page, EXT, '')).toEqual([one]);

    await row(page, EXT, one).click();
    await page.locator(`#btnDelete${EXT}`).click();
    await page.locator('#confirmDeleteFile').getByRole('button', { name: 'Yes' }).click();
    await expect.poll(() => onDisk(FDIR, '')).toEqual([]);
    await expect(page.locator(`#tbl${EXT} tbody tr`)).toHaveText(['No files found.']);
    // The tab still shows: it is the open one.
    await expect(page.locator(`#tab-${EXT}-tab`)).toBeVisible();
  });
});
