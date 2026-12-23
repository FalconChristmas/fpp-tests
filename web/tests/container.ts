import { execFileSync } from 'child_process';

// The container run-web.sh serves the UI from, for the tests that have to act
// from inside the player (a request from its own loopback) or put another
// host next to it.  Unset when the suite runs against any other player, and
// those tests skip.
export const container = process.env.FPP_TESTS_WEB_CONTAINER || '';
// The player serves its pages through its own front door (src/fpp-frontdoor,
// run-web.sh --frontdoor) instead of Apache.  Specs about Apache itself --
// its config, its upgrade steps -- skip.
export const frontdoor = !!process.env.FPP_TESTS_FRONTDOOR;
// The tree under test is FPP 11: it has the front door, whether or not that
// serves this run.  Not its version: until FPP 11 is on master, both say
// 10.x-master.  A spec about something only FPP 11 has skips without it, and on
// a player that is not run-web.sh's, where it can't be told.
export const fpp11 = !!container && execFileSync('docker', ['exec', container, 'sh', '-c',
  'test -d "$FPP_TREE/src" || exit 1; if [ -d "$FPP_TREE/src/frontdoor" ]; then echo yes; else echo no; fi'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'yes';
export const FPP11_ONLY = 'FPP 11 only';

export function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// A command run inside the player, as root; its stdout.
export function inPlayer(...cmd: string[]): string {
  return docker('exec', container, ...cmd);
}

// The player's own non-loopback IPv4 address and its Docker network.
export function playerAddress(): { ip: string; network: string } {
  const out = docker('inspect', '-f', '{{range $n, $v := .NetworkSettings.Networks}}{{$n}} {{$v.IPAddress}}{{"\\n"}}{{end}}', container);
  const [network, ip] = out.trim().split('\n')[0].split(' ');
  return { ip, network };
}

// Reload Apache gracefully and wait until the new configuration is the one
// answering (its config generation, on the player's own /server-status, has
// gone up).  The front door reads the files it is configured by again when
// they change, so there is nothing to reload or wait for.
export async function reloadApache(): Promise<void> {
  if (frontdoor) {
    return;
  }
  const generation = () => Number(/ParentServerConfigGeneration: (\d+)/.exec(
    inPlayer('curl', '-s', 'http://127.0.0.1/server-status?auto'))?.[1] ?? NaN);
  const before = generation();
  if (Number.isNaN(before)) {
    throw new Error("Apache's /server-status?auto gave no config generation");
  }
  inPlayer('apache2ctl', 'graceful');
  const deadline = Date.now() + 10_000;
  while (!(generation() > before)) {
    if (Date.now() > deadline) {
      throw new Error(`Apache's config generation stayed at ${before} after a graceful reload`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
