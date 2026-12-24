import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { writeFile, readFile } from './pw-helpers';

// CSP_regeneration_script.php, which the MultiSync page fetches after a change
// to the remotes, on a Mac: the web server runs as the user there, and a sudo
// with no terminal to ask for the password on fails.  The page is run with
// PHP's command line in a container called a Mac, with a sudo that only fails.

test.skip(!container, 'sets the platform inside the run-web.sh container');

const CSP_FILE = '/opt/fpp/etc/apache2.csp';
const OVERRIDES = '/home/fpp/media/config/csp_allowed_domains.json';
const PLATFORM = '/etc/fpp/platform';
// config.php calls a platform it doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
const BIN = '/tmp/fpp-tests-no-sudo';

test('a Mac regenerates the CSP without sudo', async () => {
  // Regression: 84a106bb3.  The page ran the generator as "sudo bash ...", so
  // on a Mac the policy was never regenerated and a new remote stayed blocked.
  const added = 'https://macos-csp.fpp-tests.invalid';
  const platform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`).trim();
  try {
    await keepingFile(CSP_FILE, () => keepingFile(OVERRIDES, async () => {
      const raw = readFile(OVERRIDES).trim();
      const overrides = raw ? JSON.parse(raw) : {};
      overrides['connect-src'] = [...(overrides['connect-src'] ?? []), added];
      writeFile(OVERRIDES, JSON.stringify(overrides));
      expect(readFile(CSP_FILE)).not.toContain(added);

      inPlayer('mkdir', '-p', BIN);
      writeFile(`${BIN}/sudo`, `#!/bin/sh\necho "$*" >> ${BIN}/asked\necho 'sudo: a terminal is required to read the password' >&2\nexit 1\n`);
      inPlayer('chmod', '755', `${BIN}/sudo`);
      inPlayer('sh', '-c', `printf Darwin > ${PLATFORM}; if [ -e ${MARKER} ]; then mv ${MARKER} ${ASIDE}; fi`);
      inPlayer('sh', '-c', `cd /opt/fpp/www && PATH=${BIN}:$PATH php -d short_open_tag=1 CSP_regeneration_script.php`);
      expect(readFile(CSP_FILE), `sudo was asked for: ${inPlayer('sh', '-c', `cat ${BIN}/asked 2>/dev/null || true`)}`)
        .toContain(added);
    }));
  } finally {
    inPlayer('sh', '-c', platform ? `printf '%s' '${platform}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
    inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi; rm -rf ${BIN}`);
  }
});
