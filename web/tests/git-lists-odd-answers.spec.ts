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
