import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, inPlayer, playerAddress } from './container';
import { snapshotSettings } from './settings-file';

// What the update, branch and version pages say when the script they run
// reports a failure, and what MultiSync's Change Branch job makes of a
// remote's.  (The scripts' own exit statuses: test_update_results.py.)
// The fixes: 50744dbaa (update), d7bf247ec (version), f0bd2b80c (branch, and
// MultiSync's Change Branch).
//
// The scripts are replaced by ones that only print and exit, for the length
// of a test: the real ones rebuild FPP.

test.skip(!container, 'replaces scripts inside the run-web.sh container');

const LOG = '/home/fpp/media/logs/fpp_system_upgrades.log';

function replaceScript(name: string, body: string) {
  const path = `/opt/fpp/scripts/${name}`;
  inPlayer('sh', '-c', `cp -p ${path} ${path}.fpp-tests && echo ${Buffer.from(body).toString('base64')} | base64 -d > ${path} && chmod 755 ${path}`);
  return () => inPlayer('sh', '-c', `mv ${path}.fpp-tests ${path}`);
}

const exits = (status: number) => `#!/bin/sh\necho "fpp-tests: exiting ${status}"\nexit ${status}\n`;

test.describe('pages', () => {
  let restoreSettings: () => void;
  test.beforeEach(() => { restoreSettings = snapshotSettings(); });
  test.afterEach(() => restoreSettings());

  test('an update whose config step failed is reported failed, with FPP restarted', async ({ request }) => {
    // Regression: git_pull ignored upgrade_config's status, so the update
    // ended "Upgrade Complete".  It exits 5 for that now: the new code is
    // built, so FPP is restarted, but the update did not all work.
    test.setTimeout(120_000);
    const RESTARTED = '/tmp/fpp-tests-fppd-restart-ran';
    inPlayer('sh', '-c', `cp -p ${LOG} ${LOG}.fpp-tests 2>/dev/null; rm -f ${LOG} ${RESTARTED}`);
    const restores = [
      replaceScript('git_pull', `#!/bin/bash
BINDIR=$(cd $(dirname $0) && pwd)
. \${BINDIR}/common
. \${BINDIR}/functions
startUpgradeLog "fpp-update" "fpp-tests"
echo "fpp-tests: exiting 5"
exit 5
`),
      replaceScript('fppd_restart', `#!/bin/sh\ntouch ${RESTARTED}\nexit 0\n`),
    ];
    try {
      const out = await (await request.post('/manualUpdate.php?wrapped=1', { timeout: 90_000 })).text();
      expect(out).toContain('fpp-tests: exiting 5');
      // At the start of a line, where MultiSync's upgrade job looks for it.
      expect(out, out).toMatch(/^Upgrade FAILED\b.*configuration step/m);
      expect(out, out).not.toContain('Upgrade Complete');
      expect(inPlayer('sh', '-c', `test -e ${RESTARTED} && echo ran || echo not`).trim(), 'fppd was not restarted').toBe('ran');
      const activity = await (await request.get('/api/system/updateActivity')).json();
      expect(activity.inProgress, JSON.stringify(activity)).toBe(false);
      expect(activity.failed, JSON.stringify(activity)).toBe(true);
    } finally {
      for (const restore of restores) restore();
      inPlayer('rm', '-f', LOG, RESTARTED, '/home/fpp/media/tmp/fppd_restarted');
      inPlayer('sh', '-c', `if [ -e ${LOG}.fpp-tests ]; then mv ${LOG}.fpp-tests ${LOG}; fi`);
    }
  });

  // [exit status, what the page says, what it must not]
  const CASES: [number, RegExp | null][] = [
    [0, null],
    [1, /FAILED\. +FPP may not be on the (branch|version) you chose/],
    [3, /FAILED\. +The (branch|version) was changed, but FPP could not be built/],
    [5, /FAILED at a configuration step\. +The (branch|version) was changed/],
  ];
  for (const [status, says] of CASES) {
    test(`a branch switch that exits ${status}`, async ({ request }) => {
      // Past the page's own time limit, so that a hang still restores the script.
      test.setTimeout(90_000);
      const restore = replaceScript('git_branch', exits(status));
      try {
        const out = await (await request.post('/changebranch.php?branch=master', { timeout: 60_000 })).text();
        expect(out).toContain(`fpp-tests: exiting ${status}`);
        if (says) {
          expect(out).toMatch(says);
          expect(out, 'not at the start of a line, where MultiSync looks').toMatch(/^Branch change FAILED\b/m);
        } else {
          expect(out).not.toContain('FAILED');
        }
      } finally {
        restore();
      }
    });

    test(`a version switch that exits ${status}`, async ({ request }) => {
      test.setTimeout(150_000);
      const restore = replaceScript('git_checkout_version', exits(status));
      try {
        for (const wrapped of ['', '&wrapped=1']) {
          const out = await (await request.post(`/gitCheckoutVersion.php?version=HEAD${wrapped}`, { timeout: 60_000 })).text();
          expect(out).toContain(`fpp-tests: exiting ${status}`);
          // Regression: "Switch complete" whatever the script did.
          if (says) {
            expect(out).toMatch(says);
            expect(out).not.toContain('Switch complete');
          } else {
            expect(out).toContain('Switch complete');
            expect(out).not.toContain('FAILED');
          }
        }
      } finally {
        restore();
      }
    });
  }
});

