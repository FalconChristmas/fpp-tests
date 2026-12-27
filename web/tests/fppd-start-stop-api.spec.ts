import { test, expect } from './fixtures';
import { container } from './container';
import { SecondPlayer } from './second-player';

// Stop, Start and Restart FPPD as the player carries them out
// (www/api/controllers/system.php): the pages' buttons, and a MultiSync
// remote's.  The other specs answer these requests themselves or ask for the
// quick restart, because the suite's own fppd has to keep running; here a
// second player's fppd really is stopped and started.
//
// Two kinds of player: a device, where systemd runs fppd (systemctl is a
// stand-in that starts and stops it as the unit does), and FPP's Docker
// container, which has no systemd and runs scripts/fppd_start and fppd_stop
// (/etc/fpp/container says which it is; the web image has it).

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');
test.describe.configure({ mode: 'serial' });

const MEDIA = '/home/fpp/media';
const HOOKS = '/tmp/fpp-tests-hooks';
let peer: SecondPlayer;

// Not one that has exited and is only waiting for web_serve.py to notice.
const pid = () => peer.sh("ps -C fppd -o pid=,stat= | awk '$2 !~ /^Z/ { print $1 }'").trim();
const post = (what: string) => JSON.parse(peer.sh(`curl -s --max-time 90 -X POST http://127.0.0.1/api/system/fppd/${what}`));
const status = () => peer.sh("curl -s --max-time 3 http://127.0.0.1:32322/fppd/status || true");
async function answering() {
  await expect.poll(() => status().includes('"status_name"'), { timeout: 60_000, message: 'fppd does not answer' }).toBe(true);
}

test.beforeAll(() => {
  test.setTimeout(240_000);
  peer = new SecondPlayer('startstop').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  peer.sh('python3 /tests/scripts/fppd_respawn.py save');
  // In place of the real one, as fppd_start's PATH has /usr/bin first; the
  // player goes away with its container.
  peer.sh('rm -f /usr/bin/systemctl /etc/fpp/container');
  peer.writeFile('/usr/bin/systemctl', `#!/bin/sh
case "$*" in
  "stop fppd") exec python3 /tests/scripts/fppd_respawn.py stop ;;
  "start fppd") exec python3 /tests/scripts/fppd_respawn.py start 60 ;;
esac
exit 1
`);
  peer.sh('chmod 755 /usr/bin/systemctl');
  // fppd_start writes to $FPPHOME/media/settings, and takes the directory above
  // the media directory for FPPHOME: /tmp here, whose media has another name.
  peer.sh(`ln -sfn "$(readlink -f ${MEDIA})" /tmp/media`);
  peer.writeFile(`${MEDIA}/playlists/fpp-tests-pause.json`, JSON.stringify({
    name: 'fpp-tests-pause', version: 3, repeat: 0, loopCount: 0, leadIn: [], leadOut: [],
    mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 600 }],
    playlistInfo: { total_duration: 600, total_items: 1 },
  }));
});

test.afterAll(() => {
  if (!peer) return;
  const verdict = peer.stop();
  expect.soft(verdict.ok, verdict.detail).toBe(true);
});

async function playing() {
  await answering();
  peer.sh('curl -s http://127.0.0.1/api/playlist/fpp-tests-pause/start');
  await expect.poll(status, { timeout: 20_000 }).toContain('"status_name":"playing"');
}

test('on a device, Stop FPPD ends a playing fppd and Start FPPD brings it back', async () => {
  test.setTimeout(180_000);
  await playing();
  expect(post('stop')).toEqual({ status: 'OK' });
  expect(pid(), 'fppd is still running').toBe('');
  // What the pages and other players are told while it is down.
  const down = peer.get('/api/system/status');
  expect(down.fppd).toBe('Not Running');

  expect(post('start')).toEqual({ status: 'OK' });
  const started = pid();
  expect(started, 'fppd was not started').toMatch(/^\d+$/);
  await answering();
  // A second Start leaves the running one alone.
  expect(post('start')).toEqual({ status: 'Already Running' });
  expect(pid()).toBe(started);
});

