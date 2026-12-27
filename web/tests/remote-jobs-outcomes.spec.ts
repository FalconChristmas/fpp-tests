import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, playerAddress } from './container';
import { StandIn } from './standin-http';
import { MEDIA, readFile, sh, writeFile } from './plugin-backfill';
import { snapshotSettings, setSettingInFile } from './settings-file';

// What the jobs MultiSync's batch actions run on the remotes (upgrades, file
// copies, branch changes: streamRemoteJobs.php) report when a remote refuses,
// fails or is an older FPP, and how jobs that wait for one another end.  The
// page shows a remote as done or failed on these answers alone.

test.skip(!container, 'puts stand-in remotes next to the run-web.sh container');

let remote: StandIn & { address: string };
let other: StandIn & { address: string };
let restoreSettings: () => void;
test.beforeAll(() => {
  remote = StandIn.sibling('outcome');
  other = StandIn.sibling('outcome2');
  remote.start();
  other.start();
});
test.afterAll(() => {
  remote.stop();
  other.stop();
});
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  for (const r of [remote, other]) {
    r.routes({});
    r.clearLog();
  }
});
test.afterEach(() => restoreSettings());

type Event = { id?: string; out?: string; done?: boolean; ok?: boolean; end?: boolean };
type Result = { events: Event[]; out: (id: string) => string; ok: (id: string) => boolean | undefined };

async function run(request: APIRequestContext, jobs: object[], extra: object = {}): Promise<Result> {
  const r = await request.post('/streamRemoteJobs.php', { data: { jobs, ...extra }, timeout: 120_000 });
  expect(r.status()).toBe(200);
  const events: Event[] = (await r.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  expect(events.pop(), 'the stream did not end with its end mark').toEqual({ end: true });
  return {
    events,
    out: (id) => events.filter((e) => e.id === id).map((e) => e.out ?? '').join(''),
    ok: (id) => events.find((e) => e.id === id && e.done)?.ok,
  };
}
const UPGRADE = '/manualUpdate.php';
const GOOD = { [UPGRADE]: { body: 'Building FPP\nUpgrade Complete\n' } };
const paths = (s: StandIn) => s.requests().map((q) => `${q.method} ${q.path.split('?')[0]}`);

test('a remote that answers an upgrade with an HTTP error, or a failure on its last line, has failed', async ({ request }) => {
  remote.routes({ [UPGRADE]: { status: 500, body: 'fpp-tests\n' } });
  other.routes({ [UPGRADE]: { body: 'Building FPP\n===== Upgrade Failed =====' } }); // no newline after it
  const r = await run(request, [
    { id: 'http', type: 'upgrade', ip: remote.address },
    { id: 'last', type: 'upgrade', ip: other.address },
  ]);
  expect(r.ok('http')).toBe(false);
  expect(r.out('http')).toContain(`ERROR: ${remote.address} returned HTTP 500`);
  expect(r.ok('last')).toBe(false);
  expect(r.out('last')).toContain(`FAILED on ${other.address}, see above`);
  // The control: the same remotes, upgraded.
  remote.routes(GOOD);
  expect((await run(request, [{ id: 'a', type: 'upgrade', ip: remote.address }])).ok('a')).toBe(true);
});
