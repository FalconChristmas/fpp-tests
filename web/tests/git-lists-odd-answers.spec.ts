import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { FakeGitHub, StandIn, release } from './standin-http';
import { commandLog, standInCommand } from './pw-helpers';
import { putFile, setSettingInFile, snapshotSettings } from './settings-file';

// The API's lists from GitHub and git (api/controllers/git.php) in the cases
// os-image-list, os-release-sizes and developer-fork-*.spec.ts leave out: an
// image both GitHub and the Upgrade Source have, GitHub answering something
// that is not an answer, and the branches of a remote this player has.

test.skip(!container, 'stubs GitHub and git inside the run-web.sh container');

const RELEASES = '/repos/FalconChristmas/fpp/releases';
const PULLS = '/repos/FalconChristmas/fpp/pulls';
const PLATFORM = '/etc/fpp/platform';
const sh = (s: string) => inPlayer('sh', '-c', s);

let gh: FakeGitHub;
let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  sh(`echo 'Raspberry Pi' > ${PLATFORM}; rm -f /tmp/cache_git_pull_requests.cache*`);
  gh = new FakeGitHub();
  gh.start();
});
test.afterEach(() => {
  gh.stop();
  sh(`rm -f ${PLATFORM} /tmp/cache_git_pull_requests.cache* /usr/local/bin/git /tmp/fpp-tests-git.*`);
  restoreSettings();
});

test('an OS image the Upgrade Source has as well as GitHub is listed once, to come from the Upgrade Source', async ({ request }) => {
  gh.routes({ [RELEASES]: { json: [release('10.5', ['Pi64-10.5.fppos', 'Pi64-10.4.fppos'])] } });
  const mirror = new StandIn('mirror', '::1', 80, {
    '/api/files/uploads': { json: { files: [{ name: 'Pi64-10.5.fppos', sizeBytes: 5 }] } },
  });
  mirror.start();
  try {
    setSettingInFile('UpgradeSource', '::1');
    const list = await (await request.get('/api/git/releases/os', { timeout: 60_000 })).json();
    const got = Object.fromEntries(list.files.map((f: any) => [f.filename, [f.source ?? '', f.url]]));
    expect(list.files.length, JSON.stringify(list.files)).toBe(2);
    expect(got['Pi64-10.5.fppos']).toEqual(['::1', 'http://[::1]/api/file/uploads/Pi64-10.5.fppos']);
    expect(got['Pi64-10.4.fppos'][1]).toMatch(/^https:\/\/github\.com\//);
  } finally {
    mirror.stop();
  }
});

test('an answer from GitHub that is no answer gives an error, not empty release notes or an image size', async ({ request }) => {
  gh.routes({
    [`${RELEASES}/tags/10.5`]: { body: '<html>Sign in to this WiFi</html>' },
    [RELEASES]: { status: 502, json: {} },
  });
  const notes = await request.get('/api/git/releases/notes/10.5');
  expect(notes.status()).toBe(502);
  expect(await notes.json()).toEqual({ status: 'ERROR', message: 'Invalid response from GitHub' });
  // upgradeOS-part1.sh reads "<image>,<bytes>" lines out of this.
  const sizes = await (await request.get('/api/git/releases/sizes')).text();
  expect(sizes).toMatch(/^Error: /);
  expect(sizes).not.toContain('fppos');
});

test('pull requests without a number or a branch are left out, and an answer that is no list is not kept as one', async ({ request }) => {
  const list = async () => (await request.get('/api/git/pullRequests', { timeout: 60_000 })).json();
  gh.routes({ [PULLS]: { body: '<html>Sign in to this WiFi</html>' } });
  expect(await list()).toEqual([]);
  gh.routes({ [PULLS]: { json: [
    { title: 'no number', head: { ref: 'x' } }, { number: 3003, title: 'no head' },
    { number: 3004, title: 'whole', user: { login: 'alice' }, head: { ref: 'y', sha: 'abc', repo: { full_name: 'alice/fpp' } } },
  ] } });
  expect((await list()).map((p: any) => p.number), 'the bad answer was kept').toEqual([3004]);
});

test("the branches of the developer's fork are fetched with the token, and an odd remote name lists origin's", async ({ request }) => {
  putFile('/tmp/fpp-tests-git.refs', ['origin/HEAD -> origin/master', 'origin/master', 'origin/v10.4', 'origin/v6.2', 'origin/dependabot/x',
    'FppTestsDev/feature/y', 'FppTestsDev/v5.0'].map((l) => `  ${l}`).join('\n') + '\n');
  // The remote is there already: it was switched to before.
  standInCommand('git', `case "$*" in
  *" branch -l --remotes"*) cat /tmp/fpp-tests-git.refs ;;
  *" remote get-url "*) echo https://github.com/x/fpp.git ;;
  *" fetch "*|*" remote "*) exit 0 ;;
  *) exec /usr/bin/git "$@" ;;
esac`);
  setSettingInFile('gitHubUser', 'FppTestsDev');
  setSettingInFile('gitHubPAT', 'ghp_fpp/tests');
  const branches = async (remote: string) =>
    (await request.get(`/api/git/branches?remote=${encodeURIComponent(remote)}`, { timeout: 60_000 })).json();
  expect(await branches('fpptestsdev')).toEqual(['feature/y']);
  const calls = commandLog('git').map((l) => l.replace(/^--git-dir=\S+ /, ''));
  expect(calls).toContain('remote set-url FppTestsDev https://FppTestsDev:ghp_fpp%2Ftests@github.com/FppTestsDev/fpp.git');
  expect(calls.indexOf('fetch FppTestsDev')).toBeGreaterThan(calls.findIndex((c) => c.startsWith('remote set-url')));

  sh('rm -f /tmp/fpp-tests-git.log');
  for (const odd of ['pull-requests', 'x; touch /tmp/fpp-tests-git.pwned', 'origin/v10.4']) {
    expect(await branches(odd), odd).toEqual(['master', 'v10.4']);
  }
  expect(sh('ls /tmp/fpp-tests-git.pwned 2>/dev/null || true')).toBe('');
});