// A remote as MultiSync's Change Branch job sees it.  Each mode is a remote
// answering changebranch.php as an FPP release does (its version, the page,
// the branch it is on afterwards); "dropped" ones close the connection
// part-way, as a restart of their web server does, "no-answer" ones without
// answering at all, and "down" ones never get fppd back.
const REMOTE = `
import http.server, json, sys
SCRIPT = "<script>window.scrollTo(0, document.body.scrollHeight);</script>"
NEW = "10.x-master-3600-gabcdef0"
INVALID = "Invalid Branch Name: v2 for remote: origin\\n"
MODES = {
    "ok": (NEW, 200, "fpp-tests: switched\\n", "v2"),
    "failed": (NEW, 200, "fpp-tests: git\\n\\nBranch change FAILED.  FPP may not be on the branch you chose.  See the errors above, then try again.\\n\\n====\\n</pre>\\n", "v1"),
    "config-step": (NEW, 200, "fpp-tests: git\\n\\nBranch change FAILED at a configuration step.  The branch was changed\\n", "v2"),
    "busy": (NEW, 409, "Another FPP update is already running\\n", "v1"),
    "invalid": (NEW, 200, "fpp-tests: git\\n" + INVALID, "v1"),
    "dropped-switched": (NEW, 200, "fpp-tests: git\\n", "v2"),
    "dropped-not-switched": (NEW, 200, "fpp-tests: git\\n", "v1"),
    "build-10.6": ("10.6", 200, "fpp-tests: git\\nERROR: build failed (rc=2) -- branch was switched\\n", "v2"),
    "ok-10.1": ("10.1", 200, "fpp-tests: git\\n", "v2"),
    "silent-10.4": ("10.4", 200, "fpp-tests: git\\n", "v1"),
    "ok-10.0": ("10.0", 200, "fpp-tests: git\\n", "v2"),
    "ok-9.5": ("9.5.3", 200, "fpp-tests: git\\n" + SCRIPT + "switched\\n" + SCRIPT, "v2"),
    "invalid-9.5": ("9.5.3", 200, "fpp-tests: git\\n" + SCRIPT + INVALID + SCRIPT, "v1"),
    "silent-9.5": ("9.5.3", 200, "fpp-tests: git\\n" + SCRIPT + "switched\\n" + SCRIPT, "v1"),
    "refused-9.5": ("9.5.3", 403, "fpp-tests: refused\\n", "v1"),
    "no-answer-9.5": ("9.5.3", 200, "", "v1"),
    "ok-unknown": ("", 200, "fpp-tests: switched\\n", "v2"),
    "ok-10.x-master-1400": ("10.x-master-1400-gabcdef0", 200, "fpp-tests: git\\n", "v2"),
    "ok-10.x-master-1412": ("10.x-master-1412-gabcdef0", 200, "fpp-tests: git\\n", "v2"),
    "ok-10.x": ("10.x", 200, "fpp-tests: git\\n", "v2"),
    "dropped-down": (NEW, 200, "fpp-tests: git\\n", "v1"),
}
mode = sys.argv[1]
version, status, page, branch = MODES[mode]
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def answer(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n:
            self.rfile.read(n)
        path = self.path.split("?")[0]
        code, body, extra = 200, b"{}", 0
        if path == "/seen":
            body = json.dumps(seen).encode()
        else:
            seen.append(path)
        if path == "/changebranch.php" and mode.startswith("no-answer"):
            self.close_connection = True
            return
        if path == "/changebranch.php":
            code, body = status, page.encode()
            extra = 100 if mode.startswith("dropped") else 0
        elif path == "/api/fppd/status" and mode.endswith("-down"):
            code = 503
        elif path == "/api/system/info":
            body = json.dumps({"Version": version, "Branch": branch}).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(body) + extra))
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = answer
    def log_message(self, *a):
        pass
http.server.ThreadingHTTPServer(("0.0.0.0", 80), H).serve_forever()
`;

