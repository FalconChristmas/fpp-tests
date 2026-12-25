import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, sh, writeFile } from './plugin-backfill';
import { FakeHttps } from './fake-https';

// The counts the Plugins page gets through the player: installs from FPP's
// statistics server, open issues and pull requests from GitHub.  How they are
// kept, and what is shown when the other end fails.  Both hosts are stood in
// for inside the player.  (One search for all of a page's plugins, and the
// badge on a card: plugin-github-fetches.spec.ts.)

test.skip(!container, 'stands in for the statistics server and GitHub inside the run-web.sh container');
test.describe.configure({ mode: 'serial', timeout: 90_000 });

const STATS = 'fppstats.falconchristmas.com';
const POPULARITY = `${MEDIA}/tmp/pluginPopularity.cache.json`;
const GITHUB = `${MEDIA}/tmp/pluginGithubStats.cache.json`;

let fake: FakeHttps;
test.beforeEach(() => {
  for (const f of [POPULARITY, GITHUB]) sh(`if [ -e ${f} ]; then mv ${f} ${f}.fpp-tests; fi`);
  fake = new FakeHttps([STATS, 'api.github.com']);
  fake.start();
});
test.afterEach(() => {
  fake.stop();
  for (const f of [POPULARITY, GITHUB]) sh(`rm -f ${f}; if [ -e ${f}.fpp-tests ]; then mv ${f}.fpp-tests ${f}; fi`);
});

test('install counts are fetched once a week, and the old ones stand while the server is away', async ({ request }) => {
  const popularity = async () => (await request.get('/api/plugin/popularity', { timeout: 30_000 })).json();
  const summary = (last365Days: unknown) => ({ [`${STATS} /api/summary/false`]: { json: { topPlugins: { data: { last365Days } } } } });
  const none = { period: 'last365Days', counts: {}, source: 'unavailable' };

  // Nothing kept, and an answer that is not the summary.
  fake.routes({ [`${STATS} /api/summary/false`]: { body: '<html>maintenance</html>' } });
  expect(await popularity()).toEqual(none);

  // Counts are whole and not negative; what is no number is left out.
  fake.routes(summary({ 'fpp-tests-a': 12, 'fpp-tests-b': '7', 'fpp-tests-c': -3, 'fpp-tests-d': 'many' }));
  const counts = { 'fpp-tests-a': 12, 'fpp-tests-b': 7, 'fpp-tests-c': 0 };
  expect(await popularity()).toEqual({ period: 'last365Days', counts, source: 'live' });

  // Kept: the server is not asked again, though it now says otherwise.
  fake.routes(summary({ 'fpp-tests-a': 13 }));
  fake.clearLog();
  sh(`touch -d '6 days ago' ${POPULARITY}`);
  expect(await popularity()).toEqual({ period: 'last365Days', counts, source: 'cache' });
  expect(fake.requests()).toEqual([]);

  // A week on it is, and until it answers the old counts stand.
  sh(`touch -d '8 days ago' ${POPULARITY}`);
  fake.routes({ [`${STATS} /api/summary/false`]: { status: 503, body: 'busy' } });
  expect(await popularity()).toEqual({ period: 'last365Days', counts, source: 'stale' });
  fake.routes(summary({ 'fpp-tests-a': 13 }));
  expect(await popularity()).toEqual({ period: 'last365Days', counts: { 'fpp-tests-a': 13 }, source: 'live' });
});

const item = (repo: string, pull = false) => ({
  repository_url: `https://api.github.com/repos/${repo}`, ...(pull ? { pull_request: { url: 'x' } } : {}),
});
// The search for these repositories' open issues, as FPP asks for its page $page.
const search = (repos: string[], page = 1) =>
  `api.github.com /search/issues?q=${encodeURIComponent(`state:open ${repos.map((r) => `repo:${r}`).join(' ')}`)}&per_page=100&page=${page}`;
const stats = async (request: any, repos: string[]) =>
  (await (await request.get(`/api/plugin/githubStats?repos=${repos.join(',')}`, { timeout: 60_000 })).json()).repos;

test('one repository GitHub no longer has does not hide the counts of the others', async ({ request }) => {
  const [a, gone, b] = ['fpp-tests/cnt-a', 'fpp-tests/cnt-gone', 'fpp-tests/cnt-b'];
  const refused = { status: 422, json: { message: 'Validation Failed' } };
  fake.routes({
    [search([a, gone, b])]: refused,
    [search([a])]: { json: { total_count: 2, items: [item(a), item(a, true)] } },
    [search([gone])]: refused,
    [search([b])]: { json: { total_count: 1, items: [item(b)] } },
  });
  const counts = { [a]: { openIssues: 1, openPRs: 1 }, [gone]: { openIssues: 0, openPRs: 0 }, [b]: { openIssues: 1, openPRs: 0 } };
  expect(await stats(request, [a, gone, b])).toEqual(counts);
  // Kept, so that the four searches are not made for every page load.
  expect(fake.requests()).toHaveLength(4);
  fake.clearLog();
  expect(await stats(request, [a, gone, b])).toEqual(counts);
  expect(fake.requests()).toEqual([]);
});

test('counts past the first hundred are read page by page, and a refusal part way leaves no half count', async ({ request }) => {
  const [many, limited] = ['fpp-tests/cnt-many', 'fpp-tests/cnt-limited'];
  const hundred = Array.from({ length: 100 }, () => item(many));
  fake.routes({
    [search([many])]: { json: { total_count: 103, items: hundred } },
    [search([many], 2)]: { json: { total_count: 103, items: [item(many), item(many, true), item(many, true)] } },
    [search([limited])]: { json: { total_count: 150, items: hundred.map(() => item(limited)) } },
    [search([limited], 2)]: { status: 403, json: { message: 'API rate limit exceeded' } },
  });
  expect(await stats(request, [many])).toEqual({ [many]: { openIssues: 101, openPRs: 2 } });
  expect(await stats(request, [limited])).toEqual({});
  // An answer that is no search result counts for nothing either, and is not kept.
  fake.routes({ [search([limited])]: { body: '<html>' } });
  expect(await stats(request, [limited])).toEqual({});
  fake.routes({ [search([limited])]: { json: { total_count: 1, items: [item(limited)] } } });
  expect(await stats(request, [limited])).toEqual({ [limited]: { openIssues: 1, openPRs: 0 } });
});

test('counts six hours old are fetched again', async ({ request }) => {
  const repo = 'fpp-tests/cnt-old';
  const now = Math.floor(Date.now() / 1000);
  const kept = (hours: number) => writeFile(GITHUB, JSON.stringify({ [repo]: { openIssues: 9, openPRs: 9, ts: now - hours * 3600 } }), '666');
  fake.routes({ [search([repo])]: { json: { total_count: 1, items: [item(repo)] } } });
  kept(5);
  expect(await stats(request, [repo])).toEqual({ [repo]: { openIssues: 9, openPRs: 9 } });
  expect(fake.requests()).toEqual([]);
  kept(7);
  expect(await stats(request, [repo])).toEqual({ [repo]: { openIssues: 1, openPRs: 0 } });
});
