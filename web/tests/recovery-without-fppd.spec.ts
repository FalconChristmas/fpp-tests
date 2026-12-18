import { test, expect } from './fixtures';
import { newTarget, RecoveryTarget, targetAvailable } from './recovery-target';

// The web UI is how a user gets a player out of a broken state, so what they
// need for that must work without fppd: change settings and config files,
// upload a file, read the logs, back up the configuration, uninstall a plugin,
// and get the pages up to do it.  Pages and routes that show or drive fppd
// must still answer, saying it is not running, rather than hang the browser.
//
// Each test stops, freezes or crashes the fppd of a player kept for it
// (recovery-target.ts), which the suite's own player cannot survive: a second
// real player next to run-web.sh's, or a real device over ssh with
// FPP_TESTS_DEVICE (scripts/web-recovery-on-device.sh), whose settings, files
// and fppd are put back afterwards.  Requests go through the player's own
// Apache, from inside it, as the browser's would.

test.skip(!targetAvailable(), 'needs run-web.sh\'s player, or a device (FPP_TESTS_DEVICE)');

// How long what the user waits on may take.  Generous for a loaded CI machine;
// a page that waits on a dead fppd with no limit waits many minutes.
type Limits = { page: number; live: number; command: number; uninstall: number };
// fppd stopped: nothing is listening, so everything answers at once.
const STOPPED: Limits = { page: 15, live: 10, command: 10, uninstall: 15 };
// fppd wedged: it accepts and never answers, so what asks it waits out a
// limit -- Apache's 10s for /fppd/, FppdCommand()'s 30s for a command, and
// the plugin unload's 30s (fpp d8acd55b8).  Before it, the first two were 20
// minutes and many minutes.
const WEDGED: Limits = { page: 15, live: 20, command: 40, uninstall: 40 };

type Answer = { status: number; seconds: number; body: string };

function call(peer: RecoveryTarget, method: string, path: string, body?: string, maxTime = 90): Answer {
  if (body !== undefined) peer.writeFile('/tmp/fpp-tests-body', body);
  const data = body !== undefined ? '--data-binary @/tmp/fpp-tests-body ' : '';
  const out = peer.sh(`curl -s -o /tmp/fpp-tests-out -w '%{http_code} %{time_total}' --max-time ${maxTime} ` +
    `-X ${method} ${data}'http://127.0.0.1${path}' || true; echo; cat /tmp/fpp-tests-out 2>/dev/null; rm -f /tmp/fpp-tests-out`);
  const nl = out.indexOf('\n');
  const [code, secs] = out.slice(0, nl).trim().split(' ');
  return { status: Number(code), seconds: Number(secs), body: out.slice(nl + 1) };
}

function fppdAnswers(peer: RecoveryTarget): boolean {
  return peer.sh("curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:32322/fppd/status || true").trim() === '200';
}

const PLUGIN = 'fpp-tests-recovery-plugin';

// A plugin directory as an install leaves one: a script plugin that does nothing.
function putPlugin(peer: RecoveryTarget, name: string) {
  peer.sh(`d=/home/fpp/media/plugins/${name}; rm -rf $d && mkdir -p $d && ` +
    `printf '{"name":"%s","repoName":"%s","author":"fpp-tests","versions":[]}' ${name} ${name} > $d/pluginInfo.json`);
}

