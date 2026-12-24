import { test, expect } from './fixtures';
import { container, frontdoor } from './container';
import { SecondPlayer } from './second-player';

// Where the front door runs fppd (fpp-frontdoor --run-fppd, as the desktop app
// does), it does what fppd's systemd unit and logrotate do on a device: it runs
// the plugins' preStart, postStart, preStop and postStop scripts and the user's
// UserCallbackHook.sh around fppd, and puts aside a log that has grown large.
// On a second player, as in frontdoor-runs-fppd.spec.ts.
//
// Fix: "feat(desktop): plugin start and stop scripts, and log rotation" in fpp.

test.skip(!container || !frontdoor, "run-web.sh --frontdoor's player: the front door is FPP 11's");

const PORT = 8080;
const MEDIA = '/home/fpp/media';

test('the front door runs the start and stop scripts around fppd, and rotates its logs', async () => {
  test.setTimeout(600_000);
  const peer = new SecondPlayer('hooks').start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
  let doorPid = '';
  const calls = () => peer.sh('cat /tmp/hooks 2>/dev/null || true').trim().split('\n').filter(Boolean);
  const api = (path: string) => peer.sh(`curl -s --max-time 90 -X POST 'http://127.0.0.1:${PORT}${path}'`);
  const up = () => peer.sh('pgrep -x fppd >/dev/null && echo up || echo down').trim();
  try {
    peer.sh('python3 /tests/scripts/fppd_respawn.py save && python3 /tests/scripts/fppd_respawn.py stop');
    for (const plugin of ['aaa', 'bbb']) {
      for (const hook of ['preStart', 'postStart', 'preStop', 'postStop']) {
        // Not executable, as many are; and whether fppd runs at that moment.
        peer.writeFile(`${MEDIA}/plugins/${plugin}/scripts/${hook}.sh`,
          `echo "${plugin} ${hook} $(pgrep -x fppd >/dev/null && echo up || echo down) $FPPDIR $MEDIADIR" >> /tmp/hooks\n`);
      }
    }
    peer.writeFile(`${MEDIA}/scripts/UserCallbackHook.sh`, 'echo "user $1" >> /tmp/hooks\n');
    peer.sh(`head -c 11000000 /dev/zero | tr '\\0' x > ${MEDIA}/logs/big.log; echo small > ${MEDIA}/logs/small.log; echo older > ${MEDIA}/logs/big.log.1`);

    doorPid = peer.sh(`python3 /tests/scripts/fppd_respawn.py frontdoor ${PORT}`).trim();
    // As fppd's front door names it: the folder MEDIA leads to.
    const at = ' /opt/fpp ' + peer.sh(`readlink -f ${MEDIA}`).trim();
    const start = ['user preStart', `aaa preStart down${at}`, `bbb preStart down${at}`,
      `aaa postStart up${at}`, `bbb postStart up${at}`, 'user postStart'];
    const stop = ['user preStop', `aaa preStop up${at}`, `bbb preStop up${at}`,
      `aaa postStop down${at}`, `bbb postStop down${at}`, 'user postStop'];
    await expect.poll(calls, { timeout: 60_000 }).toEqual(start);

    // The large log has made way for a new one, the earlier copy moved up.
    expect(peer.sh(`cd ${MEDIA}/logs; ls big.log* small.log*; wc -c < big.log.1; cat big.log.2 small.log`).trim().split(/\s+/))
      .toEqual(['big.log.1', 'big.log.2', 'small.log', '11000000', 'older', 'small']);

    // Stop, once fppd answers.
    await expect.poll(() => peer.sh('curl -s --max-time 3 http://127.0.0.1:32322/fppd/status || true'), { timeout: 120_000 }).toContain('status');
    expect(JSON.parse(api('/api/system/fppd/stop'))).toEqual({ status: 'OK' });
    expect(calls()).toEqual([...start, ...stop]);
    expect(up()).toBe('down');

    // A preStart script that hangs does not hold up a stop, and fppd does not
    // start behind it.
    peer.writeFile(`${MEDIA}/plugins/aaa/scripts/preStart.sh`, 'echo hanging >> /tmp/hooks; sleep 300\n');
    peer.sh('rm -f /tmp/hooks');
    api('/api/system/fppd/start');
    await expect.poll(calls, { timeout: 30_000 }).toContain('hanging');
    const began = Date.now();
    expect(JSON.parse(api('/api/system/fppd/stop'))).toEqual({ status: 'OK' });
    expect(Date.now() - began).toBeLessThan(10_000);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(up()).toBe('down');
    expect(peer.sh("pgrep -f '[s]leep 300' || true").trim()).toBe('');
  } finally {
    if (doorPid) {
      peer.sh(`kill -TERM ${doorPid} || true`);
    }
    const verdict = peer.stop();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});
