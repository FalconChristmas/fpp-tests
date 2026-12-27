import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

// MultiSync's batch actions run over one stream (fpp.js StreamJobs reading
// streamRemoteJobs.php): however the stream fails, every system still waiting
// ends as failed with the reason, and none that finished is failed again.

async function run(page: Page, answer: { status?: number; body: string } | 'abort') {
  await page.goto('/about.php');
  await page.route('**/streamRemoteJobs.php', (r) => (answer === 'abort' ? r.abort('failed') : r.fulfill(answer)));
  return page.evaluate(async () => {
    const seen = { out: {} as Record<string, string>, done: [] as [string, boolean][], finished: 0 };
    await (window as any).StreamJobs({ jobs: [{ id: 'one' }, { id: 'two' }] }, {
      output: (id: string, text: string) => { seen.out[id] = (seen.out[id] ?? '') + text; },
      done: (id: string, ok: boolean) => { seen.done.push([id, ok]); },
      finished: () => { seen.finished++; },
    });
    return seen;
  });
}

test('a stream that ends early fails only the systems that had not reported', async ({ page }) => {
  // With an empty line and a half-written one in it, which are passed over.
  const seen = await run(page, { body: [
    '{"id":"one","out":"copied\\n"}', '', '{"id":"two","out', '{"id":"one","done":true,"ok":true}',
    '{"id":"one","out":"late"}', ''].join('\n') });
  expect(seen.done).toEqual([['one', true], ['two', false]]);
  expect(seen.out.one).toBe('copied\n');
  expect(seen.out.two).toContain('ERROR: the stream ended before this job reported a result');
  expect(seen.finished).toBe(1);
});

test('a refused batch fails every system with what the player said', async ({ page }) => {
  const seen = await run(page, { status: 403, body: 'fpp-tests: not allowed' });
  expect(seen.done).toEqual([['one', false], ['two', false]]);
  for (const id of ['one', 'two']) expect(seen.out[id]).toContain('ERROR: HTTP 403: fpp-tests: not allowed');
  expect(seen.finished).toBe(1);
});

test('a player that cannot be reached fails every system', async ({ page }) => {
  const seen = await run(page, 'abort');
  expect(seen.done).toEqual([['one', false], ['two', false]]);
  expect(seen.out.two).toMatch(/ERROR: \S/);
  expect(seen.finished).toBe(1);
});
