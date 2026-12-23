import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { setSettingInFile, snapshotSettings } from './settings-file';

// A tree with no git repository (FPP.app, an exported tree) has no remote
// version to look up.  The update check still ran there on every status
// request that missed the cache: a ping of the update source and up to three
// git ls-remote commands, each failing.  In FPP.app, whose build recorded the
// branch as git's "(HEAD detached at ...)", those commands were also shell
// syntax errors.
//
// The player run-web.sh serves is such a tree: an export, no .git.  ping is
// replaced by one that logs and gets no reply, and git by one that logs.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const PING = '/usr/local/bin/ping';
const GIT = '/usr/local/bin/git';
let restoreSettings: () => void;

test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  inPlayer('sh', '-c', `set -e; test ! -e /opt/fpp/.git
for t in ping git; do cat > /usr/local/bin/$t <<P
#!/bin/sh
echo "$t \\$*" >> /tmp/fpp-tests-calls.log
exit 1
P
chmod 755 /usr/local/bin/$t; done
rm -f /tmp/cache_git_* /tmp/fpp-tests-calls.log`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `rm -f ${PING} ${GIT} /tmp/cache_git_* /tmp/fpp-tests-calls.log`);
  restoreSettings();
});

test('a tree with no repository makes no update check', async ({ request }) => {
  // Regression: fpp 16a6ba699.  A custom source, so the check does not stop at an
  // unanswered ping of 8.8.8.8 before reaching git.
  setSettingInFile('UpgradeSource', 'fpp-tests-mirror.invalid');
  const info = await (await request.get('/api/system/info', { timeout: 60_000 })).json();
  expect(info.RemoteGitVersion).toBe('Unknown');
  const calls = inPlayer('sh', '-c', 'cat /tmp/fpp-tests-calls.log 2>/dev/null || true')
    .split('\n')
    .filter((l) => /^ping /.test(l) || /^git .* ls-remote /.test(l));
  expect(calls, 'the update check ran: pings or git ls-remote').toEqual([]);
});
