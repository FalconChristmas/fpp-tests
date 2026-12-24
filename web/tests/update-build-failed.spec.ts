import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { snapshotSettings } from './settings-file';
import { keepingFile } from './privacy-helpers';

// How an update from the FPP page (manualUpdate.php) ends for each way
// scripts/git_pull can: what it says, what the upgrade log keeps for a
// Diagnostic Report, and whether FPP is restarted.  (update-results.spec.ts:
// a failed config step, and the branch and version pages.)  git_pull and
// fppd_restart are stand-ins for the length of a test: nothing is pulled,
// built or restarted.

test.skip(!container, 'replaces scripts inside the run-web.sh container');

const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';
const RESTARTED = '/tmp/fpp-tests-build-failed-restart';
const SCRIPTS = '/opt/fpp/scripts';

function stand(name: string, body: string) {
  inPlayer('sh', '-c', `[ -e ${SCRIPTS}/${name}.fpp-tests ] || cp -p ${SCRIPTS}/${name} ${SCRIPTS}/${name}.fpp-tests
    echo ${Buffer.from(body).toString('base64')} | base64 -d > ${SCRIPTS}/${name}; chmod 755 ${SCRIPTS}/${name}`);
}

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  stand('fppd_restart', `#!/bin/sh\ntouch ${RESTARTED}\n`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `for s in git_pull fppd_restart; do [ -e ${SCRIPTS}/$s.fpp-tests ] && mv ${SCRIPTS}/$s.fpp-tests ${SCRIPTS}/$s; done
    rm -f ${RESTARTED} /home/fpp/media/tmp/fppd_restarted`);
  restoreSettings();
});

async function update(request: APIRequestContext, rc: number) {
  let out = '', log = '', restarted = false;
  let activity: any;
  await keepingFile(LOG, async () => {
    inPlayer('rm', '-f', LOG, RESTARTED);
    stand('git_pull', `#!/bin/bash
BINDIR=$(cd $(dirname $0) && pwd)
. \${BINDIR}/common
. \${BINDIR}/functions
startUpgradeLog "fpp-update" "fpp-tests"
exit ${rc}
`);
    out = await (await request.post('/manualUpdate.php?wrapped=1', { timeout: 90_000 })).text();
    log = inPlayer('cat', LOG);
    restarted = inPlayer('sh', '-c', `test -e ${RESTARTED} && echo yes || echo no`).trim() === 'yes';
    activity = await (await request.get('/api/system/updateActivity')).json();
  });
  return { out, log, restarted, activity };
}

test('an update that pulled but did not build is reported failed, with the reason logged and FPP restarted', async ({ request }) => {
  const { out, log, restarted, activity } = await update(request, 3);
  // At the start of a line, where MultiSync's upgrade job looks for it.
  expect(out).toMatch(/^Upgrade FAILED\.$/m);
  expect(out).not.toMatch(/Upgrade Complete|Rebuild Complete/);
  expect(log).toContain('ERROR: updates were pulled but the build failed (git_pull rc=3).');
  expect(restarted, 'FPP was left stopped').toBe(true);
  expect([activity.inProgress, activity.failed], JSON.stringify(activity)).toEqual([false, true]);
});

test('a rebuild with the update source out of reach is a rebuild, and says nothing was updated', async ({ request }) => {
  const { out, log, restarted, activity } = await update(request, 4);
  expect(out).toContain('===== Rebuild Complete =====');
  expect(out).toContain('no updates were pulled');
  expect(out).not.toMatch(/Upgrade Complete|FAILED/);
  expect(log).toContain('rebuilt the existing code only (git_pull rc=4)');
  expect(restarted).toBe(true);
  expect([activity.inProgress, activity.failed], JSON.stringify(activity)).toEqual([false, false]);
});

test('an update that could not pull leaves the running FPP alone', async ({ request }) => {
  const { out, log, restarted, activity } = await update(request, 1);
  expect(out).toMatch(/^Upgrade FAILED\. See above for details\.$/m);
  expect(log).toContain('ERROR: git_pull exited rc=1; not restarting FPP.');
  expect(restarted, 'FPP was restarted for nothing').toBe(false);
  expect([activity.inProgress, activity.failed], JSON.stringify(activity)).toEqual([false, true]);
});
