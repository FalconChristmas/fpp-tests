import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { FakeHttps } from './fake-https';
import { setSettingInFile, snapshotSettings } from './settings-file';

// An OS image from GitHub, on a player whose Upgrade Source is another FPP on
// the LAN: upgradeOS.php tries that FPP's uploads first and falls back to
// GitHub if the mirror can't give it the image.  Download-only, so nothing is
// applied (see upgrade-os-download.spec.ts); github.com is an HTTPS stand-in.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const UPLOAD = '/home/fpp/media/upload';
const IMAGE = 'fpp-tests-mirror.fppos';
const BODY = Buffer.from('FPPOS-MIRROR-' + 'y'.repeat(3000));
const GITHUB = `https://github.com/FalconChristmas/fpp/releases/download/fpp-tests/${IMAGE}`;
// Neither name is left to DNS: a resolver slow to say a name does not exist
// held each wget up, and the download, with the update lock, ran on past the
// test into the ones after it.  /etc/hosts gives the mirror an address that
// can't be connected to, so it fails at once, and the other name loopback.
const MIRROR = 'fpp-tests-mirror.invalid';
const NOWHERE = 'fpp-tests-nowhere.invalid';

let fake: FakeHttps;
let restore: () => void = () => {};
test.beforeAll(() => {
  fake = new FakeHttps(['github.com', NOWHERE], { [`/FalconChristmas/fpp/releases/download/fpp-tests/${IMAGE}`]: { b64: BODY.toString('base64') } });
  fake.start();
  // Marked as FakeHttps's own, so its stop() takes the line out.
  inPlayer('sh', '-c', `echo '255.255.255.255 ${MIRROR} # fpp-tests-fake-https' >> /etc/hosts`);
});
test.afterAll(() => fake.stop());
test.beforeEach(() => {
  restore = snapshotSettings();
  setSettingInFile('UpgradeSource', MIRROR);
});
test.afterEach(() => {
  restore();
  inPlayer('rm', '-f', `${UPLOAD}/${IMAGE}`);
});

async function download(request: any) {
  const r = await request.get(`/upgradeOS.php?os=${encodeURIComponent(GITHUB)}&downloadOnly=1&wrapped=1`, { timeout: 170_000 });
  return r.text() as Promise<string>;
}

test('a GitHub image is asked of the mirror first, and fetched from GitHub when the mirror fails', async ({ request }) => {
  const out = await download(request);
  expect(out).toContain(`Downloading from local FPP mirror ${MIRROR}...`);
  expect(out).toContain(`http://${MIRROR}/api/file/uploads/${IMAGE}`);
  expect(out).toContain('Mirror download failed, falling back to GitHub...');
  expect(out).toContain('Download complete...');
  expect(inPlayer('sh', '-c', `cat ${UPLOAD}/${IMAGE}`)).toBe(BODY.toString());
});

test('an image from anywhere but GitHub is not asked of the mirror', async ({ request }) => {
  const r = await request.get(`/upgradeOS.php?os=${encodeURIComponent(`https://${NOWHERE}/${IMAGE}`)}&downloadOnly=1&wrapped=1`, { timeout: 170_000 });
  const out = await r.text();
  expect(out).not.toContain(MIRROR);
});

// The mirror gets fewer tries than the 20 meant for a flaky GitHub download,
// so a mirror that is switched off does not hold the upgrade up before GitHub
// is asked.
test('a mirror that fails is not tried 20 times before GitHub', async ({ request }) => {
  const out = await download(request);
  const mirrorTries = (out.split('Mirror download failed')[0].match(/Running command: sudo wget/g) || []).length;
  expect(mirrorTries).toBeGreaterThan(0);
  expect(mirrorTries).toBeLessThan(20);
});
