import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, inPlayer, playerAddress } from './container';
import { StandIn } from './standin-http';

// What MultiSync's batch of jobs (streamRemoteJobs.php) waits for before and
// while it works on the remotes: one job that waits needlessly, or without
// end, holds up every system in the batch.

test.skip(!container, 'puts stand-in remotes next to the run-web.sh container');

async function run(request: APIRequestContext, jobs: object[], extra: object = {}) {
  const r = await request.post('/streamRemoteJobs.php', { data: { jobs, ...extra }, timeout: 120_000 });
  const events = (await r.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  expect(events.pop(), 'the stream did not end with its end mark').toEqual({ end: true });
  return {
    out: (id: string) => events.filter((e) => e.id === id).map((e) => e.out ?? '').join(''),
    ok: (id: string) => events.find((e) => e.id === id && e.done)?.ok,
  };
}

test.describe('the name sent along with an address', () => {
  // getent is what the player looks names up with.  This one keeps a list of
  // what it was asked for, and knows these two names.
  const LOG = '/tmp/fpp-tests-getent.log';
  const NAME = 'fpp-tests-remote.example';
  const LOOPBACK = 'fpp-tests-loopback.example';
  const DEAD = '192.0.2.77'; // routed nowhere
  const lookups = () => inPlayer('cat', LOG).split('\n').filter((l) => l.startsWith('fpp-tests-'));
  let remote: StandIn & { address: string };

  test.beforeAll(() => {
    remote = StandIn.sibling('waits', { '/manualUpdate.php': { body: 'Upgrade Complete\n' }, '/upgradeOS.php': { body: 'Rebooting\n' } });
    remote.start();
    inPlayer('sh', '-c', `mv /usr/bin/getent /usr/bin/getent.fpp-tests && printf '%s\\n' '#!/bin/sh' \
      'echo "$2" >> ${LOG}' \
      'case "$2" in' \
      '${NAME}) echo "${remote.address} STREAM $2" ;;' \
      '${LOOPBACK}) echo "127.0.0.1 STREAM $2" ;;' \
      '*) exec /usr/bin/getent.fpp-tests "$@" ;;' \
      'esac' > /usr/bin/getent && chmod 755 /usr/bin/getent`);
  });
  test.afterAll(() => {
    inPlayer('sh', '-c', `[ ! -e /usr/bin/getent.fpp-tests ] || mv /usr/bin/getent.fpp-tests /usr/bin/getent; rm -f ${LOG}`);
    remote.stop();
  });
  test.beforeEach(() => {
    inPlayer('sh', '-c', `: > ${LOG}; chmod 666 ${LOG}`);
    remote.clearLog();
  });

  test('is not looked up when the address answers', async ({ request }) => {
    // Regression: 4451971b2.  Every system's name was looked up before the
    // first job started, one after another, for up to 3 s each where the
    // lookup gets no answer: 8 of them took over 20 s.
    const job = { ip: remote.address, fallback: NAME };
    const r = await run(request, [
      { ...job, id: 'upgrade', type: 'upgrade' },
      { ...job, id: 'os', type: 'upgradeOS', os: 'fpp-tests.fppos' },
      { ...job, id: 'copy', type: 'copyFiles' },
      { ...job, id: 'push', type: 'pushFiles', dir: 'uploads', files: [] },
      { ...job, id: 'branch', type: 'changeBranch', branch: '-none' },
    ]);
    expect([r.ok('upgrade'), r.ok('os')]).toEqual([true, true]);
    for (const id of ['copy', 'push', 'branch']) expect(r.out(id), id).not.toContain('invalid host');
    expect(lookups()).toEqual([]);
  });

  test('is used when the address does not answer, but not if it is this player', async ({ request }) => {
    const r = await run(request, [
      { id: 'named', type: 'upgrade', ip: DEAD, fallback: NAME },
      { id: 'self', type: 'upgrade', ip: DEAD, fallback: LOOPBACK },
      { id: 'bad', type: 'upgrade', ip: '127.0.0.1', fallback: LOOPBACK },
    ]);
    expect(r.ok('named'), r.out('named')).toBe(true);
    expect(r.out('named')).toMatch(new RegExp(`Upgrading FPP @ ${DEAD}\nERROR: no response[^\n]*\nUpgrading FPP @ ${NAME}\n`));
    expect(remote.requests().map((q) => `${q.method} ${q.host} ${q.path}`)).toContain(`POST ${NAME} /manualUpdate.php?wrapped=1`);
    // Every host is checked before anything is sent to it.
    expect(r.ok('self')).toBe(false);
    expect(r.out('self')).not.toContain(LOOPBACK);
    expect(r.ok('bad')).toBe(false);
    expect(r.out('bad')).toBe('ERROR: invalid host\n');
    expect(lookups().sort()).toEqual([LOOPBACK, LOOPBACK, NAME].sort());
  });
});

test.describe('a remote that takes the request and never answers it', () => {
  // updateActivity, before the request and after it: "idle" has done nothing,
  // "busy" is upgrading and finishes, "mute" (no answer) and "broken" (an
  // error) say something only after the request, and then it is their last,
  // older run.  "stop" is an FPP 10.0 that hangs on stopping fppd.  Anything
  // else answers every request at once.  /posts is what it was sent.
  const REMOTE = `
import http.server, json, sys, time
def run(id, **kw):
    return {"runId": id, "inProgress": False, "stale": False, "failed": False, "fppdBinaryExists": True, **kw}
mode = sys.argv[1]
posts = []
runs = [run("new", inProgress=True), run("new", inProgress=True), run("new")]
class H(http.server.BaseHTTPRequestHandler):
    def send(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        posts.append(self.path)
        if mode in ("idle", "busy", "mute", "broken") or self.path == "/api/system/fppd/stop":
            self.connection.recv(1) # until the player gives up
            return
        self.send(b"Invalid Branch Name: none\\n" if "branch" in self.path else b"Upgrade Complete\\n")
    def do_GET(self):
        if self.path == "/posts":
            return self.send(json.dumps(posts).encode())
        if self.path == "/api/system/info":
            return self.send(json.dumps({"Version": "10.0" if mode == "stop" else "10.6"}).encode())
        if mode == "mute" and not posts:
            time.sleep(600)
        if mode == "broken" and not posts:
            return self.send(b"", 503)
        a = run("old") if mode != "busy" or not posts else runs.pop(0) if len(runs) > 1 else runs[0]
        self.send(json.dumps(a).encode())
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", 80), H).serve_forever()
`;
  const remotes: Record<string, { name: string; ip: string }> = {};
  const posts = (mode: string) => JSON.parse(inPlayer('curl', '-s', '-m', '5', `http://${remotes[mode].ip}/posts`)) as string[];

  test.beforeAll(async () => {
    const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
    for (const mode of ['idle', 'busy', 'mute', 'broken', 'stop', 'good', 'spare']) {
      const name = `fpp-tests-waits-${mode}-${process.pid}`;
      docker('run', '-d', '--rm', '--network', playerAddress().network, '--name', name, image, 'python3', '-c', REMOTE, mode);
      remotes[mode] = { name, ip: docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).trim() };
    }
    for (const mode of Object.keys(remotes)) {
      await expect.poll(() => inPlayer('sh', '-c', `curl -s -m 2 http://${remotes[mode].ip}/posts || true`), { timeout: 15_000 }).toBe('[]');
    }
  });
  test.afterAll(() => {
    for (const r of Object.values(remotes)) docker('rm', '-f', r.name);
  });

  test('is reported as failed after a minute, unless it is upgrading, and the next systems go on', async ({ request }) => {
    // Regression: 34bd4703f.  The job stayed at "running" for good, and so
    // did the systems that waited for it.  A remote that goes quiet after its
    // first line is waited for: multisync-remote-vanishes.spec.ts.
    test.setTimeout(150_000);
    const spare = remotes.spare.ip;
    const r = await run(request, [
      { id: 'idle', type: 'upgrade', ip: remotes.idle.ip, fallback: spare },
      { id: 'busy', type: 'upgrade', ip: remotes.busy.ip, fallback: spare },
      { id: 'mute', type: 'upgrade', ip: remotes.mute.ip, fallback: spare },
      { id: 'broken', type: 'upgrade', ip: remotes.broken.ip, fallback: spare },
      { id: 'os', type: 'upgradeOS', ip: remotes.idle.ip, fallback: spare, os: 'fpp-tests.fppos' },
      { id: 'branch', type: 'changeBranch', ip: remotes.idle.ip, branch: 'fpp-tests' },
      { id: 'stop', type: 'changeBranch', ip: remotes.stop.ip, branch: 'fpp-tests' },
      { id: 'queued', type: 'upgrade', ip: remotes.good.ip },
      { id: 'after', type: 'upgrade', ip: remotes.good.ip, after: 'busy' },
    ], { maxParallel: 7 });
    for (const id of ['idle', 'busy', 'mute', 'broken', 'os', 'branch']) {
      expect(r.out(id), id).toContain('took the request but did not answer within 60 seconds');
    }
    expect(r.ok('idle')).toBe(false);
    expect(r.out('idle')).toContain(`FAILED on ${remotes.idle.ip}: it has not started the upgrade, but it still may.`);
    // It had started, and says it finished.
    expect(r.ok('busy'), r.out('busy')).toBe(true);
    // Nothing to tell their last run from an older one by.
    for (const id of ['mute', 'broken']) {
      expect(r.ok(id), id).toBe(false);
      expect(r.out(id), id).toContain('could not check whether the upgrade finished.  It may still be working.');
    }
    expect(r.ok('os')).toBe(false);
    expect(r.out('os')).toContain('it may still start the upgrade');
    expect(r.ok('branch')).toBe(false);
    expect(r.out('branch')).toContain('It may still switch');
    // Stopping fppd first has the same limit; the change is sent all the same.
    expect(r.ok('stop')).toBe(false);
    expect(r.out('stop')).toContain('Invalid Branch Name: none');
    expect(posts('stop').map((p) => p.split('?')[0])).toEqual(['/api/system/fppd/stop', '/changebranch.php', '/api/system/fppd/restart']);
    expect(r.out('queued')).toContain('Queued: updating 7 systems at a time.');
    expect([r.ok('queued'), r.ok('after')], 'the next systems').toEqual([true, true]);
    // The same system by its other address is not sent a second one.
    expect(posts('spare')).toEqual([]);
    expect(posts('busy')).toEqual(['/manualUpdate.php?wrapped=1']);
  });
});
