import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, inPlayer, playerAddress } from './container';

// MultiSync's upgrade jobs when the connection to the remote is lost part-way.
// An OS upgrade ends in a reboot, so that is expected; an FPP upgrade passes
// only if the remote then says it finished (/api/system/updateActivity).
// The fixes: 46662bc30 (keepalive), 21dd7bf34 (asking the remote), 9e1e46f30
// (the restart and reboot pages, and the remote action proxy).

test.skip(!container, 'runs remotes beside the run-web.sh container');

// The upgrade pages answer, then: "vanish" says nothing more (the test cuts
// its network), "silent" says nothing for longer than the job waits for a
// remote that is gone, and the others close the connection at once.  Those
// give their updateActivity before the upgrade, then after it ("given": the
// two passed as arguments).  /gets counts the updateActivity reads since the
// upgrade started.  "hang" answers / and then nothing.
const REMOTE = `
import http.server, json, sys, time
def run(id, **kw):
    return {"runId": id, "inProgress": False, "stale": False, "failed": False, "fppdBinaryExists": True, **kw}
OLD, NEW = run("old"), run("new")
AFTER = {
    "finished": [NEW],
    "still-building": [run("new", inProgress=True), run("new", inProgress=True), NEW],
    "failed": [run("new", failed=True)],
    "interrupted": [run("new", stale=True)],
    "no-fppd": [run("new", fppdBinaryExists=False)],
    "never-logged": [OLD],
    "after-interrupted": [run("old")],
    "after-in-progress": [run("old")],
    "blank": [run("")],
}
BEFORE = {"after-interrupted": run("old", stale=True), "after-in-progress": run("old", inProgress=True)}
mode = sys.argv[1]
if mode == "given":
    BEFORE[mode], AFTER[mode] = json.loads(sys.argv[2]), [json.loads(sys.argv[3])]
answers = []
gets = []
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if mode == "hang":
            time.sleep(3600)
        answers[:] = AFTER.get(mode, [])
        gets.clear()
        self.send_response(200)
        if mode in AFTER:
            self.send_header("Content-Length", "1000")
        self.end_headers()
        self.wfile.write(b"fpp-tests: upgrading\\n")
        self.wfile.flush()
        if mode == "vanish":
            time.sleep(3600)
        elif mode == "silent":
            time.sleep(150)
            self.wfile.write(b"===== Upgrade Complete =====\\n")
    def do_GET(self):
        if mode == "hang" and self.path != "/":
            time.sleep(3600)
        if self.path == "/gets":
            a = len(gets)
        else:
            gets.append(self.path)
            a = BEFORE.get(mode, OLD) if not answers else answers.pop(0) if len(answers) > 1 else answers[0]
        body = json.dumps(a).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", 80), H).serve_forever()
`;

function startRemote(mode: string, n = 0, ...args: string[]) {
  const name = `fpp-tests-vanishes-${mode}-${n}-${process.pid}`;
  const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
  docker('run', '-d', '--rm', '--network', playerAddress().network, '--name', name, image, 'python3', '-c', REMOTE, mode, ...args);
  const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).trim();
  return { name, ip };
}

const answers = (ip: string) => expect.poll(() => inPlayer('sh', '-c', `curl -s -m 2 http://${ip}/ || true`), { timeout: 15_000 }).toContain('runId');

