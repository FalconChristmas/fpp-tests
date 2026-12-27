import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, playerAddress } from './container';
import { StandIn } from './standin-http';
import { MEDIA, readFile, sh, writeFile } from './plugin-backfill';
import { snapshotSettings, setSettingInFile } from './settings-file';

// What the jobs MultiSync's batch actions run on the remotes (upgrades, file
// copies, branch changes: streamRemoteJobs.php) report when a remote refuses,
// fails or is an older FPP, and how jobs that wait for one another end.  The
// page shows a remote as done or failed on these answers alone.

test.skip(!container, 'puts stand-in remotes next to the run-web.sh container');

let remote: StandIn & { address: string };
let other: StandIn & { address: string };
let restoreSettings: () => void;
test.beforeAll(() => {
  remote = StandIn.sibling('outcome');
  other = StandIn.sibling('outcome2');
  remote.start();
  other.start();
});
test.afterAll(() => {
  remote.stop();
  other.stop();
});
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  for (const r of [remote, other]) {
    r.routes({});
    r.clearLog();
  }
});
test.afterEach(() => restoreSettings());

type Event = { id?: string; out?: string; done?: boolean; ok?: boolean; end?: boolean };
type Result = { events: Event[]; out: (id: string) => string; ok: (id: string) => boolean | undefined };

