import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The Kiosk and New Partition buttons on the settings pages open pages that
// print the SD script's output as it runs.  A stand-in for each script lets us
// check what the page prints and that it includes common.php, without changing
// the player's partitions or installing a desktop.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-settings-progress';
const SD = '/opt/fpp/SD';

test.beforeAll(() => {
  inPlayer('sh', '-c', `mkdir -p ${DIR}`);
  for (const script of ['FPP_Kiosk.sh', 'newpartition.sh']) {
    inPlayer('cp', `${SD}/${script}`, `${DIR}/${script}.orig`);
    putFile(`${SD}/${script}`, '#!/bin/sh\necho "fpp-tests: stubbed SD script"\n');
    inPlayer('chmod', '+x', `${SD}/${script}`);
  }
});
test.afterAll(() => {
  for (const script of ['FPP_Kiosk.sh', 'newpartition.sh']) {
    inPlayer('cp', `${DIR}/${script}.orig`, `${SD}/${script}`);
  }
  inPlayer('rm', '-rf', DIR);
});

test('the kiosk and new-partition pages print the command they would run', () => {
  for (const [page, script, rule] of [
    ['installKiosk.php', 'FPP_Kiosk.sh', '='],
    ['newpartitionsd.php', 'newpartition.sh', '-'],
  ]) {
    const out = inPlayer('sh', '-c', `cd /opt/fpp/www && php -d short_open_tag=1 ${page} 2>&1`);
    expect(out, page).toContain(`Command: sudo ${SD}/${script}`);
    expect(out, page).toContain(rule.repeat(40));
    expect(out, page).toContain('fpp-tests: stubbed SD script');
  }
});
