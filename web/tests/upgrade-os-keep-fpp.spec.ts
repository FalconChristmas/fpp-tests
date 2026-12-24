import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, putFile } from './settings-file';
import { keepingFile } from './privacy-helpers';

// About's "Keep /opt/fpp" choice for an OS upgrade reaches the upgrade script
// as a file, media/tmp/keepOptFPP.  It decides whether the installed FPP (a
// developer's own tree) survives, so it has to be there when asked for and
// gone when not, whatever an earlier upgrade that failed left behind.
//
// upgradeOS-part1.sh is a stand-in that notes whether the file is there and
// fails, so the page never goes on to reboot.  The page copies it out of
// /opt/fpp/SD, a link into the build tree other runs share, so that is swapped
// for a copy for the length of the test.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const SD = '/opt/fpp/SD';
const KEEP = `${MEDIA}/tmp/keepOptFPP`;
const PART1 = `${MEDIA}/tmp/upgradeOS-part1.sh`;
const RAN = '/tmp/fpp-tests-keep.ran';
const IMAGE = 'fpp-tests-keep.fppos';

test.beforeEach(() => {
  inPlayer('sh', '-c', `set -e; rm -f ${RAN}; mv ${SD} ${SD}.fpp-tests-orig; cp -aL ${SD}.fpp-tests-orig ${SD}
    printf '#!/bin/sh\\nif [ -e ${KEEP} ]; then echo keep; else echo replace; fi >> ${RAN}\\nexit 1\\n' > ${SD}/upgradeOS-part1.sh
    chmod 755 ${SD}/upgradeOS-part1.sh`);
  putFile(`${MEDIA}/upload/${IMAGE}`, 'fpp-tests image');
});
test.afterEach(() => {
  inPlayer('sh', '-c', `if [ -e ${SD}.fpp-tests-orig ]; then rm -rf ${SD} && mv ${SD}.fpp-tests-orig ${SD}; fi
    rm -f ${RAN} ${KEEP} ${PART1} ${MEDIA}/upload/${IMAGE}`);
});

test('an OS upgrade keeps /opt/fpp only when asked to, whatever a failed one left behind', async ({ request }) => {
  const LOG = `${MEDIA}/logs/fpp_system_upgrades.log`;
  await keepingFile(LOG, async () => {
    const upgrade = async (query: string) => {
      inPlayer('rm', '-f', RAN);
      const out = await (await request.post(`/upgradeOS.php?os=${IMAGE}${query}`, { timeout: 60_000 })).text();
      const ran = inPlayer('sh', '-c', `cat ${RAN} 2>/dev/null || true`).trim();
      return { out, ran };
    };
    // A script left by an earlier run must not be the one that is run.
    putFile(PART1, `#!/bin/sh\necho stale >> ${RAN}\nexit 1\n`);
    const kept = await upgrade('&wrapped=1&keepOptFPP=1');
    expect(kept.ran, kept.out).toBe('keep');
    expect(kept.out).toContain('FPP UPGRADE FAILED');
    expect(inPlayer('cat', LOG)).toContain('Running upgradeOS-part1.sh (keepOptFPP=1)');

    // It failed, so its file is still there.
    expect(inPlayer('sh', '-c', `test -e ${KEEP} && echo yes || echo no`).trim()).toBe('yes');
    const replaced = await upgrade('');
    expect(replaced.ran, 'the choice of the failed upgrade was used again').toBe('replace');
    // Opened as a page of its own, it says the player stays up.
    expect(replaced.out).toContain('FPP UPGRADE FAILED. The system will not reboot');
    expect(replaced.out).not.toContain('Rebooting');
  });
});