async function run(request: APIRequestContext, jobs: object[], extra: object = {}): Promise<Result> {
  const r = await request.post('/streamRemoteJobs.php', { data: { jobs, ...extra }, timeout: 120_000 });
  expect(r.status()).toBe(200);
  const events: Event[] = (await r.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  expect(events.pop(), 'the stream did not end with its end mark').toEqual({ end: true });
  return {
    events,
    out: (id) => events.filter((e) => e.id === id).map((e) => e.out ?? '').join(''),
    ok: (id) => events.find((e) => e.id === id && e.done)?.ok,
  };
}
const UPGRADE = '/manualUpdate.php';
const GOOD = { [UPGRADE]: { body: 'Building FPP\nUpgrade Complete\n' } };
const paths = (s: StandIn) => s.requests().map((q) => `${q.method} ${q.path.split('?')[0]}`);

test('a remote that answers an upgrade with an HTTP error, or a failure on its last line, has failed', async ({ request }) => {
  remote.routes({ [UPGRADE]: { status: 500, body: 'fpp-tests\n' } });
  other.routes({ [UPGRADE]: { body: 'Building FPP\n===== Upgrade Failed =====' } }); // no newline after it
  const r = await run(request, [
    { id: 'http', type: 'upgrade', ip: remote.address },
    { id: 'last', type: 'upgrade', ip: other.address },
  ]);
  expect(r.ok('http')).toBe(false);
  expect(r.out('http')).toContain(`ERROR: ${remote.address} returned HTTP 500`);
  expect(r.ok('last')).toBe(false);
  expect(r.out('last')).toContain(`FAILED on ${other.address}, see above`);
  // The control: the same remotes, upgraded.
  remote.routes(GOOD);
  expect((await run(request, [{ id: 'a', type: 'upgrade', ip: remote.address }])).ok('a')).toBe(true);
});

test('no more remotes are upgraded at a time than the limit, and the others say they are waiting', async ({ request }) => {
  remote.routes({ [UPGRADE]: { chunks: ['QnVpbGRpbmcK', 'VXBncmFkZSBDb21wbGV0ZQo='], pause: 1 } });
  other.routes(GOOD);
  const jobs = [
    { id: 'first', type: 'upgrade', ip: remote.address },
    { id: 'second', type: 'upgrade', ip: other.address },
  ];
  const at = (r: Result, id: string, p: (e: Event) => boolean) => r.events.findIndex((e) => e.id === id && p(e));
  const started = (e: Event) => !!e.out?.includes('Upgrading FPP @');
  setSettingInFile('MultiSyncMaxParallelJobs', '1');
  // The player's limit holds against a page that asks for more.
  const r = await run(request, jobs, { maxParallel: 5 });
  expect(r.out('second')).toMatch(/^Queued: updating 1 systems at a time\.\nUpgrading FPP @/);
  expect(r.out('first')).not.toContain('Queued');
  expect(at(r, 'second', started)).toBeGreaterThan(at(r, 'first', (e) => !!e.done));
  expect([r.ok('first'), r.ok('second')]).toEqual([true, true]);

  // The control: with room for both, the second does not wait for the first.
  setSettingInFile('MultiSyncMaxParallelJobs', '2');
  const both = await run(request, jobs);
  expect(both.out('second')).not.toContain('Queued');
  expect(at(both, 'second', started)).toBeLessThan(at(both, 'first', (e) => !!e.done));
});

test('remotes that are each set to update from the other are reported, not waited on for ever', async ({ request }) => {
  remote.routes(GOOD);
  const job = { type: 'upgrade', ip: remote.address };
  const r = await run(request, [
    { ...job, id: 'a', after: 'b' }, { ...job, id: 'b', after: 'a' }, { ...job, id: 'c' }, { ...job, id: 'd', after: 'c' },
  ]);
  for (const id of ['a', 'b']) {
    expect(r.ok(id), id).toBe(false);
    expect(r.out(id)).toBe('Skipped: circular dependency between jobs.\n');
  }
  expect([r.ok('c'), r.ok('d')], 'the others were not upgraded').toEqual([true, true]);
  expect(paths(remote).filter((p) => p === `POST ${UPGRADE}`)).toHaveLength(2);
});

test('output is passed on whole when a character arrives in two pieces', async ({ request }) => {
  const text = Buffer.from('Größe ✓ 🎄 fertig\nUpgrade Complete\n');
  const tick = text.indexOf(Buffer.from('✓'));
  const tree = text.indexOf(Buffer.from('🎄'));
  // Cut two bytes into the three of the tick, and three into the tree's four.
  const cuts = [0, tick + 2, tree + 3, text.length];
  const chunks = cuts.slice(1).map((c, i) => text.subarray(cuts[i], c).toString('base64'));
  remote.routes({ [UPGRADE]: { chunks, pause: 0.7 } });
  const r = await run(request, [{ id: 'a', type: 'upgrade', ip: remote.address }]);
  expect(r.out('a')).toContain('Größe ✓ 🎄 fertig\nUpgrade Complete\n');
  expect(r.events.filter((e) => e.out).length, 'the control: it did arrive in pieces').toBeGreaterThan(2);
});

test('a job for this player itself, or with a file name or branch it must not send, touches nothing', async ({ request }) => {
  const bad = (type: string, more: object) => ({ id: `${type}-${JSON.stringify(more)}`, type, ip: remote.address, ...more });
  const jobs: [any, RegExp][] = [
    ...['upgrade', 'upgradeOS', 'copyFiles', 'pushFiles', 'changeBranch'].flatMap((type): [any, RegExp][] => [
      // The player's own loopback: its local-only pages would take the request.
      [bad(type, { ip: '127.0.0.1', os: 'a.fppos', branch: 'master' }), /^ERROR: invalid host\n$/],
      [bad(type, { ip: ['x'], os: 'a.fppos', branch: 'master' }), /^ERROR: invalid host\n$/],
    ]),
    [bad('upgradeOS', { os: '../config/a.fppos' }), /^ERROR: invalid OS upgrade file\n$/],
    [bad('upgradeOS', {}), /^ERROR: invalid OS upgrade file\n$/],
    [bad('changeBranch', { branch: '-f' }), /^ERROR: Invalid branch '-f'\n$/],
    [bad('changeBranch', { branch: 'a..b' }), /^ERROR: Invalid branch 'a..b'\n$/],
    [bad('pushFiles', { dir: 'config', files: ['settings'] }), /^ERROR: invalid directory\n$/],
  ];
  setSettingInFile('MultiSyncMaxParallelJobs', '0'); // no "Queued" lines
  const r = await run(request, jobs.map(([j]) => j));
  for (const [j, says] of jobs) {
    expect(r.ok(j.id), j.id).toBe(false);
    expect(r.out(j.id), j.id).toMatch(says);
  }
  expect(remote.requests()).toEqual([]);
});

test('pushing files names one that is missing, and one the remote could not file, and sends the rest', async ({ request }) => {
  const names = ['fpp-tests-push-a.txt', 'fpp-tests-push-b.txt'];
  for (const n of names) writeFile(`${MEDIA}/upload/${n}`, 'fpp-tests\n');
  const push = (files: string[]) => run(request, [{ id: 'p', type: 'pushFiles', ip: remote.address, dir: 'uploads', files }]);
  const move = (n: string) => `/api/file/move/${n}`;
  try {
    remote.routes({
      '/jqupload.php': { body: 'OK' },
      [move(names[0])]: { json: { status: 'Cannot move, disk full' } },
      [move(names[1])]: { json: { status: 'OK' } },
    });
    let r = await push(['fpp-tests-push-none.txt', ...names]);
    expect(r.ok('p')).toBe(false);
    expect(r.out('p')).toMatch(/ERROR: file not found - .*\/fpp-tests-push-none\.txt\n/);
    expect(r.out('p')).toContain('ERROR finalizing copied file on remote: Cannot move, disk full\n');
    expect(r.out('p').match(/File Copy Complete/g), 'the good file was not copied').toHaveLength(1);
    expect(paths(remote).filter((p) => p === 'POST /jqupload.php')).toHaveLength(2);

    remote.routes({ '/jqupload.php': { body: 'OK' }, [move(names[0])]: { status: 500, body: '' } });
    r = await push([names[0]]);
    expect(r.ok('p')).toBe(false);
    expect(r.out('p')).toContain('ERROR finalizing copied file on remote\n');

    // The control: all of it taken.
    remote.routes({ '/jqupload.php': { body: 'OK' }, [move(names[0])]: { json: { status: 'OK' } } });
    expect((await push([names[0]])).ok('p')).toBe(true);
  } finally {
    sh(names.map((n) => `rm -f '${MEDIA}/upload/${n}'`).join(';'));
  }
});

test('a file pushed to an FPP older than 10.3 is filed there by its GET', async ({ request }) => {
  // Its POST takes "move" for the name of a directory to upload to, answers
  // that there is none, and has done nothing.
  const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
  const name = `fpp-tests-standin-old-${process.pid}`;
  const file = 'fpp-tests-push-old.txt';
  writeFile(`${MEDIA}/upload/${file}`, 'fpp-tests\n');
  docker('run', '-d', '--rm', '--network', playerAddress().network, '--name', name, image, 'python3', '-c', `
import http.server, json
class H(http.server.BaseHTTPRequestHandler):
    def do(self):
        self.rfile.read(int(self.headers.get('Content-Length') or 0))
        print(self.command, self.path, flush=True)
        a = {'status': 'OK'}
        if self.command == 'POST' and '/move/' in self.path:
            a = {'status': 'Invalid Directory', 'dir': 'move'}
        b = json.dumps(a).encode()
        self.send_response(200); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    do_GET = do_POST = do
    def log_message(self, *a): pass
http.server.HTTPServer(('0.0.0.0', 80), H).serve_forever()
`);
  try {
    const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).trim();
    let r!: Result;
    await expect(async () => {
      r = await run(request, [{ id: 'p', type: 'pushFiles', ip, dir: 'uploads', files: [file] }]);
      expect(r.out('p')).toContain('File Copy Complete');
    }).toPass({ timeout: 30_000 });
    expect(r.ok('p')).toBe(true);
    expect(docker('logs', name).trim().split('\n').slice(-3)).toEqual(
      ['POST /jqupload.php', `POST /api/file/move/${file}`, `GET /api/file/move/${file}`]);
  } finally {
    docker('rm', '-f', name);
    sh(`rm -f '${MEDIA}/upload/${file}'`);
  }
});

