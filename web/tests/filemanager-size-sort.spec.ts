import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA } from './settings-file';

// The File Manager's Size and FPS columns sort by the number, not by its
// text ("10.0 KB" before "2.0 MB" before "900 B").

test.skip(!container, 'seeds files inside the run-web.sh container');

const FILES = { 'fpp-tests-size-a.txt': 900, 'fpp-tests-size-b.txt': 2 * 1024 * 1024, 'fpp-tests-size-c.txt': 10 * 1024, 'fpp-tests-size-d.txt': 1536 };

test.afterEach(() => { inPlayer('sh', '-c', `rm -f ${MEDIA}/upload/fpp-tests-size-*`); });

test('sorting the uploads by Size goes from bytes to megabytes', async ({ page }) => {
  for (const [name, size] of Object.entries(FILES)) inPlayer('truncate', '-s', String(size), `${MEDIA}/upload/${name}`);
  await page.goto('/filemanager.php#tab-uploads');
  await page.locator('#tab-uploads-tab').click();
  const order = async () => (await page.locator('#tblUploads tbody tr').allInnerTexts())
    .map((t) => /fpp-tests-size-(.)/.exec(t)?.[1]).filter(Boolean).join('');
  await expect.poll(order).toHaveLength(4);
  const size = page.locator('#tab-uploads th[data-field="size"] .sortable:visible').first();
  await size.click();
  await expect.poll(order).toBe('adcb');
  await size.click();
  await expect.poll(order).toBe('bcda');
});

test('sorting the sequences by FPS goes by the number', async ({ page }) => {
  const seqs = { a: 20, b: 100, c: 5 };
  try {
    for (const s of Object.keys(seqs)) inPlayer('sh', '-c', `echo x > ${MEDIA}/sequences/fpp-tests-fps-${s}.fseq`);
    await page.route('**/api/files/Sequences/fps*', (r) => r.fulfill({ json: Object.fromEntries(
      Object.entries(seqs).map(([s, fps]) => [`fpp-tests-fps-${s}.fseq`, fps])) }));
    await page.goto('/filemanager.php#tab-sequence');
    const order = async () => (await page.locator('#tblSequences tbody tr').allInnerTexts())
      .map((t) => /fpp-tests-fps-(.)/.exec(t)?.[1]).filter(Boolean).join('');
    await expect.poll(async () => (await page.locator('#tblSequences tbody tr', { hasText: 'fpp-tests-fps-b' }).innerText())).toContain('100');
    const fps = page.locator('#tab-sequence th[data-field="fps"] .sortable:visible').first();
    await fps.click();
    await expect.poll(order).toBe('cab');
  } finally {
    inPlayer('sh', '-c', `rm -f ${MEDIA}/sequences/fpp-tests-fps-*`);
  }
});
