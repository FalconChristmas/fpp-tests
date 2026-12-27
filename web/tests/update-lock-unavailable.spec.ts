import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The lock that keeps two updates apart (common/updateLock.inc.php) must
// never be what stops one: a player whose lock file cannot be opened (left
// broken by a bad card, say) still updates.  The script the page runs is
// replaced by one that only prints; the real one rebuilds FPP.

test.skip(!container, 'breaks the update lock inside the run-web.sh container');

const LOCK = '/home/fpp/media/tmp/fpp-update.lock';
const SCRIPT = '/opt/fpp/scripts/git_checkout_version';

test('a player whose update lock cannot be opened can still be updated', async ({ request }) => {
  inPlayer('sh', '-c', `set -e; cp -p ${SCRIPT} ${SCRIPT}.fpp-tests
    printf '#!/bin/sh\\necho "fpp-tests: switching to $1"\\n' > ${SCRIPT}
    rm -rf ${LOCK}; mkdir -p ${LOCK}`);
  try {
    const r = await request.post('/gitCheckoutVersion.php?wrapped=1&version=fpp-tests', { timeout: 30_000 });
    const out = await r.text();
    expect(r.status(), out).toBe(200);
    expect(out).toContain('fpp-tests: switching to fpp-tests');
    expect(out).toContain('Switch complete');
  } finally {
    inPlayer('sh', '-c', `rm -rf ${LOCK}; mv ${SCRIPT}.fpp-tests ${SCRIPT}`);
  }
});
