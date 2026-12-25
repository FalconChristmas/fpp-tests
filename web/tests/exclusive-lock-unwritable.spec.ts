import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// OpenExclusiveLock() (www/common.php) with a lock file the web server's user
// may not write, such as one root made: it is opened read-only and still
// locks, so two writers can't mix; one that can't be opened at all is said to
// be unlocked.  (open-exclusive-lock.spec.ts has the rest.)  Run as another
// user, since root, which PHP is in this container, opens any file.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-lock-unwritable', LOCK = `${DIR}/root.lock`;

test.beforeEach(() => {
  inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir -m 755 ${DIR} && : > ${LOCK} && chmod 644 ${LOCK}`);
  putFile(`${DIR}/lock.php`, "<?php\n$skipJSsettings = 1;\nchdir('/opt/fpp/www');\nrequire_once 'config.php';\nrequire_once 'common.php';\n" +
    `$l = OpenExclusiveLock('${LOCK}', 0.3);\necho "\\ngot=", $l === false ? 'none' : 'lock', "\\n";\nReleaseExclusiveLock($l);\n`);
});
test.afterEach(() => { inPlayer('rm', '-rf', DIR); });

const asNobody = 'setpriv --reuid=65534 --regid=65534 --clear-groups';
const got = (before = '') => inPlayer('sh', '-c', `${before} ${asNobody} php ${DIR}/lock.php 2>&1`).match(/got=(\w+)/)?.[1];

test('a lock file root made is still a lock for the web server\'s user, and an unreadable one is none', () => {
  expect(inPlayer('sh', '-c', `${asNobody} test -w ${LOCK} && echo yes || echo no`).trim(), 'the control: it can be written').toBe('no');
  expect(got(), 'a free lock was not taken').toBe('lock');
  // Held by someone else for as long as PHP runs (flock(1) runs PHP itself).
  expect(got(`flock -x ${LOCK}`), 'a held lock was taken').toBe('none');
  inPlayer('chmod', '600', LOCK);
  expect(got()).toBe('none');
});
