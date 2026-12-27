import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA } from './settings-file';

// Rebuild FPP (rebuildfpp.php) on a player with systemd, which this
// container is not: fppd has to be stopped as a service, or systemd starts
// it again in the middle of the build.  The scripts and systemctl are
// stand-ins that record their order; the fppd this suite uses is not touched.

test.skip(!container, 'stands in for the build scripts inside the run-web.sh container');

const LOG = '/tmp/fpp-tests-rebuild-order.log';
const MARK = '/etc/fpp/container';
const SCRIPTS = ['fppd_stop', 'fpp_build', 'fppd_start'].map((s) => `/opt/fpp/scripts/${s}`);
const sh = (s: string) => inPlayer('sh', '-c', s);

test('a rebuild on a player stops the fppd service before it builds, and starts fppd after', async ({ request }) => {
  const FLAG = `${MEDIA}/tmp/fppd_restarted`;
  const hadFlag = sh(`ls ${FLAG} 2>/dev/null || true`) !== '';
  const run = async (query: string) => {
    sh(`rm -f ${LOG}`);
    const r = await request.post(`/rebuildfpp.php${query}`, { timeout: 60_000 });
    return { body: await r.text(), order: sh(`cat ${LOG}`).trim().split('\n') };
  };
  expect(sh('ls /usr/local/bin/systemctl 2>/dev/null || true'), 'already in the player').toBe('');
  try {
    for (const s of SCRIPTS) sh(`cp -p ${s} ${s}.fpp-tests && printf '#!/bin/sh\\necho %s >> ${LOG}\\necho output of %s\\n' ${s.split('/').pop()} ${s.split('/').pop()} > ${s}`);
    sh(`printf '#!/bin/sh\\necho "systemctl $*" >> ${LOG}\\n' > /usr/local/bin/systemctl; chmod 755 /usr/local/bin/systemctl`);
    expect((await run('')).order, 'the control: in a container there is no service').toEqual(['fppd_stop', 'fpp_build', 'fppd_start']);

    sh(`mv ${MARK} ${MARK}.fpp-tests`);
    const player = await run('?wrapped=1');
    expect(player.order).toEqual(['systemctl stop fppd', 'fpp_build', 'fppd_start']);
    expect(player.body).toContain('output of fpp_build');
    expect(player.body).toContain('Rebuild Complete.');
    // Inside a window there is no page of its own around it.
    expect(player.body).not.toMatch(/<html|<\/body|<pre/);
  } finally {
    sh(`[ ! -e ${MARK}.fpp-tests ] || mv ${MARK}.fpp-tests ${MARK}
      for s in ${SCRIPTS.join(' ')}; do [ ! -e $s.fpp-tests ] || mv -f $s.fpp-tests $s; done
      rm -f /usr/local/bin/systemctl ${LOG}${hadFlag ? '' : ` ${FLAG}`}`);
  }
});
