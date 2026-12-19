import { test, expect } from './fixtures';
import { container, frontdoor } from './container';
import { SecondPlayer } from './second-player';

// FPP 11's front door running fppd itself (fpp-frontdoor --run-fppd), as the
// desktop app does where there is no systemd: it restarts fppd when it dies,
// starts it in safe mode (no plugins, a banner naming the plugin it was
// loading) when it keeps dying, and gives the UI's Start, Stop and Restart
// FPPD something to act on.
//
// On a second player: its harness fppd is stopped and a front door is started
// beside its web server, on port 8080, with fppd's saved command line
// (scripts/fppd_respawn.py frontdoor).
//
// Regression: the supervisor and fppd --safe-mode, in FPP 11's front door.

test.skip(!container || !frontdoor, "run-web.sh --frontdoor's player: the front door is FPP 11's");

const PORT = 8080;
const NAME = 'fpp-tests-crasher';
const DIR = `/home/fpp/media/plugins/${NAME}`;

function frontDoorState(peer: SecondPlayer): Record<string, string> {
  const text = peer.sh(`curl -s --max-time 5 'http://127.0.0.1:${PORT}/server-status?auto' || true`);
  return Object.fromEntries(text.split('\n').filter((l) => l.includes(': ')).map((l) => {
    const at = l.indexOf(': ');
    return [l.slice(0, at), l.slice(at + 2)];
  }));
}

function api(peer: SecondPlayer, path: string): any {
  const out = peer.sh(`curl -s --max-time 60 -X POST 'http://127.0.0.1:${PORT}${path}' || true`);
  return out ? JSON.parse(out) : null;
}

// fppd's own status, straight from it: null while nothing answers.
function fppdStatus(peer: SecondPlayer): any {
  const out = peer.sh("curl -s --max-time 3 http://127.0.0.1:32322/fppd/status || true");
  try {
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

function safeModeWarnings(status: any): string[] {
  return ((status?.warnings ?? []) as string[]).filter((w) => w.includes('safe mode'));
}

test('the front door keeps fppd running, falls back to safe mode, and starts and stops it for the UI', async () => {
  test.setTimeout(900_000);
  const peer = new SecondPlayer('rundoor').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  let doorPid = '';
  try {
    peer.sh('python3 /tests/scripts/fppd_respawn.py save && python3 /tests/scripts/fppd_respawn.py stop');
    doorPid = peer.sh(`python3 /tests/scripts/fppd_respawn.py frontdoor ${PORT}`).trim();
    expect(doorPid).toMatch(/^\d+$/);

    // It starts fppd.
    await expect.poll(() => frontDoorState(peer)['fppd State'], { timeout: 120_000 }).toBe('running');
    await expect.poll(() => fppdStatus(peer) !== null, { timeout: 120_000 }).toBe(true);
    expect(safeModeWarnings(fppdStatus(peer))).toEqual([]);

    // A plugin that crashes fppd as it loads, as one built against another
    // FPP's headers can; fppd is restarted for it, as after its install.
    peer.writeFile(`${DIR}/callbacks`, '#!/bin/sh\ncase "$1" in -l|--list) echo "c++";; esac\n');
    peer.writeFile(`${DIR}/pluginInfo.json`, JSON.stringify({ name: NAME, repoName: NAME, author: 'fpp-tests', versions: [] }));
    peer.writeFile('/tmp/fpp-tests-crasher.c',
      '__attribute__((constructor)) static void crash(void) { *(volatile int *)0 = 1; }\n');
    peer.sh(`chmod 755 ${DIR}/callbacks && gcc -shared -fPIC -o ${DIR}/lib${NAME}.so /tmp/fpp-tests-crasher.c`);
    expect(api(peer, '/api/system/fppd/restart')).toEqual({ status: 'OK' });

    // It crashes each time; after five, fppd comes up in safe mode, and says
    // which plugin it was loading.
    await expect.poll(() => frontDoorState(peer)['fppd State'], { timeout: 400_000, intervals: [2_000] })
      .toBe('running (safe mode)');
    await expect.poll(() => safeModeWarnings(fppdStatus(peer)).length, { timeout: 120_000 }).toBe(1);
    const warning = safeModeWarnings(fppdStatus(peer))[0];
    expect(warning).toContain(`It was loading the plugin ${NAME} when it last crashed`);
    expect(Number(frontDoorState(peer)['fppd Restarts'])).toBeGreaterThanOrEqual(5);
    // No plugin was loaded, the crashing one included.
    expect(peer.sh(`grep -c 'Safe mode: not loading any plugin' /home/fpp/media/logs/fppd.log || true`).trim()).not.toBe('0');

    // With the plugin gone, Restart FPPD starts fppd normally again.
    peer.sh(`rm -rf ${DIR}`);
    expect(api(peer, '/api/system/fppd/restart')).toEqual({ status: 'OK' });
    await expect.poll(() => frontDoorState(peer)['fppd State'], { timeout: 120_000 }).toBe('running');
    await expect.poll(() => fppdStatus(peer) !== null, { timeout: 120_000 }).toBe(true);
    expect(safeModeWarnings(fppdStatus(peer))).toEqual([]);
    expect(api(peer, '/api/system/fppd/start')).toEqual({ status: 'Already Running' });

    // Stop FPPD stops it, and it stays stopped.
    expect(api(peer, '/api/system/fppd/stop')).toEqual({ status: 'OK' });
    expect(frontDoorState(peer)['fppd State']).toBe('stopped');
    expect(fppdStatus(peer)).toBeNull();
    await new Promise((r) => setTimeout(r, 3_000));
    expect(fppdStatus(peer)).toBeNull();

    // Start FPPD starts it.
    expect(api(peer, '/api/system/fppd/start')).toEqual({ status: 'OK' });
    await expect.poll(() => fppdStatus(peer) !== null, { timeout: 120_000 }).toBe(true);

    // fppd does not outlive its front door, even one killed outright.
    peer.sh(`kill -KILL ${doorPid}`);
    doorPid = '';
    await expect.poll(() => peer.sh('pgrep -x fppd || true').trim(), { timeout: 60_000 }).toBe('');
  } finally {
    if (doorPid) {
      peer.sh(`kill -TERM ${doorPid} || true`);
    }
    const verdict = peer.stop();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});
