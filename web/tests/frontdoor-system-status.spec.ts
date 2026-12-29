import type { APIRequestContext } from '@playwright/test';
import { test, expect } from './fixtures';
import { container, frontdoor, inPlayer } from './container';
import { putFile, setSettingInFile, snapshotSettings } from './settings-file';

// FPP 11's front door answers GET /api/system/status itself: fppd's status with
// the half PHP works out (interfaces, utilization, flags, a running update...),
// which it keeps and asks PHP for again when something it is made from has
// changed.  Starting PHP was most of what each poll cost on a small board.
//
// What it must not do is answer differently.  A query with an escape in it is
// still PHP's to answer, so both answers are there to compare.
//
// Added by: fpp 26d12655a; 8930cc651 asks PHP once a minute.

test.skip(!container || !frontdoor, "run-web.sh --frontdoor's player: the front door is FPP 11's");

const get = async (request: APIRequestContext, query = '') => {
  const r = await request.get(`/api/system/status${query}`, { timeout: 30_000 });
  expect(r.status()).toBe(200);
  expect(r.headers()['content-type']).toBe('application/json; charset=utf-8');
  return r.json();
};
const fromPhp = (request: APIRequestContext, query = '') => get(request, `${query || '?'}${query ? '&' : ''}php=%31`);

// The clock's, and the machine's from one moment to the next; and PHP makes an
// empty object an empty list.
const VOLATILE = /^(time|timeStr|timeStrFull|dateStr|uptime.*|systemUptime.*|CPU|Memory|Uptime|Free|rxPackets|sensors)$/;
function settled(v: any): any {
  if (Array.isArray(v)) return v.map(settled);
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort();
    return keys.length ? Object.fromEntries(keys.map((k) => [k, VOLATILE.test(k) ? typeof v[k] : settled(v[k])])) : [];
  }
  return v;
}

for (const query of ['', '?systemonly=1', '?simple', '?nonetwork', '?noplugins', '?systemonly&simple&nonetwork&noplugins']) {
  test(`the answer to "${query}" is PHP's`, async ({ request }) => {
    const ours = settled(await get(request, query));
    expect(ours).toEqual(settled(await fromPhp(request, query)));
    expect(Object.keys(ours.advancedView).length).toBeGreaterThan(10);
  });
}

test('a change is in the next answer', async ({ request }) => {
  const restore = snapshotSettings();
  const zip = '/home/fpp/media/crashes/fpp-tests-status.zip';
  const cfg = '/home/fpp/media/config/interface.eth0';
  const had = inPlayer('sh', '-c', `cat ${cfg} 2>/dev/null || true`);
  const eth0 = (s: any) => s.interfaces.find((i: any) => i.ifname === 'eth0');
  try {
    for (const flag of ['2', '0', '1']) {
      setSettingInFile('restartFlag', flag);
      expect((await get(request)).restartFlag).toBe(Number(flag));
    }
    setSettingInFile('HostDescription', 'told at once');
    expect((await get(request)).advancedView.HostDescription).toBe('told at once');

    const before = (await get(request)).warnings?.filter((w: string) => /crash report/.test(w)).length ?? 0;
    inPlayer('sh', '-c', `mkdir -p "$(dirname ${zip})" && echo x > ${zip}`);
    const warnings = (await get(request)).warnings.filter((w: string) => /crash report/.test(w));
    expect(warnings.length, JSON.stringify(warnings)).toBe(1);
    inPlayer('rm', '-f', zip);
    expect((await get(request)).warnings?.filter((w: string) => /crash report/.test(w)).length ?? 0).toBe(before);

    putFile(cfg, 'INTERFACE="eth0"\nPROTO="dhcp"\nPSK="not to be told"\n');
    const e = eth0(await get(request));
    expect(e.config).toEqual({ INTERFACE: 'eth0', PROTO: 'dhcp', PSKSet: true });

  } finally {
    restore();
    inPlayer('rm', '-f', zip);
    if (had) putFile(cfg, had);
    else inPlayer('rm', '-f', cfg);
  }
});

test('polls that find nothing changed do not each run PHP', async ({ request }) => {
  // PHP's half runs `ip` once: a stand-in that counts.
  const log = '/tmp/fpp-tests-ip.log';
  const runs = () => Number(inPlayer('sh', '-c', `wc -l < ${log}`));
  const ip = '/usr/sbin/ip';  // where PHP looks first
  inPlayer('mv', ip, `${ip}.fpp-tests`);
  try {
    putFile(ip, `#!/bin/sh\necho >> ${log}\nexec ${ip}.fpp-tests "$@"\n`);
    inPlayer('sh', '-c', `chmod 755 ${ip}; : > ${log}; chmod 666 ${log}`);
    for (let i = 0; i < 5; i++) await fromPhp(request);
    expect(runs(), 'the control: PHP runs it for each').toBe(5);
    await get(request);
    inPlayer('sh', '-c', `: > ${log}`);
    await Promise.all(Array.from({ length: 30 }, () => get(request)));
    expect(runs()).toBeLessThanOrEqual(2);

    // Nor do they as time passes, and what changes with it is still told.
    inPlayer('sh', '-c', `: > ${log}`);
    const cpu = new Set<number>();
    const until = Date.now() + 16_000;
    while (Date.now() < until) {
      cpu.add((await get(request)).advancedView.Utilization.CPU);
      await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(runs()).toBeLessThanOrEqual(1);
    expect(cpu.size, [...cpu].join(' ')).toBeGreaterThan(1);
  } finally {
    inPlayer('mv', '-f', `${ip}.fpp-tests`, ip);
    inPlayer('rm', '-f', log);
  }
});