test('on a device, a full Restart FPPD gives a new fppd and clears the restart flag', async () => {
  test.setTimeout(180_000);
  await answering();
  const before = pid();
  peer.sh("curl -s -X PUT --data-binary 1 http://127.0.0.1/api/settings/restartFlag");
  expect(peer.get('/api/system/status').restartFlag).toBe(1);
  expect(post('restart')).toEqual({ status: 'OK' });
  expect(pid()).toMatch(/^\d+$/);
  expect(pid(), 'the same fppd is still running').not.toBe(before);
  await answering();
  expect(peer.get('/api/system/status').restartFlag).toBe(0);
});

test('with fppd stopped, the volume API gives the saved level', async () => {
  test.setTimeout(120_000);
  await answering();
  peer.sh("curl -s -X PUT --data-binary 37 http://127.0.0.1/api/settings/volume");
  post('stop');
  expect(peer.get('/api/system/volume')).toEqual({ status: 'OK', method: 'Settings', volume: '37' });
  post('start');
});

test.describe('in the Docker container', () => {
  test.beforeAll(() => {
    peer.sh('mkdir -p /etc/fpp && echo docker > /etc/fpp/container');
    for (const hook of ['preStart', 'postStart', 'preStop', 'postStop']) {
      peer.writeFile(`${MEDIA}/plugins/fpp-tests-hooks/scripts/${hook}.sh`, `echo ${hook} >> ${HOOKS}\n`);
    }
  });
  test.beforeEach(() => { peer.sh(`rm -f ${HOOKS}`); });
  const hooks = () => peer.sh(`cat ${HOOKS} 2>/dev/null || true`).trim().split('\n').filter(Boolean);

  test('a playing fppd is stopped, started and restarted', async () => {
    test.setTimeout(180_000);
    await playing();
    expect(post('stop')).toEqual({ status: 'OK' });
    await expect.poll(pid, { timeout: 15_000, message: 'fppd is still running' }).toBe('');
    expect(post('start')).toEqual({ status: 'OK' });
    await answering();
    expect(hooks().filter((h) => h.endsWith('Start')), "the plugins' start scripts ran").toEqual(['preStart', 'postStart']);

    const before = pid();
    expect(post('restart')).toEqual({ status: 'OK' });
    await answering();
    expect(pid()).not.toBe(before);
  });

  test("the plugins' stop scripts run", async () => {
    test.fail(true, 'StopFPPDNoStatus looks for fppd_stop in www/api/scripts (FUTURE.md)');
    await answering();
    post('stop');
    const ran = hooks();
    post('start');
    expect(ran).toEqual(['preStop', 'postStop']);
  });

  test('the script Stop FPPD is meant to run ends an fppd that hangs', async () => {
    // The control of the next test.
    test.setTimeout(120_000);
    await answering();
    peer.sh('kill -STOP $(pgrep -x fppd); /opt/fpp/scripts/fppd_stop > /dev/null 2>&1 || true');
    const left = pid();
    expect(left, 'fppd_stop left it running').toBe('');
    expect(hooks()).toEqual(['preStop', 'postStop']);
    post('start');
  });

  test('Restart FPPD replaces an fppd that hangs', async () => {
    test.fail(true, 'StopFPPDNoStatus looks for fppd_stop in www/api/scripts (FUTURE.md)');
    test.setTimeout(120_000);
    await answering();
    const hung = pid();
    peer.sh(`kill -STOP ${hung}`);
    try {
      expect(post('restart')).toEqual({ status: 'OK' });
      expect(pid()).not.toBe(hung);
    } finally {
      peer.sh(`kill -CONT ${hung} 2>/dev/null || true`);
    }
  });

  // Last: it ends the player's web server.
  test("Reboot ends the container's Apache, for Docker to start it again", async () => {
    const apache = () => peer.sh('pgrep -x apache2 | wc -l').trim();
    expect(apache()).not.toBe('0');
    peer.sh('curl -s --max-time 20 -X POST http://127.0.0.1/api/system/reboot || true');
    await expect.poll(apache, { timeout: 20_000 }).toBe('0');
  });
});
