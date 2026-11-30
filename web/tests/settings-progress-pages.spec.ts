import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The Kiosk and New Partition buttons on the settings pages open pages that
// print the SD script's output as it runs: the script installs a desktop or
// repartitions the card, so neither may run here. The page runs from the
// command line with a stand-in `sudo` first on PATH, which prints what it was
// asked to run instead of running it. Nothing under /opt/fpp/SD is touched:
// that directory is linked from the build tree every run of the commit shares.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-settings-progress';
const SD = '/opt/fpp/SD';

test.beforeAll(() => {
  inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir -p ${DIR}/bin`);
  putFile(`${DIR}/bin/sudo`, '#!/bin/sh\necho "fpp-tests sudo: $*"\n');
  inPlayer('chmod', '+x', `${DIR}/bin/sudo`);
});
test.afterAll(() => inPlayer('rm', '-rf', DIR));

test('the kiosk and new-partition pages run their SD script through sudo', () => {
  for (const [page, script, rule] of [
    ['installKiosk.php', 'FPP_Kiosk.sh', '='],
    ['newpartitionsd.php', 'newpartition.sh', '-'],
  ]) {
    // The script the page names has to be one the tree ships.
    expect(inPlayer('sh', '-c', `test -x ${SD}/${script} && echo ok || echo missing`).trim(), script).toBe('ok');
    const out = inPlayer('sh', '-c', `cd /opt/fpp/www && PATH=${DIR}/bin:$PATH php -d short_open_tag=1 ${page} 2>&1`);
    expect(out, page).toContain(`Command: sudo ${SD}/${script} 2>&1`);
    expect(out, page).toContain(rule.repeat(40));
    // What sudo was handed is the script itself, with no arguments.
    expect(out.split('\n').filter((l) => l.startsWith('fpp-tests sudo:')), page).toEqual([`fpp-tests sudo: ${SD}/${script}`]);
  }
});