async function runJobs(request: APIRequestContext, jobs: object[], timeout: number) {
  const r = await request.post('/streamRemoteJobs.php', { headers: { 'Content-Type': 'application/json' }, data: JSON.stringify({ jobs }), timeout });
  const lines = (await r.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return (id: string) => ({
    ok: lines.find((l) => l.id === id && l.done)?.ok,
    out: lines.filter((l) => l.id === id && l.out).map((l) => l.out).join(''),
  });
}

// Regression: MultiSync waited forever for a remote that rebooted or lost
// power without closing the connection.
test('jobs whose remote is gone end, and one whose remote is only silent goes on', async ({ request }) => {
  test.setTimeout(360_000);
  const os = startRemote('vanish', 1);
  const fpp = startRemote('vanish', 2);
  const silent = startRemote('silent');
  try {
    for (const r of [os, fpp, silent]) await answers(r.ip);
    const [result] = await Promise.all([
      runJobs(request, [
        { id: 'os', type: 'upgradeOS', ip: os.ip, os: 'Pi-1.0.fppos' },
        { id: 'fpp', type: 'upgrade', ip: fpp.ip },
        { id: 'waiting', type: 'upgrade', ip: silent.ip, after: 'fpp' },
        { id: 'silent', type: 'upgrade', ip: silent.ip },
      ], 300_000),
      new Promise((r) => setTimeout(r, 5_000)).then(() => {
        for (const r of [os, fpp]) docker('network', 'disconnect', '-f', playerAddress().network, r.name);
      }),
    ]);
    for (const id of ['os', 'fpp', 'silent']) {
      expect(result(id).out, `${id}: the remote never answered`).toContain('fpp-tests: upgrading');
    }
    expect(result('os').ok, result('os').out).toBe(true);
    expect(result('os').out).toContain('Lost the connection');
    expect(result('fpp').ok, result('fpp').out).toBe(false);
    expect(result('fpp').out).toContain('Lost the connection');
    // Systems that update from one that failed are not started.
    expect(result('waiting').out).toContain('Skipped');
    expect(result('waiting').ok).toBe(false);
    expect(result('silent').out).not.toContain('Lost the connection');
    expect(result('silent').ok, result('silent').out).toBe(true);
  } finally {
    for (const r of [os, fpp, silent]) docker('rm', '-f', r.name);
  }
});

// Regression: any connection lost in an FPP upgrade was an upgrade that worked.
for (const [mode, ok] of [
  ['finished', true], ['still-building', true], ['failed', false], ['interrupted', false], ['no-fppd', false],
  // It lost power before logging the run, so the last one it knows is older.
  ['never-logged', false],
  // The run before was cut off, so this one has its runId.
  ['after-interrupted', true],
  // Its log was still open: cut off a moment before, or this run's own start.
  ['after-in-progress', true],
  // No START in the log it has (rotated or cleared): nothing says it finished.
  ['blank', false],
] as [string, boolean][]) {
  test(`an FPP upgrade whose connection is lost ${ok ? 'passes' : 'fails'} when the remote says "${mode}"`, async ({ request }) => {
    test.setTimeout(90_000);
    const remote = startRemote(mode);
    try {
      await answers(remote.ip);
      const { ok: passed, out } = (await runJobs(request, [{ id: 'u', type: 'upgrade', ip: remote.ip }], 60_000))('u');
      expect(passed, out).toBe(ok);
      expect(out).toContain('Lost the connection');
      if (mode === 'still-building') {
        expect(Number(inPlayer('curl', '-s', '-m', '5', `http://${remote.ip}/gets`)), 'it did not wait for the build').toBeGreaterThanOrEqual(3);
      }
    } finally {
      docker('rm', '-f', remote.name);
    }
  });
}

// What FPP's own updateActivity says, before and after the upgrade.
function activity() {
  return inPlayer('curl', '-s', '-m', '10', 'http://localhost/api/system/updateActivity').trim();
}

// A run of an update as the scripts log it; `lines` may kill it part-way.
function logRun(lines: string) {
  inPlayer('sh', '-c', `bash -c 'cd /opt/fpp/scripts && . ./common && . ./functions && startUpgradeLog fpp-update fpp-tests && ${lines}' || true`);
}

// Regression: after an update that was cut off without a reboot, the next
// one, which worked, has the same runId, and was failed when its connection
// was lost.
test('an FPP upgrade after one that was cut off passes, by the remote\'s own account', async ({ request }) => {
  test.setTimeout(90_000);
  const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';
  inPlayer('sh', '-c', `cp -p ${LOG} ${LOG}.fpp-tests 2>/dev/null; rm -f ${LOG}`);
  let remote: { name: string; ip: string } | undefined;
  try {
    // Killed part-way, a while ago.
    logRun('echo working && kill -9 $$');
    inPlayer('touch', '-d', '-20 min', LOG);
    const before = activity();
    logRun('echo "===== Upgrade Complete =====" && exit 0');
    const after = activity();
    // The control: what makes it hard.
    expect(JSON.parse(before), before).toMatchObject({ stale: true });
    expect(JSON.parse(after), after).toMatchObject({ stale: false, failed: false, runId: JSON.parse(before).runId });
    remote = startRemote('given', 0, before, after);
    await answers(remote.ip);
    const { ok, out } = (await runJobs(request, [{ id: 'u', type: 'upgrade', ip: remote.ip }], 60_000))('u');
    expect(out).toContain('Lost the connection');
    expect(ok, out).toBe(true);
  } finally {
    if (remote) docker('rm', '-f', remote.name);
    inPlayer('sh', '-c', `rm -f ${LOG}; if [ -e ${LOG}.fpp-tests ]; then mv ${LOG}.fpp-tests ${LOG}; fi`);
  }
});

// Regression: the pages that restart a remote's fppd, and the proxy the
// MultiSync page reads a remote's update log through, waited without end for
// a remote that took the connection and then said nothing.
test('restarting fppd on a remote that never answers ends', async ({ request }) => {
  test.setTimeout(180_000);
  const remote = startRemote('hang');
  try {
    await answers(remote.ip);
    const started = Date.now();
    const r = await request.get(`/restartRemoteFPPD.php?ip=${remote.ip}`, { timeout: 150_000 });
    expect(await r.text()).toContain('timed out waiting for fppd');
    expect(Date.now() - started).toBeLessThan(120_000);
  } finally {
    docker('rm', '-f', remote.name);
  }
});

test('reading the update log of a remote that never answers ends', async ({ request }) => {
  test.setTimeout(150_000);
  const remote = startRemote('hang', 1);
  try {
    await answers(remote.ip);
    const r = await request.get(`/api/remoteAction?ip=${remote.ip}&action=updateLog`, { timeout: 120_000 });
    expect(r.status()).toBe(502);
  } finally {
    docker('rm', '-f', remote.name);
  }
});
