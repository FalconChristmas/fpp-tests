import { test, expect } from './fixtures';
import { container } from './container';
import { SecondPlayer } from './second-player';

// The web UI is how a user gets a player out of a broken state, so what they
// need for that must work without fppd: change settings and config files,
// upload a file, read the logs, back up the configuration, uninstall a plugin,
// and get the pages up to do it.  Pages and routes that show or drive fppd
// must still answer, saying it is not running, rather than hang the browser.
//
// Each test runs a second real player (second-player.ts) whose fppd it stops,
// freezes or crashes, which the suite's own player cannot survive: web_serve.py
// keeps that one's UI serving with FPP_TESTS_FPPD_MAY_EXIT, and
// scripts/fppd_respawn.py stands in for systemd, starting fppd again as the
// harness first did.  Requests go through the player's own Apache, from inside
// it, as the browser's would.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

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

function call(peer: SecondPlayer, method: string, path: string, body?: string, maxTime = 90): Answer {
  if (body !== undefined) peer.writeFile('/tmp/fpp-tests-body', body);
  const data = body !== undefined ? '--data-binary @/tmp/fpp-tests-body ' : '';
  const out = peer.sh(`curl -s -o /tmp/fpp-tests-out -w '%{http_code} %{time_total}' --max-time ${maxTime} ` +
    `-X ${method} ${data}'http://127.0.0.1${path}' || true; echo; cat /tmp/fpp-tests-out 2>/dev/null; rm -f /tmp/fpp-tests-out`);
  const nl = out.indexOf('\n');
  const [code, secs] = out.slice(0, nl).trim().split(' ');
  return { status: Number(code), seconds: Number(secs), body: out.slice(nl + 1) };
}

function respawn(peer: SecondPlayer, ...args: string[]): string {
  return peer.sh(`python3 /tests/scripts/fppd_respawn.py ${args.join(' ')}`).trim();
}

function fppdAnswers(peer: SecondPlayer): boolean {
  return peer.sh("curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:32322/fppd/status || true").trim() === '200';
}

const PLUGIN = 'fpp-tests-recovery-plugin';

// A plugin directory as an install leaves one: a script plugin that does nothing.
function putPlugin(peer: SecondPlayer, name: string) {
  peer.sh(`d=/home/fpp/media/plugins/${name}; rm -rf $d && mkdir -p $d && ` +
    `printf '{"name":"%s","repoName":"%s","author":"fpp-tests","versions":[]}' ${name} ${name} > $d/pluginInfo.json`);
}

// Everything the recovery needs, with fppd in whatever state the caller left it.
function expectRecoverable(peer: SecondPlayer, limits: Limits) {
  const slow: string[] = [];
  const timed = (what: string, a: Answer, limit = limits.page) => {
    if (!(a.seconds < limit)) slow.push(`${what}: ${a.seconds}s (status ${a.status})`);
    return a;
  };

  // The pages a user would open to fix things.
  for (const page of ['/index.php', '/settings.php', '/plugins.php', '/filemanager.php', '/backup.php', '/about.php']) {
    const a = timed(page, call(peer, 'GET', page));
    expect.soft(a.status, page).toBe(200);
    expect.soft(a.body, `${page} has a PHP error`).not.toMatch(/(Fatal|Parse) error/);
  }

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
  const before = peer.sh('ls /home/fpp/media/config/backups 2>/dev/null | wc -l').trim();
  expect.soft(timed('backup', call(peer, 'POST', '/api/backups/configuration', '')).status, 'backup').toBe(200);
  expect.soft(peer.sh('ls /home/fpp/media/config/backups 2>/dev/null | wc -l').trim(), 'no backup was written').not.toBe(before);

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
  const peer = new SecondPlayer('nofppd').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  try {
    respawn(peer, 'save');
    respawn(peer, 'stop');
    // The control: fppd really is gone.
    expect(fppdAnswers(peer), 'fppd still answers').toBe(false);
    expectRecoverable(peer, STOPPED);
    const status = JSON.parse(call(peer, 'GET', '/api/system/status').body);
    expect(String(status.fppd ?? status.status_name), 'status does not say fppd is down').toMatch(/not running|stopped/i);
  } finally {
    const verdict = peer.stop();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});

test('with fppd wedged, the UI still does what a recovery needs', async () => {
  // Regression: fpp d8acd55b8 ("a wedged fppd no longer holds the web UI for
  // 20 minutes"): /api/fppd/status and /api/playlists/stop did not answer in
  // 90s, and an uninstall took 30s.
  test.setTimeout(600_000);
  const peer = new SecondPlayer('wedged').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  try {
    // A deadlocked fppd: its port still accepts, and nothing ever answers.
    peer.sh('kill -STOP $(pgrep -o -x fppd)');
    expect(fppdAnswers(peer), 'fppd still answers').toBe(false);
    expectRecoverable(peer, WEDGED);
  } finally {
    peer.sh('kill -CONT $(pgrep -o -x fppd) || true');
    const verdict = peer.stop();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});

test('a plugin that crashes fppd at startup can be uninstalled from the UI, and fppd then starts', async () => {
  test.setTimeout(600_000);
  const peer = new SecondPlayer('crashplugin').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  const name = 'fpp-tests-crasher';
  const dir = `/home/fpp/media/plugins/${name}`;
  try {
    respawn(peer, 'save');
    // A C++ plugin (its callbacks script lists "c++") whose library crashes as
    // fppd loads it, as a plugin built against another FPP's headers can.
    peer.writeFile(`${dir}/callbacks`, '#!/bin/sh\ncase "$1" in -l|--list) echo "c++";; esac\n');
    peer.writeFile(`${dir}/pluginInfo.json`, JSON.stringify({ name, repoName: name, author: 'fpp-tests', versions: [] }));
    peer.writeFile('/tmp/fpp-tests-crasher.c',
      '__attribute__((constructor)) static void crash(void) { *(volatile int *)0 = 1; }\n');
    peer.sh(`chmod 755 ${dir}/callbacks && gcc -shared -fPIC -o ${dir}/lib${name}.so /tmp/fpp-tests-crasher.c`);

    // fppd is restarted, as after the plugin's install, and dies at once --
    // every time, as systemd would find it.
    respawn(peer, 'stop');
    for (let i = 0; i < 2; i++) {
      expect(respawn(peer, 'start', '120'), 'fppd did not crash on the plugin').toMatch(/^exited /);
    }
    expect(fppdAnswers(peer)).toBe(false);

    const del = call(peer, 'DELETE', `/api/plugin/${name}`);
    expect(del.status, del.body).toBe(200);
    expect(del.seconds, 'the uninstall took too long').toBeLessThan(STOPPED.uninstall);
    expect(peer.sh(`test -e ${dir} && echo there || echo gone`).trim(), 'the plugin was not removed').toBe('gone');

    // With it gone, fppd starts and stays up.
    expect(respawn(peer, 'start', '120')).toBe('running');
    expect(fppdAnswers(peer)).toBe(true);
  } finally {
    const verdict = peer.stop();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});