async function runJob(request: APIRequestContext, job: object) {
  const r = await request.post('/streamRemoteJobs.php', {
    headers: { 'Content-Type': 'application/json' },
    data: JSON.stringify({ jobs: [job] }),
    timeout: 90_000,
  });
  const lines = (await r.text()).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { done: lines.find((l) => l.done), out: lines.filter((l) => l.out).map((l) => l.out).join('') };
}

test.describe('MultiSync change branch job', () => {
  // Regression: any page answered with a 200 was a branch change that
  // worked, and the job stopped every remote's fppd before the remote had
  // accepted the switch, so a refused one interrupted its show.
  // [mode, the job passes, its fppd is stopped first]
  const MODES: [string, boolean, boolean][] = [
    ['ok', true, false], ['failed', false, false], ['config-step', false, false], ['busy', false, false],
    ['invalid', false, false], ['dropped-switched', true, false], ['dropped-not-switched', false, false],
    ['build-10.6', false, false], ['ok-10.1', true, false],
    // An FPP before the failure was reported: only its branch tells.
    ['silent-10.4', false, false],
    // Before 10.1 systemd restarts the fppd git_branch stops, and the old one
    // can go on running through the switch, so those are stopped first.
    ['ok-10.0', true, true], ['ok-9.5', true, true], ['invalid-9.5', false, true], ['silent-9.5', false, true],
    ['refused-9.5', false, true], ['no-answer-9.5', false, true],
    // A master build from before the fix, by its count past 10.x-master, and the first with it.
    ['ok-10.x-master-1400', true, true], ['ok-10.x-master-1412', true, false], ['ok-10.x', true, false],
    // One whose version can't be read keeps its fppd running.
    ['ok-unknown', true, false],
    ['dropped-down', false, false],
  ];
  for (const [mode, ok, stopped] of MODES) {
    test(`a remote answering "${mode}" ${ok ? 'passes' : 'fails'}`, async ({ request }) => {
      test.setTimeout(120_000);
      const name = `fpp-tests-branch-${mode.replace(/\./g, '-')}-${process.pid}`;
      const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
      docker('run', '-d', '--rm', '--network', playerAddress().network, '--name', name, image, 'python3', '-c', REMOTE, mode);
      try {
        const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).trim();
        await expect.poll(() => inPlayer('sh', '-c', `curl -s -m 2 http://${ip}/seen || true`), { timeout: 15_000 }).toBe('[]');
        const { done, out } = await runJob(request, { id: 'b', type: 'changeBranch', ip, branch: 'v2', remote: 'origin' });
        expect(done, out).toEqual({ id: 'b', done: true, ok });
        const seen: string[] = JSON.parse(inPlayer('curl', '-s', '-m', '5', `http://${ip}/seen`));
        const start = stopped ? ['/api/system/info', '/api/system/fppd/stop', '/changebranch.php'] : ['/api/system/info', '/changebranch.php'];
        expect(seen.slice(0, start.length)).toEqual(start);
        if (mode === 'busy' || mode === 'invalid') {
          expect(seen, 'the job went on after the remote refused').toEqual(start);
        }
        // Regression: a remote whose fppd the job stopped, and which then
        // refused the switch or never answered, got it back 15 s later or not at all.
        if (['invalid-9.5', 'refused-9.5', 'no-answer-9.5'].includes(mode)) {
          expect(seen[start.length], 'its fppd was not started again').toBe('/api/system/fppd/restart');
        }
        if (mode === 'dropped-down') {
          expect(out).toContain('It may still be switching');
        }
      } finally {
        docker('rm', '-f', name);
      }
    });
  }
});
