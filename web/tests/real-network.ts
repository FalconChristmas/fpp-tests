// A suite run against a player that is not run-web.sh's container
// (PLAYWRIGHT_BASE_URL=http://<player>, scripts/web-recovery-on-device.sh) has
// no scripts/net_guard.py: whatever the tests make that player send -- MultiSync
// sync and commands (the Testing page's Test Start goes to every remote), its
// outputs' data, requests to the addresses tests give it -- goes onto its real
// network, a show's controllers included.  So such a run is refused unless it
// is asked for (FPP_TESTS_REAL_NETWORK=1, on a network kept for testing), and
// even then only while the player sends MultiSync nowhere.
import { container } from './container';

// The settings that decide where MultiSync goes (MultiSync.cpp,
// ReloadSyncDestinations / SendControlPacket).  MultiSyncUnicast ("all known
// remotes") defaults to on; MultiSyncEnabled with no method set sends multicast.
const SENDING = ['MultiSyncEnabled', 'MultiSyncUnicast', 'MultiSyncMulticast', 'MultiSyncBroadcast'];
const LISTS = ['MultiSyncRemotes', 'MultiSyncExtraRemotes'];

export const realNetwork = !container;

async function effective(baseURL: string, key: string): Promise<string> {
  const r = await fetch(`${baseURL}/api/settings/${key}`);
  if (!r.ok) throw new Error(`GET /api/settings/${key}: ${r.status}`);
  const j = (await r.json()) as { value?: unknown; default?: unknown };
  return String(j.value ?? j.default ?? '');
}

// The MultiSync send paths that are on: [] when it sends nowhere.
export async function multiSyncSendsTo(baseURL: string): Promise<string[]> {
  const on: string[] = [];
  for (const k of SENDING) {
    const v = await effective(baseURL, k);
    if (v !== '' && v !== '0') on.push(`${k}=${v}`);
  }
  for (const k of LISTS) {
    const v = (await effective(baseURL, k)).replace(/["',\s]/g, '');
    if (v) on.push(`${k}=${v}`);
  }
  return on;
}

export async function turnMultiSyncOff(baseURL: string) {
  for (const k of SENDING) {
    await fetch(`${baseURL}/api/settings/${k}`, { method: 'PUT', body: '0' });
  }
  for (const k of LISTS) {
    await fetch(`${baseURL}/api/settings/${k}`, { method: 'PUT', body: '' });
  }
}

export const HOW_TO_SILENCE =
  'Turn it off on that player first (Status/Control > MultiSync: uncheck "Enable MultiSync"; FPP Settings > ' +
  'MultiSync: no remotes, and multicast, broadcast and "all known remotes" unchecked), or run the suite through ' +
  'run-web.sh, whose player cannot reach past its Docker network.';

export async function refuseUnsafeRealNetwork(baseURL: string) {
  if (!realNetwork) return;
  if (process.env.FPP_TESTS_REAL_NETWORK !== '1') {
    throw new Error(
      `${baseURL} is not run-web.sh's player, so nothing stops what the tests make it send from reaching its ` +
      'network: MultiSync to other players (a show\'s controllers have been put into test mode this way), its ' +
      'outputs\' data, requests to the addresses tests give it. Run the suite through run-web.sh (with ' +
      'run-web.sh --serve, export the FPP_TESTS_WEB_CONTAINER it prints), or set FPP_TESTS_REAL_NETWORK=1 if ' +
      'that player is on a network kept for testing.');
  }
  const on = await multiSyncSendsTo(baseURL);
  if (on.length) {
    throw new Error(`${baseURL} sends MultiSync (${on.join(', ')}). ${HOW_TO_SILENCE}`);
  }
}