test('Copy Files sends the sequences unless they are turned off, compressed when asked, and says when nothing is picked', async ({ request }) => {
  const COPY = ['Sequences', 'Effects', 'Videos', 'Images', 'Events', 'Scripts', 'Music'].map((n) => `MultiSyncCopy${n}`);
  const LOG = '/tmp/fpp-tests-rsync.log';
  // The test player has no rsync: this one records what it is asked to send.
  writeFile('/usr/local/bin/rsync', `#!/bin/sh\necho "$@" >> ${LOG}\nexit $(cat ${LOG}.rc)\n`, '755');
  const copy = async (rc = 0) => {
    sh(`: > ${LOG}; chmod 666 ${LOG}; echo ${rc} > ${LOG}.rc`);
    const r = await run(request, [{ id: 'c', type: 'copyFiles', ip: remote.address }]);
    return { r, sent: readFile(LOG).split('\n').filter((l) => l) };
  };
  try {
    // A player where none of it was ever set.
    sh(`sed -i -E '/^(MultiSyncCopy[A-Z][a-z]+|CompressMultiSyncTransfers) /d' ${MEDIA}/settings`);
    let { r, sent } = await copy();
    expect(r.ok('c'), r.out('c')).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(new RegExp(`/sequences/ ${remote.address}::media/sequences/$`));
    expect(sent[0]).not.toMatch(/ -z /);

    setSettingInFile('CompressMultiSyncTransfers', '1');
    setSettingInFile('MultiSyncCopyMusic', '1');
    ({ r, sent } = await copy());
    expect(sent.map((l) => [/ -z /.test(l), l.split('::media/')[1]])).toEqual([[true, 'sequences/'], [false, 'music/']]);

    ({ r, sent } = await copy(23));
    expect(r.ok('c')).toBe(false);
    expect(sent, 'the music was given up on after the sequences').toHaveLength(2);
    expect(r.out('c')).toContain('ERROR: rsync exited with status 23');
    expect(r.out('c')).toContain('Sync finished with errors.');

    for (const k of COPY) setSettingInFile(k, '0');
    ({ r, sent } = await copy());
    expect(r.ok('c')).toBe(false);
    expect(r.out('c')).toMatch(/^You do not have any files set to be copied\./);
    expect(sent).toEqual([]);
  } finally {
    sh(`rm -f /usr/local/bin/rsync ${LOG} ${LOG}.rc`);
  }
});

