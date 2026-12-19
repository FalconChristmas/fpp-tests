import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// file_cache() (www/common.php) lets one request compute a value while the
// others wait on a lock file, and removes the lock file when done.  Before
// fpp 17ef2aeb6 ("fix(www): no unlink warning when a cache lock file is
// already gone") a waiter that then took the lock removed it again, after
// the first had already removed it, and PHP logged "unlink(..._recalc): No
// such file or directory" to the Apache error log (seen in a Pi 5
// diagnostic report).  Two PHP processes stand in for the two requests: the
// first computes for two seconds, the second starts half a second later and
// waits on the lock.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-file-cache-race';

test('a second waiter on a cache lock logs no unlink warning', () => {
  const php = (who: string) => `php -d display_errors=stderr -d error_reporting=E_ALL -r `
    + `'require "common.php"; $v = file_cache("race", function () { sleep(2); return "v"; }, 90, 10, "${DIR}"); echo "\\n${who}=$v\\n";'`;
  const out = inPlayer('sh', '-c', `rm -rf ${DIR} && mkdir ${DIR} && cd /opt/fpp/www && `
    + `{ ${php('a')} > ${DIR}/a.out 2>&1 & sleep 0.5; ${php('b')} > ${DIR}/b.out 2>&1; wait; }; `
    + `cat ${DIR}/a.out ${DIR}/b.out; rm -rf ${DIR}`);
  // The control: both got the value.
  expect(out).toContain('a=v');
  expect(out).toContain('b=v');
  const warnings = out.split('\n').filter((l) => l.includes('unlink('));
  expect(warnings, 'the second waiter warned about a lock file already gone').toEqual([]);
});
