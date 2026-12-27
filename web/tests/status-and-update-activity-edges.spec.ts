import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, inPlayer } from './container';
import { keepingFile, keepingSettings } from './privacy-helpers';
import { MEDIA, putFile, readFile } from './settings-file';
import { StandIn } from './standin-http';

// The status every page and every MultiSync peer polls, and the update state
// in it, in the conditions that are rare: a boot delay, another FPP that is
// down, an update that has not written its first line, a damaged cache.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const get = async (request: APIRequestContext, path: string) => {
  const r = await request.get(path);
  expect(r.status(), await r.text()).toBe(200);
  return r.json();
};

test('a boot delay is in the status, with when it began and how long it is', async ({ request }) => {
  const FLAG = `${MEDIA}/tmp/boot_delay`;
  await keepingFile(FLAG, async () => {
    putFile(FLAG, '1766800000,30\n');
    expect(await get(request, '/api/system/status')).toMatchObject({ bootDelayActive: 1, bootDelayStart: 1766800000, bootDelayDuration: '30' });
    // Waiting for the network and the time, for as long as that takes.
    putFile(FLAG, '1766800000,auto\n');
    expect(await get(request, '/api/system/status')).toMatchObject({ bootDelayActive: 1, bootDelayDuration: 'auto' });
  });
  const after = await get(request, '/api/system/status');
  expect(after.bootDelayActive).toBe(0);
  expect(after.bootDelayStart).toBeUndefined();
});

test('no reboot or restart is asked for by a settings file that has neither flag', async ({ request }) => {
  await keepingSettings(async () => {
    inPlayer('sed', '-i', '-e', '/^restartFlag *=/d', '-e', '/^rebootFlag *=/d', `${MEDIA}/settings`);
    expect(await get(request, '/api/system/status')).toMatchObject({ rebootFlag: 0, restartFlag: 0 });
    inPlayer('sh', '-c', `printf 'restartFlag = "2"\\nrebootFlag = "1"\\n' >> ${MEDIA}/settings`);
    expect(await get(request, '/api/system/status')).toMatchObject({ rebootFlag: 1, restartFlag: 2 });
  });
});

test("one peer's status is asked for without a list, and comes back as it is", async ({ request }) => {
  const peer = StandIn.sibling('statuspeer', { '/api/system/status': { json: { status_name: 'playing', mode_name: 'remote' } } });
  try {
    peer.start();
    expect(await get(request, `/api/system/status?ip=${peer.address}`)).toMatchObject({ status_name: 'playing', mode_name: 'remote' });
    expect((await get(request, `/api/system/status?ip[]=${peer.address}`))[peer.address]).toMatchObject({ status_name: 'playing' });
  } finally {
    peer.stop();
  }
});

test('a peer whose web server answers for a stopped fppd is not running', async ({ request }) => {
  const peer = StandIn.sibling('stoppedpeer', { '/api/system/status': { json: { fppd: 'Not Running' } } });
  try {
    peer.start();
    expect((await get(request, `/api/system/status?ip[]=${peer.address}`))[peer.address].status_name).toBe('not running');
  } finally {
    peer.stop();
  }
});

