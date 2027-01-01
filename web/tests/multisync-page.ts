import { expect } from './fixtures';
import type { Page } from '@playwright/test';

// The MultiSync page over systems the test makes up: fppd's list, what each
// one answers on a status poll, and the job runner, which records what it was
// asked to do and contacts no one.  Give the systems addresses in 192.0.2.0/24.

export const LOCAL = '192.0.2.13';

// A systems entry as fppd's /api/fppd/multiSyncSystems lists an FPP; `extra`
// is laid over it (typeId, fppModeString, systemInfo, ...).
export function fppSystem(address: string, hostname: string, extra: Record<string, unknown> = {}) {
  const local = address === LOCAL ? 1 : 0;
  return {
    address, hostname, local, fppMode: local ? 2 : 8, fppModeString: local ? 'player' : 'remote',
    typeId: 13, type: 'Raspberry Pi 4', model: 'Raspberry Pi 4 Model B',
    version: '10.x-master-1-gaaa1111bb', majorVersion: 10, minorVersion: 0, uuid: `M1-${hostname}`,
    channelRanges: '', multiSyncCapable: 1, multisync: false,
    lastSeen: 1780749445, lastSeenStr: '2026-06-06 07:37:25', HostDescription: '', ...extra,
  };
}

// An idle remote's answer to a status poll; `extra` is laid over the status
// and `view` over its advancedView.
export function fppStatus(extra: Record<string, unknown> = {}, view: Record<string, unknown> = {}) {
  return {
    status_name: 'idle', mode_name: 'remote', mode: 8, warnings: [], wifi: [], interfaces: [],
    current_playlist: { playlist: '', type: '', index: '0', count: '0' },
    channelInputsEnabled: false, channelOutputsEnabled: false,
    ...extra,
    advancedView: { Platform: 'Raspberry Pi', Version: '10.x-master-1-gaaa1111bb', Branch: 'master',
      LocalGitVersion: 'aaa1111', RemoteGitVersion: 'aaa1111', UpgradeSource: 'github.com',
      Utilization: { CPU: 12, Memory: 34, Disk: { Media: { Free: 50e9, Total: 60e9 } } }, ...view },
  };
}

export interface MultiSyncStub {
  systems: ReturnType<typeof fppSystem>[];
  // How many rows they make, when some are more addresses of one system.
  rows?: number;
  // Answers a poll of one type (FPP, WLED, ...) for the addresses it asks.
  status?: (ips: string[], type: string) => Record<string, unknown>;
  // This player's uploads, for Copy OS Upgrade Files.
  uploads?: { name: string; sizeBytes: number }[];
  // Whether a job succeeds; all do unless told otherwise.
  jobOk?: (job: any) => boolean;
}

// Opens the page with its rows drawn.  The returned list gets each request
// the page sends to the job runner.
export async function openMultiSyncPage(page: Page, stub: MultiSyncStub) {
  const runs: { maxParallel?: number; jobs: any[] }[] = [];
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.route('**/api/proxies', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/git/branches**', (r) => r.fulfill({ json: ['master'] }));
  await page.route('**/api/files/uploads', (r) => r.fulfill({
    json: { files: (stub.uploads ?? []).map((f) => ({ ...f, sizeHuman: `${f.sizeBytes}B` })) } }));
  await page.route('**/api/fppd/multiSyncSystems', (r) => r.fulfill({ json: { systems: stub.systems } }));
  await page.route('**/api/system/status?**', (r) => {
    const q = new URL(r.request().url()).searchParams;
    return r.fulfill({ json: stub.status?.(q.getAll('ip[]'), q.get('type') ?? '') ?? {} });
  });
  await page.route('**/CSP_regeneration_script.php', (r) => r.fulfill({ body: '' }));
  await page.route('**/streamRemoteJobs.php', (r) => {
    const run = r.request().postDataJSON();
    runs.push(run);
    const lines = run.jobs.map((j: any) => JSON.stringify({ id: j.id, done: true, ok: stub.jobOk?.(j) ?? true }));
    return r.fulfill({ contentType: 'application/x-ndjson', body: [...lines, '{"end":true}', ''].join('\n') });
  });
  await page.goto('/multisync.php');
  await expect(page.locator('#fppSystems tr.systemRow')).toHaveCount(stub.rows ?? stub.systems.length, { timeout: 15_000 });
  return runs;
}

export const systemRow = (page: Page, ip: string) => page.locator(`#fppSystems tr.systemRow[data-ip="${ip}"]`);

export async function tickSystems(page: Page, ips: string[]) {
  for (const ip of ips) await page.locator(`input.remoteCheckbox[name="${ip}"]`).check();
}

// The page has taken in a status answer for each of these.
export async function statusesIn(page: Page, ips: string[]) {
  await page.waitForFunction((want) => want.every((ip) => ip in (window as any).systemStatusCache), ips);
}

// Presses Refresh Stats and waits for the answer to its poll of one type (FPP,
// WLED, ...).
export async function refreshStats(page: Page, type: string) {
  const polled = page.waitForResponse((r) => r.url().includes(`/api/system/status?type=${type}`) && r.url().includes('ip[]='));
  await page.locator('#refreshStatsButton').click();
  await (await polled).finished();
}

// bootstrap-table's filter controls run a search 500 ms after they are built,
// which draws every row again.  This holds it back, so that a test can act
// before it on any computer; the returned function then lets it run, and the
// rows are drawn when that returns.  Call it before the page is opened.
export async function holdFilterSearch(page: Page) {
  await page.addInitScript(() => {
    const w = window as any;
    const held: (() => void)[] = (w.fppTestsHeldSearches = []);
    const real = w.setTimeout;
    w.setTimeout = function (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) {
      if (ms !== 500 || w.fppTestsHeldSearches !== held) return real.call(w, fn, ms, ...args);
      held.push(() => fn(...args));
      return 0;
    };
  });
  return async () => {
    const draws = await page.evaluate(() => {
      const w = window as any;
      const held = w.fppTestsHeldSearches;
      w.fppTestsHeldSearches = null;
      let n = 0;
      w.$('#fppSystemsTable').on('post-body.bs.table', () => { n++; });
      held.forEach((run: () => void) => run());
      return n;
    });
    expect(draws, 'the search drew the rows again').toBeGreaterThan(0);
  };
}
