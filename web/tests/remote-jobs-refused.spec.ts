import { test, expect } from './fixtures';
import { container } from './container';
import { StandIn } from './standin-http';

// What MultiSync's batch actions are refused for, before anything is done to
// a remote: a batch with one bad job in it must not start the good ones, or
// some players would be upgraded or switched while the page reports an error.

test.skip(!container, 'puts a stand-in remote next to the run-web.sh container');

let remote: StandIn & { address: string };
test.beforeAll(() => {
  remote = StandIn.sibling('refused');
  remote.start();
});
test.afterAll(() => remote.stop());
test.beforeEach(() => remote.clearLog());

test('a batch of remote jobs with a bad one in it is refused whole, and no remote is touched', async ({ request }) => {
  const job = { id: 'a', type: 'changeBranch', ip: remote.address, branch: 'fpp-tests' };
  const refused: [string, unknown, RegExp][] = [
    ['an id twice', { jobs: [job, { ...job }] }, /unique string "id"/],
    ['no id', { jobs: [job, { ...job, id: undefined }] }, /unique string "id"/],
    ['an id that is a number', { jobs: [job, { ...job, id: 7 }] }, /unique string "id"/],
    ['an unknown type', { jobs: [job, { ...job, id: 'b', type: 'format' }] }, /Unknown job type for job b/],
    ['no type', { jobs: [job, { ...job, id: 'b', type: undefined }] }, /Unknown job type for job b/],
    ['no jobs', { jobs: [] }, /non-empty "jobs"/],
    ['a list, not an object', [job], /non-empty "jobs"/],
  ];
  for (const [what, data, says] of refused) {
    const r = await request.post('/streamRemoteJobs.php', { data });
    expect(r.status(), what).toBe(400);
    expect(await r.text(), what).toMatch(says);
  }
  const get = await request.get('/streamRemoteJobs.php');
  expect(get.status()).toBe(405);
  expect(get.headers().allow).toBe('POST');
  expect(remote.requests(), 'a refused batch reached the remote').toEqual([]);

  // The control: the good job alone does reach it.
  const r = await request.post('/streamRemoteJobs.php', { data: { jobs: [job] }, timeout: 60_000 });
  expect(r.status()).toBe(200);
  expect(remote.requests().some((q) => q.path.startsWith('/changebranch.php?branch=fpp-tests'))).toBe(true);
});