// Everything the recovery needs, with fppd in whatever state the caller left it.
function expectRecoverable(peer: RecoveryTarget, limits: Limits) {
  const slow: string[] = [];
  const timed = (what: string, a: Answer, limit = limits.page) => {
    if (!(a.seconds < limit)) slow.push(`${what}: ${a.seconds}s (status ${a.status})`);
    return a;
  };

  // The pages a user would open to fix things.
  // pixeloverlaymodels.php: a model fppd cannot load is a reason it does not
  // run (fpp ed8ad107e: the page asked fppd for the model names while it was
  // built, which held it until Apache gave up on a wedged fppd).
  // channeloutputs.php: an output config is a reason too (fpp 09e3ac2a3: the
  // Other tabs asked fppd for the models the same way, and for the GPIO pins
  // straight from its port, past Apache's limits, for up to 900 s).
  for (const page of ['/index.php', '/settings.php', '/plugins.php', '/filemanager.php', '/backup.php', '/about.php',
    '/pixeloverlaymodels.php', '/channeloutputs.php']) {
    const a = timed(page, call(peer, 'GET', page));
    expect.soft(a.status, page).toBe(200);
    expect.soft(a.body, `${page} has a PHP error`).not.toMatch(/(Fatal|Parse) error/);
    expect.soft(a.body, `${page} went to the setup wizard`).not.toContain('initialSetup.php?redirect=');
  }

  // The scheduler's previews, which the scheduler page loads into a dialog
  // (fpp 074e6a0bd: they read fppd's port with no limit, 900 s on a wedged
  // fppd; with fppd stopped the table view said the scheduler was disabled,
  // then stopped at count() on the missing schedule).  It says it needs fppd.
  for (const part of ['/schedulePreview.php', '/scheduleCalendar.php']) {
    const a = timed(part, call(peer, 'GET', part));
    expect.soft(a.status, part).toBe(200);
    expect.soft(a.body, `${part} has a PHP error`).not.toMatch(/(Fatal|Parse) error|Uncaught/);
  }
  expect.soft(call(peer, 'GET', '/schedulePreview.php').body, 'the preview does not say why it is empty')
    .toContain('needs fppd');

  // A setting, through the API the settings pages use.
  const value = `fpp-tests recovery ${Date.now()}`;
  const put = timed('PUT setting', call(peer, 'PUT', '/api/settings/HostDescription', value));
  expect.soft(put.status, 'PUT setting').toBe(200);
  expect.soft(peer.sh("grep '^HostDescription' /home/fpp/media/settings || true"), 'the setting was not saved').toContain(value);

  // A config file, written, read back and removed.
  const cfg = '/api/configfile/fpp-tests-recovery.json';
  expect.soft(timed('POST config file', call(peer, 'POST', cfg, '{"fppTests":1}')).status, 'POST config file').toBe(200);
  const got = timed('GET config file', call(peer, 'GET', cfg));
  expect.soft(got.body, 'config file read back').toContain('"fppTests":1');
  expect.soft(timed('DELETE config file', call(peer, 'DELETE', cfg)).status, 'DELETE config file').toBe(200);

  // An upload, and the file listing that shows it.
  const up = timed('upload', call(peer, 'POST', '/api/file/Uploads/fpp-tests-recovery.txt', 'fpp-tests\n'));
  expect.soft(up.status, 'upload').toBe(200);
  expect.soft(peer.sh('cat /home/fpp/media/upload/fpp-tests-recovery.txt || true'), 'the upload was not written').toBe('fpp-tests\n');
  const list = timed('file list', call(peer, 'GET', '/api/files/uploads'));
  expect.soft(list.body, 'file list').toContain('fpp-tests-recovery.txt');
  peer.sh('rm -f /home/fpp/media/upload/fpp-tests-recovery.txt');

  // The logs, where the user finds out what is wrong.
  const log = timed('read fppd.log', call(peer, 'GET', '/api/file/Logs/fppd.log'));
  expect.soft(log.status, 'read fppd.log').toBe(200);
  expect.soft(log.body.length, 'fppd.log is empty').toBeGreaterThan(0);

  // A configuration backup.
  // By name, not by count: a player that keeps its 60 newest prunes an old
  // one as this one is written.
  const listBackups = () => peer.sh('ls -1 /home/fpp/media/config/backups 2>/dev/null || true').split('\n').filter(Boolean);
  const before = new Set(listBackups());
  expect.soft(timed('backup', call(peer, 'POST', '/api/backups/configuration', '')).status, 'backup').toBe(200);
  expect.soft(listBackups().filter((f) => !before.has(f)), 'no backup was written').toHaveLength(1);

  // A plugin uninstall: what gets a player whose fppd a plugin crashes going again.
  putPlugin(peer, PLUGIN);
  expect.soft(timed('uninstall plugin', call(peer, 'DELETE', `/api/plugin/${PLUGIN}`), limits.uninstall).status, 'uninstall plugin').toBe(200);
  expect.soft(peer.sh(`test -e /home/fpp/media/plugins/${PLUGIN} && echo there || echo gone`).trim(),
    'the plugin was not removed').toBe('gone');

  // What shows fppd's state answers, and promptly.
  const status = timed('system status', call(peer, 'GET', '/api/system/status'), limits.live);
  expect.soft(status.status, 'system status').toBe(200);
  // What drives fppd answers too, whatever it answers: it must not hang.
  timed('fppd status (proxied)', call(peer, 'GET', '/api/fppd/status'), limits.live);
  timed('stop playlists', call(peer, 'POST', '/api/playlists/stop'), limits.command);

  expect.soft(slow, 'took too long without a working fppd').toEqual([]);
}

