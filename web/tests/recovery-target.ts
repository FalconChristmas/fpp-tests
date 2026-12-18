import { execFileSync } from 'child_process';
import { container, inPlayer } from './container';
import { clearProxies, PROXY_CONF } from './proxy-controller';
import { SecondPlayer } from './second-player';

// The player the recovery tests (recovery-without-fppd.spec.ts) stop, freeze
// and crash the fppd of: a second player next to run-web.sh's, or, with
// FPP_TESTS_DEVICE, a real one over ssh (scripts/web-recovery-on-device.sh).

export interface RecoveryTarget {
  readonly label: string;
  // A command run on it as root; its stdout.
  sh(script: string): string;
  writeFile(path: string, content: string): void;
  // GET from its own Apache, parsed.
  get(path: string): any;
  stopFppd(): void;
  freezeFppd(): void;
  thawFppd(): void;
  // Start fppd (again); "running" once its API answers, "exited ..." if it
  // dies first, "timeout" if neither happens in time.
  startFppd(seconds: number): string;
  // Where the browser opens its pages: a path prefix under the suite's base URL.
  pagePrefix(): string;
  // Put back what the tests changed; whether its fppd ended healthy.
  finish(): { ok: boolean; detail: string };
}

// The ssh target, e.g. root@fppbbb.  Its fppd is stopped, frozen and crashed,
// so it must be a player kept for testing, not running a show.
export const device = process.env.FPP_TESTS_DEVICE || '';

export function newTarget(tag: string): RecoveryTarget {
  return device ? new DeviceTarget(device) : new PeerTarget(tag);
}

export function targetAvailable(): boolean {
  return !!(device || container);
}

function curlCode(t: { sh(s: string): string }, url: string): string {
  return t.sh(`curl -s -o /dev/null -w '%{http_code}' --max-time 3 '${url}' || true`).trim();
}

/////////////////////////////////////////////////////////////////////////////
// A second player in Docker (second-player.ts).  web_serve.py keeps its UI
// serving when fppd exits (FPP_TESTS_FPPD_MAY_EXIT), and
// scripts/fppd_respawn.py stands in for systemd.

class PeerTarget implements RecoveryTarget {
  readonly label: string;
  private peer: SecondPlayer;
  private proxied = false;

  constructor(tag: string) {
    this.label = `second player ${tag}`;
    this.peer = new SecondPlayer(tag).start(180_000, { FPP_TESTS_FPPD_MAY_EXIT: '1' });
    finishSetup(this);
    this.respawn('save');
  }

  sh(script: string): string {
    return this.peer.sh(script);
  }

  writeFile(path: string, content: string) {
    this.peer.writeFile(path, content);
  }

  get(path: string): any {
    return this.peer.get(path);
  }

  private respawn(...args: string[]): string {
    return this.sh(`python3 /tests/scripts/fppd_respawn.py ${args.join(' ')}`).trim();
  }

  stopFppd() {
    this.respawn('stop');
  }

  freezeFppd() {
    this.sh('kill -STOP $(pgrep -o -x fppd)');
  }

  thawFppd() {
    this.sh('kill -CONT $(pgrep -o -x fppd) || true');
  }

  startFppd(seconds: number): string {
    return this.respawn('start', String(seconds));
  }

  pagePrefix(): string {
    // The browser reaches it through the suite's player, as a MultiSync
    // remote is: the lines WriteProxyFile() (www/api/controllers/proxies.php)
    // writes for a host.
    const host = this.peer.address;
    const conf = `# D:fpp-tests peer\n` +
      `RewriteRule ^${host}$  ${host}/  [R,L]\n` +
      `RewriteRule ^${host}:([0-9]*)$  http://${host}:$1/  [P,L]\n` +
      `RewriteRule ^${host}:([0-9]*)/(.*)$  http://${host}:$1/$2  [P,L]\n` +
      `RewriteRule ^${host}/(.*)$  http://${host}/$1  [P,L]\n\n`;
    inPlayer('sh', '-c', `printf '%s' '${conf.replace(/'/g, "'\\''")}' > ${PROXY_CONF} && apache2ctl graceful`);
    this.proxied = true;
    return `/proxy/${host}`;
  }