test('a branch change is not called done when the remote cannot be asked which branch it is on', async ({ request }) => {
  const change = () => run(request, [{ id: 'b', type: 'changeBranch', ip: remote.address, branch: 'fpp-tests' }]);
  const routes = { '/changebranch.php': { body: 'Switched\n' }, '/api/fppd/status': { json: { status: 1 } } };
  remote.routes({ ...routes, '/api/system/info': { json: { Version: '10.3' } } });
  let r = await change();
  expect(r.ok('b')).toBe(false);
  expect(r.out('b')).toContain(`FAILED on ${remote.address}: could not check which branch it is on.  Open its web page to check.`);

  // The control: it says it is on the new one.
  remote.routes({ ...routes, '/api/system/info': { json: { Version: '10.3', Branch: 'fpp-tests' } } });
  r = await change();
  expect(r.ok('b'), r.out('b')).toBe(true);
});

test.describe('from a media directory of another name', () => {
  // media_root.txt names it, on a player whose media is not in
  // /home/fpp/media.  This one's is /tmp/media-<random>.
  test.fail(true, 'Copy Files reads from a folder named "media" beside it, which is not there (FUTURE.md)');
  test('Copy Files sends what is in it', async ({ request }) => {
    const LOG = '/tmp/fpp-tests-rsync-src.log';
    writeFile('/usr/local/bin/rsync', `#!/bin/sh\necho "$@" >> ${LOG}\n`, '755');
    sh(`: > ${LOG}; chmod 666 ${LOG}`);
    try {
      setSettingInFile('MultiSyncCopySequences', '1');
      const r = await run(request, [{ id: 'c', type: 'copyFiles', ip: remote.address }]);
      const src = /(\S+\/sequences\/) \S+::media\/sequences\//.exec(readFile(LOG))?.[1];
      if (!src) throw new Error(`the control: no sequences were copied\n${r.out('c')}`);
      expect(sh(`readlink -f '${src}' || true`).trim()).toBe(sh(`readlink -f ${MEDIA}/sequences`).trim());
    } finally {
      sh(`rm -f /usr/local/bin/rsync ${LOG}`);
    }
  });
});
