import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// OpenExclusiveLock() (www/common.php), from fpp 54749621f ("feat(www):
// OpenExclusiveLock(), a bounded exclusive flock helper"): the lock the
// PipeWire config writers (FPP #3268) and system.php take.  It waits at most
// its timeout for a lock someone else holds and then returns false, so a
// stuck holder can't hang a web request; a free lock is taken at once; a
// missing folder is made, owned like its parent; a new lock file is
// group-writable.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-exclusive-lock';

const php = (code: string) => `cd /opt/fpp/www && php -d display_errors=stderr -d error_reporting=E_ALL -r '${code}'`;

test('a held lock is waited for at most the timeout, a free one taken at once', () => {
  const lockFile = `${DIR}/held.lock`;
  const out = inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir ${DIR} && `
    // The holder keeps the lock for 4 s with flock(1).
    + `{ flock -x ${lockFile} sleep 4 & sleep 0.5; `
    + php(`require "common.php"; $t = microtime(true); $l = OpenExclusiveLock("${lockFile}", 1); `
      + `printf("\\nheld=%s after=%.1f\\n", $l === false ? "false" : "lock", microtime(true) - $t);`)
    + `; wait; ` + php(`require "common.php"; $t = microtime(true); $l = OpenExclusiveLock("${lockFile}", 1); `
      + `printf("\\nfree=%s after=%.1f\\n", $l === false ? "false" : "lock", microtime(true) - $t); ReleaseExclusiveLock($l);`)
    + `; }; rm -rf ${DIR}`);
  const held = out.match(/held=(\w+) after=([\d.]+)/);
  const free = out.match(/free=(\w+) after=([\d.]+)/);
  expect(held, out).not.toBeNull();
  expect(free, out).not.toBeNull();
  expect(held![1], 'a held lock was taken').toBe('false');
  expect(Number(held![2]), 'it did not wait about the timeout').toBeGreaterThanOrEqual(0.9);
  expect(Number(held![2]), 'it waited past the timeout').toBeLessThan(3);
  expect(free![1], 'a free lock was not taken').toBe('lock');
  expect(Number(free![2])).toBeLessThan(0.5);
});

test('a missing folder is made and a new lock file is group-writable', () => {
  const out = inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir ${DIR} && chown 1000:1000 ${DIR} && `
    + php(`require "common.php"; $l = OpenExclusiveLock("${DIR}/a/b/new.lock"); echo "\\ngot=", $l === false ? "false" : "lock", "\\n"; ReleaseExclusiveLock($l);`)
    + ` && stat -c 'mode=%a owner=%u:%g %n' ${DIR}/a ${DIR}/a/b ${DIR}/a/b/new.lock; rm -rf ${DIR}`);
  expect(out).toContain('got=lock');
  expect(out, 'the folders are not owned like their parent').toContain(`owner=1000:1000 ${DIR}/a\n`);
  expect(out).toContain(`owner=1000:1000 ${DIR}/a/b\n`);
  expect(out, 'the new lock file is not group-writable').toMatch(new RegExp(`mode=664 [^\\n]* ${DIR}/a/b/new.lock`));
});