test('without fppd running, the UI still does what a recovery needs', async () => {
  test.setTimeout(600_000);
  const peer = newTarget('nofppd');
  try {
    peer.stopFppd();
    // The control: fppd really is gone.
    expect(fppdAnswers(peer), 'fppd still answers').toBe(false);
    expectRecoverable(peer, STOPPED);
    const status = JSON.parse(call(peer, 'GET', '/api/system/status').body);
    expect(String(status.fppd ?? status.status_name), 'status does not say fppd is down').toMatch(/not running|stopped/i);
  } finally {
    const verdict = peer.finish();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});

test('with fppd wedged, the UI still does what a recovery needs', async () => {
  // Regression: fpp d8acd55b8 ("a wedged fppd no longer holds the web UI for
  // 20 minutes"): /api/fppd/status and /api/playlists/stop did not answer in
  // 90s, and an uninstall took 30s.
  test.setTimeout(600_000);
  const peer = newTarget('wedged');
  try {
    // A deadlocked fppd: its port still accepts, and nothing ever answers.
    peer.freezeFppd();
    expect(fppdAnswers(peer), 'fppd still answers').toBe(false);
    expectRecoverable(peer, WEDGED);
  } finally {
    const verdict = peer.finish();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});

test('a plugin that crashes fppd at startup can be uninstalled from the UI, and fppd then starts', async () => {
  test.setTimeout(600_000);
  const peer = newTarget('crashplugin');
  const name = 'fpp-tests-crasher';
  const dir = `/home/fpp/media/plugins/${name}`;
  try {
    // A C++ plugin (its callbacks script lists "c++") whose library crashes as
    // fppd loads it, as a plugin built against another FPP's headers can.
    peer.writeFile(`${dir}/callbacks`, '#!/bin/sh\ncase "$1" in -l|--list) echo "c++";; esac\n');
    peer.writeFile(`${dir}/pluginInfo.json`, JSON.stringify({ name, repoName: name, author: 'fpp-tests', versions: [] }));
    peer.writeFile('/tmp/fpp-tests-crasher.c',
      '__attribute__((constructor)) static void crash(void) { *(volatile int *)0 = 1; }\n');
    peer.sh(`chmod 755 ${dir}/callbacks && gcc -shared -fPIC -o ${dir}/lib${name}.so /tmp/fpp-tests-crasher.c`);

    // fppd is restarted, as after the plugin's install, and dies at once --
    // every time, as systemd would find it.
    peer.stopFppd();
    for (let i = 0; i < 2; i++) {
      expect(peer.startFppd(120), 'fppd did not crash on the plugin').toMatch(/^exited /);
    }
    peer.stopFppd();
    expect(fppdAnswers(peer)).toBe(false);

    const del = call(peer, 'DELETE', `/api/plugin/${name}`);
    expect(del.status, del.body).toBe(200);
    expect(del.seconds, 'the uninstall took too long').toBeLessThan(STOPPED.uninstall);
    expect(peer.sh(`test -e ${dir} && echo there || echo gone`).trim(), 'the plugin was not removed').toBe('gone');

    // With it gone, fppd starts and stays up.
    expect(peer.startFppd(120)).toBe('running');
    expect(fppdAnswers(peer)).toBe(true);
  } finally {
    const verdict = peer.finish();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});

test.describe('the overlay models page without fppd', () => {
  // What asks fppd while it is down answers 503 through Apache, as it should.
  test.use({ allowFailedRequests: [/ (\/proxy\/[^/]+)?\/api\/(overlays|fppd|models|commands?|gpio|player)\b\S* 50\d$/] });

  test('shows the models as saved, and saves them for fppd to load', async ({ page }) => {
    // Regression: fpp ed8ad107e.  The page took its models from fppd only, so
    // with fppd down it showed none and refused to save: the one page to fix a
    // model that stops fppd starting could not.  Now it reads and writes
    // config/model-overlays.json, which fppd loads when it starts.
    test.setTimeout(600_000);
    const peer = newTarget('nofppd-models');
    const FILE = '/home/fpp/media/config/model-overlays.json';
    try {
      const saved = {
        autoCreate: false,
        models: [{
          Name: 'fpp-tests-recovery-model', Type: 'Channel', StartChannel: 1, ChannelCount: 30,
          ChannelCountPerNode: 3, Orientation: 'horizontal', StartCorner: 'TL', StringCount: 1, StrandsPerString: 1,
        }],
      };
      peer.writeFile(FILE, JSON.stringify(saved, null, 2));
      peer.stopFppd();
      expect(fppdAnswers(peer), 'fppd still answers').toBe(false);

      await page.goto(`${peer.pagePrefix()}/pixeloverlaymodels.php`);
      await expect(page.locator('#modelsFromFileNote'), 'the page does not say fppd is down').toBeVisible({ timeout: 30_000 });
      const row = page.locator('#channelMemMaps tbody tr').filter({ has: page.locator('input.blk') });
      await expect(row).toHaveCount(1);
      await expect(row.locator('input.blk')).toHaveValue('fpp-tests-recovery-model');
      await expect(page.locator('#AutoCreatePixelOverlays'), 'the saved autoCreate').not.toBeChecked();

      // The fix a user makes: the model's start channel.
      await row.locator('input.start').fill('101');
      await page.locator("input[type=button][value='Save']").click();
      await expect(page.getByText('Pixel Overlay Models saved.')).toBeVisible({ timeout: 20_000 });
      const after = JSON.parse(peer.sh(`cat ${FILE}`));
      expect(after.models.map((m: any) => [m.Name, m.StartChannel])).toEqual([['fpp-tests-recovery-model', 101]]);
      expect(after.autoCreate).toBe(false);

      // The receiving end: fppd starts with the model as saved.
      expect(peer.startFppd(120)).toBe('running');
      const live = peer.get('/api/overlays/models').filter((m: any) => m.Name === 'fpp-tests-recovery-model');
      expect(live.map((m: any) => m.StartChannel)).toEqual([101]);
    } finally {
      const verdict = peer.finish();
      expect.soft(verdict.ok, verdict.detail).toBe(true);
    }
  });
});