test.describe('the update state', () => {
  const LOG = `${MEDIA}/logs/fpp_system_upgrades.log`;
  const LOCK = `${MEDIA}/tmp/fpp-update.lock`;
  const CACHE = `${MEDIA}/tmp/fpp-update-activity.cache`;
  const URL = '/api/system/updateActivity';
  const stamp = (agoSec = 0) => new Date(Date.now() - agoSec * 1000).toISOString().replace('T', ' ').slice(0, 19);

  // Runs fn while another process holds the update lock as `holder`.
  async function locked(holder: string, fn: () => Promise<void>) {
    await keepingFile(LOCK, async () => {
      putFile(LOCK, holder);
      docker('exec', '-d', container, 'flock', '-n', LOCK, 'sleep', '41');
      try {
        await expect.poll(() => inPlayer('sh', '-c', `flock -n -s ${LOCK} true && echo free || echo held`).trim()).toBe('held');
        await fn();
      } finally {
        inPlayer('sh', '-c', 'pkill -f "[s]leep 41" || true');
      }
    });
  }

  test('a rebuild that has written no line yet is running, with the log there is', async ({ request }) => {
    await keepingFile(LOG, async () => {
      putFile(LOG, 'earlier line\nlast line\n');
      await locked(JSON.stringify({ op: 'fpp-rebuild', target: '' }), async () => {
        const a = await get(request, `${URL}?logTail=1&lines=1`);
        expect(a).toMatchObject({ inProgress: true, op: 'fpp-rebuild', runId: 'workers-active', logTail: 'last line\n' });
        // No log at all: still running, and nothing to show.
        inPlayer('rm', '-f', LOG);
        expect(await get(request, `${URL}?logTail=1`)).toMatchObject({ inProgress: true, logTail: '' });
        putFile(LOG, '');
        expect(await get(request, URL)).toMatchObject({ inProgress: true, op: 'fpp-rebuild' });
      });
      expect(await get(request, URL)).toMatchObject({ inProgress: false, op: '' });
    });
  });

  test("an update's start is found behind megabytes of build output", async ({ request }) => {
    await keepingFile(LOG, async () => {
      const line = `${stamp()} [fpp-update master] ===== fpp-update START: master =====\n`;
      putFile(LOG, line + 'compiling some file of the tree\n'.repeat(15_000) + 'the last\n');
      const a = await get(request, URL);
      expect(a).toMatchObject({ inProgress: true, op: 'fpp-update', target: 'master' });
      await locked('{}', async () => {
        expect(await get(request, URL)).toMatchObject({ inProgress: true, op: 'fpp-update', target: 'master' });
      });
    });
  });

  test('a damaged or outdated cache is worked out again, never believed', async ({ request }) => {
    await keepingFile(LOG, () => keepingFile(CACHE, async () => {
      putFile(LOG, `${stamp()} [fpp-update master] ===== fpp-update START: master =====\n` +
        `${stamp()} [fpp-update master] ===== fpp-update FINISH: master (rc=1) =====\n`);
      expect(await get(request, URL)).toMatchObject({ inProgress: false, failed: true });
      const good = JSON.parse(readFile(CACHE));
      expect(good.activity.failed).toBe(true);
      const bad = [
        '', '{"size":', '[]',
        JSON.stringify({ ...good, activity: 'x' }),
        JSON.stringify({ ...good, activity: { ...good.activity, inProgress: true, failed: false } }),
        JSON.stringify({ ...good, size: good.size + 1, activity: { ...good.activity, failed: false } }),
      ];
      for (const text of bad) {
        putFile(CACHE, text);
        expect(await get(request, URL), text).toMatchObject({ inProgress: false, failed: true });
        expect(JSON.parse(readFile(CACHE)).activity, text).toEqual(good.activity);
      }
      // The control: a good one is what is served.
      putFile(CACHE, JSON.stringify({ ...good, activity: { ...good.activity, stage: 'fpp-tests' } }));
      expect((await get(request, URL)).stage).toBe('fpp-tests');
    }));
  });
});

test('a volume below nothing is nothing', async ({ request }) => {
  await keepingSettings(async () => {
    const before = (await get(request, '/api/system/volume')).volume;
    try {
      const r = await request.post('/api/system/volume', { data: { volume: -5 } });
      expect(await r.json()).toMatchObject({ volume: 0 });
      expect((await get(request, '/api/system/volume')).volume).toBe(0);
    } finally {
      await request.post('/api/system/volume', { data: { volume: before } });
    }
  });
});

test('test mode takes nothing that is not a JSON object', async ({ request }) => {
  const before = await get(request, '/api/testmode');
  for (const data of ['fpp-tests', '"text"', '']) {
    const r = await request.post('/api/testmode', { data, headers: { 'Content-Type': 'text/plain' } });
    expect(await r.json(), data).toEqual({ status: 'ERROR: Invalid JSON body' });
  }
  expect(await get(request, '/api/testmode')).toEqual(before);
});

test('without readable package indexes the package names are asked of apt', async ({ request }) => {
  // apt can keep its indexes compressed: then no file has the names.
  const STUBS = ['/usr/local/bin/apt', '/usr/local/bin/grep'];
  await keepingFile(STUBS[0], () => keepingFile(STUBS[1], async () => {
    putFile(STUBS[0], '#!/bin/sh\necho "Listing..."\necho "fpp-tests-b/stable 1.0 arm64"\necho "fpp-tests-a/stable 1.0 arm64"\necho "fpp-tests-a/stable 0.9 arm64"\n');
    putFile(STUBS[1], '#!/bin/sh\ncase "$*" in *Package:*) exit 1;; esac\nexec /usr/bin/grep "$@"\n');
    inPlayer('chmod', '755', ...STUBS);
    const names = await get(request, '/api/system/packages');
    expect(names.filter((n: string) => n.startsWith('fpp-tests'))).toEqual(['fpp-tests-a', 'fpp-tests-b']);
    expect(names.length).toBeLessThan(5);
  }));
});