  finish() {
    this.thawFppd();
    if (this.proxied) clearProxies();
    return this.peer.stop();
  }
}

// A fresh player sends every page to its setup wizard, so the pages would
// never run what they do.  Answer what the wizard asks, as its last steps
// save it (the jurisdiction, the privacy choices, their consent record, then
// the completion flag), as the suite's own player has.
function finishSetup(t: RecoveryTarget) {
  const answers: Record<string, string> = {
    LegalJurisdiction: 'US', ShareCrashData: '0', FetchVendorLogos: '0', SendVendorSerial: '0', statsPublish: 'Disabled',
  };
  const put = (k: string, v: string) =>
    t.sh(`curl -s -o /dev/null -w '%{http_code}' -X PUT --data-binary '${v}' http://127.0.0.1/api/settings/${k}`).trim();
  for (const [k, v] of Object.entries(answers)) {
    if (put(k, v) !== '200') throw new Error(`${t.label}: setting ${k} was not saved`);
  }
  t.writeFile('/tmp/fpp-tests-consent', JSON.stringify({ via: 'wizard', date: new Date().toISOString(), settings: answers }));
  const consent = t.sh("curl -s -X POST -H 'Content-Type: application/json' --data-binary @/tmp/fpp-tests-consent " +
    'http://127.0.0.1/api/privacy/consent');
  if (!consent.includes('"OK"')) throw new Error(`${t.label}: the consent record was not saved: ${consent}`);
  if (put('initialSetup-02', '1') !== '200') throw new Error(`${t.label}: the setup flag was not saved`);
  if (t.sh('curl -s http://127.0.0.1/index.php').includes('initialSetup.php?redirect=')) {
    throw new Error(`${t.label} still sends its pages to the setup wizard`);
  }
}

/////////////////////////////////////////////////////////////////////////////
// A real player over ssh: its own Apache, PHP and systemd-run fppd.  What the
// tests change on it is put back by finish(): the settings file, the overlay
// models, backups they made, files and plugins they left, and fppd running.

const MEDIA = '/home/fpp/media';
const KEEP = '/tmp/fpp-tests-recovery-keep';

class DeviceTarget implements RecoveryTarget {
  readonly label: string;

  constructor(private host: string) {
    this.label = host;
    // Refuse a player that is doing something: stopping fppd would end it.
    const status = this.sh("curl -s --max-time 5 http://127.0.0.1:32322/fppd/status || true");
    let state = '';
    try {
      state = JSON.parse(status).status_name;
    } catch {
      throw new Error(`${host}: fppd is not answering, so it cannot be put back as it was`);
    }
    if (state !== 'idle') throw new Error(`${host} is ${state}; the recovery tests stop its fppd`);
    if (this.sh('curl -s http://127.0.0.1/index.php').includes('initialSetup.php?redirect=')) {
      throw new Error(`${host} sends its pages to the setup wizard; finish it first`);
    }
    this.sh(`rm -rf ${KEEP} && mkdir -p ${KEEP} && cp -p ${MEDIA}/settings ${KEEP}/settings && ` +
      `{ [ ! -e ${MEDIA}/config/model-overlays.json ] || cp -p ${MEDIA}/config/model-overlays.json ${KEEP}/; } && ` +
      `ls -1 ${MEDIA}/config/backups 2>/dev/null > ${KEEP}/backups.list; ` +
      `ls -1 ${MEDIA}/crashes 2>/dev/null > ${KEEP}/crashes.list; true`);
    // The crash test crashes fppd on purpose: no report of it is to be sent
    // (fppd uploads one as it crashes when ShareCrashData is 1 or more).  The
    // settings file is put back afterwards, and the reports are removed.
    this.sh(`grep -q '^ShareCrashData' ${MEDIA}/settings && sed -i 's/^ShareCrashData = .*/ShareCrashData = "0"/' ${MEDIA}/settings ` +
      `|| echo 'ShareCrashData = "0"' >> ${MEDIA}/settings`);
  }

