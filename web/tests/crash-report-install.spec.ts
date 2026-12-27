import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, php } from './privacy-helpers';

// The last step of a crash report made by hand while fppd is down
// (www/api/controllers/crashes.php InstallManualCrashReport): into crashes/,
// the two newest kept; and when it cannot go there, said to have failed with
// nothing half-written left behind and no older report lost.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const DIR = '/tmp/fpp-tests-crash';
const sh = (script: string) => inPlayer('sh', '-c', script);
test.afterEach(() => sh(`rm -rf ${DIR}`));

const install = (cdir: string) => php(`require_once '/opt/fpp/www/api/controllers/crashes.php';
$old = array('${DIR}/crashes/two-manual.zip', '${DIR}/crashes/one-manual.zip');
echo "\\n", json_encode(InstallManualCrashReport('${DIR}/new.zip', '${cdir}', 'three-manual.zip', $old));`).trim().split('\n').pop();
const left = (d: string) => sh(`ls ${DIR}/${d} 2>/dev/null || true`).trim().split('\n').filter(Boolean);

test('a new report is installed with the newest other one, and a failed one costs nothing', () => {
  sh(`mkdir -p ${DIR}/crashes && cd ${DIR} && echo zip > new.zip && touch crashes/one-manual.zip crashes/two-manual.zip notadir`);
  expect(install(`${DIR}/notadir`)).toBe('false');
  expect(left('crashes')).toEqual(['one-manual.zip', 'two-manual.zip']);
  expect(left('')).not.toContain('new.zip');

  sh(`echo zip > ${DIR}/new.zip`);
  expect(install(`${DIR}/crashes`)).toBe('true');
  expect(left('crashes')).toEqual(['three-manual.zip', 'two-manual.zip']);
  expect(sh(`cat ${DIR}/crashes/three-manual.zip; stat -c %a ${DIR}/crashes/three-manual.zip`)).toBe('zip\n664\n');
});

test("the diagnostic report's preview names the plugins installed and the cape", async ({ request }) => {
  const CAPE = `${MEDIA}/tmp/cape-info.json`, PLUGIN = 'fpp-tests-preview';
  sh(`mkdir -p ${DIR} ${MEDIA}/tmp ${MEDIA}/plugins/${PLUGIN}; [ -e ${CAPE} ] && cp -a ${CAPE} ${DIR}/cape; echo '{"id": "FppTestsHat", "name": "fpp-tests hat"}' > ${CAPE}`);
  try {
    const got = JSON.stringify(await (await request.get('/api/errorReport/preview', { timeout: 60_000 })).json());
    expect(got).toContain(PLUGIN);
    expect(got).toContain('fpp-tests hat');
  } finally {
    sh(`rm -rf ${MEDIA}/plugins/${PLUGIN} ${CAPE}; [ ! -e ${DIR}/cape ] || cp -a ${DIR}/cape ${CAPE}`);
  }
});