  sh(script: string): string {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', this.host, 'sh', '-s'],
      { input: script, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }

  writeFile(path: string, content: string) {
    execFileSync('ssh', ['-o', 'BatchMode=yes', this.host, `mkdir -p "$(dirname '${path}')" && cat > '${path}'`],
      { input: content });
  }

  get(path: string): any {
    return JSON.parse(this.sh(`curl -s --max-time 20 'http://127.0.0.1${path}'`));
  }

  private mainPid(): string {
    return this.sh('systemctl show -p MainPID --value fppd').trim();
  }

  stopFppd() {
    this.thawFppd();
    this.sh('systemctl stop fppd');
  }

  freezeFppd() {
    const pid = this.mainPid();
    if (!pid || pid === '0') throw new Error(`${this.host}: fppd is not running`);
    this.sh(`kill -STOP ${pid}`);
  }

  thawFppd() {
    this.sh('for p in $(pgrep -x fppd); do kill -CONT $p; done; true');
  }

  startFppd(seconds: number): string {
    // systemd restarts an fppd that dies (Restart=always); one that crashes
    // at once shows as a restart count going up, or as failed once the start
    // limit is reached.
    return this.sh(`systemctl reset-failed fppd 2>/dev/null; r0=$(systemctl show -p NRestarts --value fppd)
      systemctl restart fppd
      end=$(( $(date +%s) + ${seconds} )); ok=0
      while [ $(date +%s) -lt $end ]; do
        state=$(systemctl show -p ActiveState --value fppd); r=$(systemctl show -p NRestarts --value fppd)
        if [ "$state" = failed ] || [ "$r" -gt "$r0" ]; then echo "exited (systemd: $state, $r restarts)"; exit 0; fi
        if [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:32322/fppd/status)" = 200 ]; then
          ok=$((ok + 1)); [ $ok -ge 3 ] && { echo running; exit 0; }
        else ok=0; fi
        sleep 1
      done
      echo timeout`).trim();
  }

  pagePrefix(): string {
    // The suite's base URL is this player (PLAYWRIGHT_BASE_URL).
    return '';
  }

  finish() {
    this.thawFppd();
    this.sh('systemctl stop fppd');
    this.sh(`cp -p ${KEEP}/settings ${MEDIA}/settings
      if [ -e ${KEEP}/model-overlays.json ]; then cp -p ${KEEP}/model-overlays.json ${MEDIA}/config/;
      else rm -f ${MEDIA}/config/model-overlays.json; fi
      ls -1 ${MEDIA}/config/backups 2>/dev/null | grep -vxF -f ${KEEP}/backups.list | while read f; do
        rm -f "${MEDIA}/config/backups/$f"; done
      ls -1 ${MEDIA}/crashes 2>/dev/null | grep -vxF -f ${KEEP}/crashes.list | while read f; do
        rm -f "${MEDIA}/crashes/$f"; done
      rm -rf ${MEDIA}/plugins/fpp-tests-* ${MEDIA}/upload/fpp-tests-recovery.txt ${MEDIA}/config/fpp-tests-recovery.json
      rm -f /tmp/fpp-tests-body /tmp/fpp-tests-out /tmp/fpp-tests-consent /tmp/fpp-tests-crasher.c; true`);
    const state = this.startFppd(120);
    this.sh(`rm -rf ${KEEP}`);
    return { ok: state === 'running', detail: `${this.host}: fppd ${state} after the test` };
  }
}

export { curlCode };
