import { test, expect } from './fixtures';
import http from 'http';
import { container, frontdoor, inPlayer, playerAddress } from './container';
import { writeFile } from './pw-helpers';
import { exists, putFile, readFile, setSettingInFile, settingInFile, snapshotSettings } from './settings-file';
import {
  MEDIA, PROXY_CONF, apacheSystemctl, clearProxies, noLeases, offerLeases, realSystemctl, startController,
  stopController,
} from './proxy-controller';

// What /proxy/<host>/ reaches: the rules in etc/apache2.site, the proxies the
// Proxies page saves (www/api/controllers/proxies.php writes them to
// config/proxy-config.conf) and the DHCP server's subnet (fppinit writes
// config/dhcp-proxy-config.conf).  The receiving end is the real thing each
// time: the player's Apache, reloaded the way the API or fppinit reloads it,
// forwarding to a controller on the player's network (proxy-controller.ts).

test.skip(!container, 'puts a controller next to the run-web.sh container');

let ctl = '';
test.beforeAll(() => {
  ctl = startController();
});
test.afterAll(() => {
  stopController();
  noLeases();
  realSystemctl();
  clearProxies();
});
test.beforeEach(() => {
  noLeases();
  realSystemctl();
  clearProxies();
});

// From outside the player on a connection of its own, redirects not followed.
function get(path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const base = test.info().project.use.baseURL!;
  return new Promise((resolve, reject) => {
    http.get(new URL(path, base), { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    }).on('error', reject);
  });
}

// What /proxy/<path> gets back: the controller's answer, or Apache's status.
async function reached(path: string): Promise<string> {
  const r = await get(`/proxy/${path}`);
  return r.status === 200 ? r.body : `HTTP ${r.status}`;
}

async function save(request: any, proxies: Array<{ host: string; description?: string }>) {
  const r = await request.post('/api/proxies', { data: proxies });
  expect(r.status(), await r.text()).toBe(200);
  return r;
}

test('a controller\'s API on the private network is reached through /proxy unconfigured', async () => {
  // Regression: 52f75a766 ("refactor proxy apache rules to move away from
  // .htaccess and fix broken access").  The /proxy rules lived in an
  // .htaccess that "AllowOverride None" never read, so nothing under /proxy
  // was proxied.  The site config now proxies /api of any private address.
  expect(await reached(`${ctl}/api/fpp-tests`)).toBe('controller:80:/api/fpp-tests');
  // The rest of an unconfigured device stays shut.
  expect(await reached(`${ctl}/fpp-tests`)).toBe('HTTP 404');
});

test('a saved controller\'s bare /api reaches it as /api, not /api/', async ({ request }) => {
  // Regression: 8cfd748ca (fpp, apache), FPP issue #3263.  Its raw-path
  // /proxy/<private address>/api rules, ahead of the saved proxies' own
  // rules, also took a bare /api and passed it on as /api/.  A Falcon V5's UI
  // posts its status to /proxy/<ip>/api and the controller answers /api/
  // with a 404, so its page showed "error in http response".  451411658 had
  // fixed the same thing once by putting the saved proxies' rules first.
  await save(request, [{ host: ctl }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`)).toBe('controller:80:/fpp-tests');
  expect(await reached(`${ctl}/api`)).toBe('controller:80:/api');
  expect(await reached(`${ctl}/api?fpp-tests=1`)).toBe('controller:80:/api?fpp-tests=1');
  // The control: /api/<path> still goes on as the client escaped it.
  expect(await reached(`${ctl}/api/fpp-tests%2Bb`)).toBe('controller:80:/api/fpp-tests%2Bb');
});

test('upgrade 173 brings a site that sends a bare /api on as /api/ up to the shipped one', async ({ request }) => {
  test.skip(frontdoor, "Apache's deployed site: the front door reads the tree's own");
  // The stale site is the shipped one with 8cfd748ca's rules as they were.
  // The step reloads Apache gracefully itself (systemd answered by a
  // stand-in that reloads the real Apache), and asks for no reboot.
  const SITE = '/etc/apache2/sites-enabled/000-default.conf';
  const shipped = readFile('/opt/fpp/etc/apache2.site');
  const stale = shipped.replace(/^ *RewriteCond %\{HTTP:Upgrade\} !websocket \[NC(,OR)?\]\n( *RewriteCond %\{HTTP:Connection\} !upgrade \[NC\]\n)?/gm, '').replace(/(RewriteCond %\{THE_REQUEST\} .*?\/api)\/\(/g, '$1/?(')
    .replace(/(RewriteRule .*?\/api)\/(\(\.\*\)\$ http:\/\/%1\/api\/)/g, '$1/?$2');
  const bare = (site: string) => site.match(/\/api\/\?\(/g)?.length ?? 0;
  expect(bare(stale) - bare(shipped), 'the stale site was not made').toBe(6);
  expect(stale).not.toContain('!websocket');
  const restoreSettings = snapshotSettings();
  const had = exists(SITE);
  const saved = had ? readFile(SITE) : '';
  try {
    await save(request, [{ host: ctl }]);
    putFile(SITE, stale);
    inPlayer('apache2ctl', 'graceful');
    // The control: the stale site sends a bare /api on as /api/.
    await expect.poll(() => reached(`${ctl}/api`), { timeout: 10_000 }).toBe('controller:80:/api/');

    setSettingInFile('rebootFlag', '0');
    apacheSystemctl();
    const out = inPlayer('sh', '-c', 'bash /opt/fpp/upgrade/173/upgrade.sh 2>&1; echo rc=$?');
    expect(out).toContain('rc=0');
    expect(out).toContain('Apache configuration reloaded successfully.');
    expect(readFile(SITE), 'the deployed site is not the shipped one').toBe(shipped);
    expect(settingInFile('rebootFlag'), 'the step asked for a reboot').toBe('0');
    expect(inPlayer('sh', '-c', 'apache2ctl -t 2>&1; echo rc=$?')).toContain('rc=0');
    await expect.poll(() => reached(`${ctl}/api`), { timeout: 10_000 }).toBe('controller:80:/api');

    // Idempotent: run again (a re-run upgrade, or a player that already had
    // the shipped site), it changes nothing and still reloads cleanly.
    const again = inPlayer('sh', '-c', 'bash /opt/fpp/upgrade/173/upgrade.sh 2>&1; echo rc=$?');
    expect(again).toContain('rc=0');
    expect(again).toContain('Apache configuration reloaded successfully.');
    expect(readFile(SITE), 'a second run changed the site').toBe(shipped);
    expect(settingInFile('rebootFlag'), 'a second run asked for a reboot').toBe('0');
    await expect.poll(() => reached(`${ctl}/api`), { timeout: 10_000 }).toBe('controller:80:/api');
  } finally {
    restoreSettings();
    if (had) putFile(SITE, saved);
    inPlayer('apache2ctl', 'graceful');
    await expect.poll(async () => (await get('/api/fppd/version')).status, { timeout: 10_000 }).toBe(200);
  }
});

test('upgrade 174 runs all of upgrade 173 for a player that had only part of it', async ({ request }) => {
  test.skip(frontdoor, "Apache's deployed site: the front door reads the tree's own");
  // Regression: 26f2982d3 (#3263).  v10.6 took only the site push of
  // upgrade 173 (e80770217), so a 10.6.x player is already at 173 and would
  // skip master's 173 with its saved proxy list rewrite.  Upgrade 174 runs
  // 173 again.  The player here has an older site and a saved proxy list
  // written before the rewrite (its rule without NE).
  const SITE = '/etc/apache2/sites-enabled/000-default.conf';
  const shipped = readFile('/opt/fpp/etc/apache2.site');
  const restoreSettings = snapshotSettings();
  const had = exists(SITE);
  const saved = had ? readFile(SITE) : '';
  try {
    await save(request, [{ host: ctl }]);
    putFile(PROXY_CONF, readFile(PROXY_CONF).replace(/\[P,L,NE\]/g, '[P,L]'));
    expect(readFile(PROXY_CONF), 'the stale proxy list was not made').not.toContain('NE]');
    putFile(SITE, shipped + '\n# fpp-tests: an older site\n');
    setSettingInFile('rebootFlag', '0');
    apacheSystemctl();
    const out = inPlayer('sh', '-c', 'bash /opt/fpp/upgrade/174/upgrade.sh 2>&1; echo rc=$?');
    expect(out).toContain('rc=0');
    expect(out).toContain('Proxy list rewritten');
    expect(readFile(SITE), 'the deployed site is not the shipped one').toBe(shipped);
    expect(readFile(PROXY_CONF), 'the saved proxy list was not rewritten').toContain('NE]');
    expect(settingInFile('rebootFlag'), 'the step asked for a reboot').toBe('0');
    await expect.poll(() => reached(`${ctl}/fpp-tests%2Bb`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests%2Bb');
  } finally {
    restoreSettings();
    if (had) putFile(SITE, saved);
    inPlayer('apache2ctl', 'graceful');
    await expect.poll(async () => (await get('/api/fppd/version')).status, { timeout: 10_000 }).toBe(200);
  }
});

test('/proxy/<address> with no slash is sent to /proxy/<address>/, configured or not', async ({ request }) => {
  // Regression: 52f75a766 added the redirect; bae9ea1ba ("Move the last "/"
  // check before the configured proxies as well") put it ahead of the saved
  // proxies, whose own "^<host>$ <host>/ [R]" rule redirected to the
  // directory's file path (/opt/fpp/www/proxy/<host>/).
  let r = await get(`/proxy/${ctl}`);
  expect(r.status).toBe(301);
  expect(new URL(r.headers.location!, 'http://x').pathname).toBe(`/proxy/${ctl}/`);
  await save(request, [{ host: ctl }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`)).toBe('controller:80:/fpp-tests');
  r = await get(`/proxy/${ctl}`);
  expect(r.status).toBe(301);
  expect(new URL(r.headers.location!, 'http://x').pathname).toBe(`/proxy/${ctl}/`);
});

test('a saved proxy reaches the controller\'s other ports too', async ({ request }) => {
  // Regression: bde95aa80 ("Configured proxies can also proxy stuff on other
  // ports (like 4200 for shellinabox)"): only port 80 was proxied.
  await save(request, [{ host: ctl }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`)).toBe('controller:80:/fpp-tests');
  expect(await reached(`${ctl}:8080/fpp-tests`)).toBe('controller:8080:/fpp-tests');
  expect(await reached(`${ctl}:8080`)).toBe('controller:8080:/');
});

test('saving proxies answers JSON, and Apache serves the new list', async ({ request }) => {
  // Regression: 662a74f89 ("prevent apache reload echoing out status on api
  // call").  The reload's "Apache configuration reloaded successfully." went
  // out ahead of the JSON answer, which the page could not parse.  The reload
  // goes through scripts/common as on a device (systemd answered by a
  // stand-in that reloads the real Apache).
  apacheSystemctl();
  const r = await save(request, [{ host: ctl, description: 'fpp-tests' }]);
  const text = await r.text();
  expect(() => JSON.parse(text), text).not.toThrow();
  expect(JSON.parse(text)).toEqual([{ host: ctl, description: 'fpp-tests' }]);
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
});

test('a saved proxy is listed once', async ({ request }) => {
  // Regression: e7a76634f ("Fix a bunch of issues with proxies and dhcp
  // server").  Since bde95aa80 each saved host has rules for "<host>:$1",
  // and LoadProxyList() skipped only a host of exactly "$1": every host came
  // back three times, twice as "<host>:$1", and the next save wrote those too.
  await save(request, [{ host: ctl, description: 'fpp-tests' }]);
  expect(await (await request.get('/api/proxies')).json()).toEqual([{ host: ctl, description: 'fpp-tests', pending: false }]);
  await save(request, (await (await request.get('/api/proxies')).json()));
  expect(await (await request.get('/api/proxies')).json()).toEqual([{ host: ctl, description: 'fpp-tests', pending: false }]);
});

test('only the saved hosts and the DHCP clients are proxied', async ({ request }) => {
  // Regression: 22170d524 ("fix proxy logic to ensure only defined and dhcp
  // hosts work as proxies").  The saved file ended in a catch-all
  // "^(.*)/(.*)$ http://$1/$2 [P]", so /proxy/ reached any host at all,
  // and a DHCP client was reached only through that.  Now each saved host
  // and each offered lease gets rules of its own, and nothing else does.
  const other = '192.0.2.50';
  await save(request, [{ host: other }]);
  inPlayer('apache2ctl', 'graceful');
  // The control: the saved host's rules are live.
  await expect.poll(() => inPlayer('cat', PROXY_CONF)).toContain(`^${other}/(.*)$`);
  expect(await reached(`${ctl}/fpp-tests`), 'an unsaved host was proxied').toBe('HTTP 404');

  offerLeases([ctl]);
  await save(request, [{ host: other }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
});

test('the DHCP leases are listed, pending until the list is saved', async ({ request }) => {
  // Regression: 1cc724483 ("Return DHCP leases in api/proxies") listed the
  // leases this player's DHCP server offered; cb15a4e1a ("add warning if new
  // dhcp client is detected but not currently in allowed proxy list") marks
  // one that the saved file does not have yet as pending.
  const pending = '172.31.254.9';
  await save(request, [{ host: ctl }]);
  offerLeases([ctl, pending]);
  const list = await (await request.get('/api/proxies')).json();
  expect(list).toEqual([
    { host: ctl, description: '', dhcp: true, pending: false },
    { host: pending, description: '', dhcp: true, pending: true },
  ]);
});

test('the DHCP server\'s subnet is proxied as fppinit writes it', async () => {
  // Regression: e7a76634f.  For an interface running FPP's DHCP server,
  // fppinit writes config/dhcp-proxy-config.conf with rules for its /24, and
  // the site config includes it, so a DHCP client is reached before anyone
  // saves it on the Proxies page.  The real fppinit setupNetwork writes it
  // here (for a made-up interface whose address is in the controller's /24),
  // and reloads Apache through systemd (the stand-in).
  apacheSystemctl();
  const net = playerAddress().ip.split('.').slice(0, 3).join('.');
  const iface = `${MEDIA}/config/interface.eth9`;
  writeFile(iface, `INTERFACE="eth9"\nPROTO="static"\nADDRESS="${net}.1"\nNETMASK="255.255.255.0"\nDHCPSERVER="1"\n`);
  try {
    expect(await reached(`${ctl}/fpp-tests`)).toBe('HTTP 404');
    inPlayer('sh', '-c', 'timeout 120 /opt/fpp/src/fppinit setupNetwork > /dev/null 2>&1 || true');
    expect(inPlayer('sh', '-c', `cat ${MEDIA}/config/dhcp-proxy-config.conf 2>/dev/null || true`)).toContain(`^${net}.`);
    await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
  } finally {
    inPlayer('sh', '-c', `rm -f ${iface} ${MEDIA}/config/dhcp-proxy-config.conf /etc/systemd/network/10-eth9.network; apache2ctl graceful`);
  }
});

// What a WebSocket opened to /proxy/<path> gets: the controller's first
// message, "refused" or "timed out".  Opened in the browser, as a live view
// is (the runner's Node has no WebSocket before 22); a page of the player's
// own gives it the origin.
async function wsMessage(page: any, path: string): Promise<string> {
  await page.goto('/api/system/info');
  return page.evaluate(
    ([p]: string[]) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://${location.host}${p}`);
      const timer = setTimeout(() => resolve('timed out'), 10_000);
      ws.onmessage = (e) => { clearTimeout(timer); ws.close(); resolve(String(e.data)); };
      ws.onerror = () => { clearTimeout(timer); resolve('refused'); };
    }),
    [`/proxy/${path}`],
  );
}

test('a WebSocket through /proxy reaches the controller', async ({ page, request }) => {
  // Regression: 0f6e2bca4 ("fix websocket handling in proxies").  The
  // upgrade rule matched only one-character hosts and paths, and sent them to
  // this player's own Host: an ESPixelStick's or WLED's live view through
  // /proxy never connected.  (Saved first: since 55bed7563 only a proxied
  // host is reached.)
  await save(request, [{ host: ctl }]);
  inPlayer('apache2ctl', 'graceful');
  expect(await wsMessage(page, `${ctl}/ws`)).toBe('controller:80:/ws');
});

test('a WebSocket reaches only a proxied host', async ({ page, request }) => {
  // Regression: 55bed7563.  One rule passed a WebSocket on to any IPv4
  // address but loopback, saved or not, internet included: /proxy is not
  // behind the UI password, so the player was a WebSocket relay for anyone
  // who could reach its web UI.  Plain requests already reached only the
  // saved hosts and the DHCP clients.
  expect(await reached(`${ctl}/fpp-tests`), 'the control: plain requests to an unsaved host').toBe('HTTP 404');
  expect(await wsMessage(page, `${ctl}/ws`), 'an unsaved host').not.toContain('controller:');
  offerLeases([ctl]);
  await save(request, [{ host: '192.0.2.50' }]);
  inPlayer('apache2ctl', 'graceful');
  expect(await wsMessage(page, `${ctl}/ws`), 'a DHCP client').toBe('controller:80:/ws');
});

test('a WebSocket reaches a proxy saved by name, and its other ports', async ({ page, request }) => {
  // Regression: 55bed7563.  The WebSocket rule took a bare address only: a
  // proxy saved by name, or reached on another port, had its pages proxied
  // and its live view not.
  inPlayer('sh', '-c', `grep -v fpp-tests-controller /etc/hosts > /tmp/hosts; echo '${ctl} fpp-tests-controller' >> /tmp/hosts; cat /tmp/hosts > /etc/hosts`);
  try {
    await save(request, [{ host: 'fpp-tests-controller' }]);
    inPlayer('apache2ctl', 'graceful');
    expect(await reached('fpp-tests-controller/fpp-tests'), 'the control: its pages').toBe('controller:80:/fpp-tests');
    expect(await wsMessage(page, 'fpp-tests-controller/ws')).toBe('controller:80:/ws');
    expect(await wsMessage(page, 'fpp-tests-controller:8080/ws')).toBe('controller:8080:/ws');
  } finally {
    inPlayer('sh', '-c', 'grep -v fpp-tests-controller /etc/hosts > /tmp/hosts; cat /tmp/hosts > /etc/hosts');
  }
});

test('a loopback proxy gets no WebSocket rule', async ({ request }) => {
  // Regression: 55bed7563.  /proxy is not behind the UI password, and a
  // request proxied back to this player arrives from a local address; the
  // catch-all rule refused 127.x and 0.x, and the per-host rules refuse every
  // way of naming loopback: by name, a numeric form the resolver reads as
  // 127.0.0.1, and a name /etc/hosts gives a loopback address.
  inPlayer('sh', '-c', "grep -v fpp-tests-self /etc/hosts > /tmp/hosts; echo '127.0.1.1 fpp-tests-self' >> /tmp/hosts; cat /tmp/hosts > /etc/hosts");
  try {
    const hosts = ['localhost', '127.0.0.1', '0.0.0.0', '2130706433', '0x7f.1', 'fpp-tests-self', ctl];
    await save(request, hosts.map((host) => ({ host })));
    const conf = inPlayer('cat', PROXY_CONF);
    for (const h of hosts.slice(0, -1)) {
      expect(conf, h).toContain(`http://${h}/`);
      expect(conf, h).not.toContain(`ws://${h}`);
    }
    expect(conf, 'the control: a LAN host').toContain(`ws://${ctl}/`);
  } finally {
    inPlayer('sh', '-c', 'grep -v fpp-tests-self /etc/hosts > /tmp/hosts; cat /tmp/hosts > /etc/hosts');
  }
});

test('a WebSocket reaches the DHCP server\'s subnet, not the player on it', async ({ page }) => {
  // Regression: 55bed7563.  fppinit's rules for the DHCP server's subnet now
  // carry a WebSocket rule of their own, which leaves out the player's own
  // address on the subnet.
  apacheSystemctl();
  const net = playerAddress().ip.split('.').slice(0, 3).join('.');
  const iface = `${MEDIA}/config/interface.eth9`;
  writeFile(iface, `INTERFACE="eth9"\nPROTO="static"\nADDRESS="${net}.1"\nNETMASK="255.255.255.0"\nDHCPSERVER="1"\n`);
  try {
    expect(await wsMessage(page, `${ctl}/ws`), 'the control: before the rules').not.toContain('controller:');
    inPlayer('sh', '-c', 'timeout 120 /opt/fpp/src/fppinit setupNetwork > /dev/null 2>&1 || true');
    const conf = inPlayer('sh', '-c', `cat ${MEDIA}/config/dhcp-proxy-config.conf 2>/dev/null || true`);
    expect(conf).toContain(`!^/proxy/${net.replace(/\./g, '\\.')}\\.1[:/]`);
    await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
    expect(await wsMessage(page, `${ctl}/ws`)).toBe('controller:80:/ws');
  } finally {
    inPlayer('sh', '-c', `rm -f ${iface} ${MEDIA}/config/dhcp-proxy-config.conf /etc/systemd/network/10-eth9.network; apache2ctl graceful`);
  }
});

test('upgrade 170 gives the proxies saved before it their WebSockets', async ({ page }) => {
  // Regression: 55bed7563.  With the catch-all rule gone, a proxy list saved
  // by an older FPP has no WebSocket rules until it is written again; the
  // upgrade step writes it once.
  writeFile(PROXY_CONF, `# D:fpp-tests old\nRewriteRule ^${ctl}$  ${ctl}/  [R,L]\n` +
    `RewriteRule ^${ctl}:([0-9]*)$  http://${ctl}:$1/  [P,L]\n` +
    `RewriteRule ^${ctl}:([0-9]*)/(.*)$  http://${ctl}:$1/$2  [P,L]\n` +
    `RewriteRule ^${ctl}/(.*)$  http://${ctl}/$1  [P,L]\n\n`);
  apacheSystemctl();
  inPlayer('apache2ctl', 'graceful');
  expect(await reached(`${ctl}/fpp-tests`), 'the control: its pages').toBe('controller:80:/fpp-tests');
  inPlayer('sh', '-c', '/opt/fpp/upgrade/170/upgrade.sh');
  const conf = inPlayer('cat', PROXY_CONF);
  expect(conf).toContain(`ws://${ctl}/`);
  expect(conf).toContain('# D:fpp-tests old');
  await expect.poll(() => wsMessage(page, `${ctl}/ws`), { timeout: 15_000 }).toBe('controller:80:/ws');
});

test('a controller\'s X-Powered-By does not come back through the player', async () => {
  // Regression: c89ad0b5c ("add apache config to lock down returned
  // headers"), which unsets X-Powered-By and its kind on every answer; the
  // player's own PHP sends none here (expose_php), so a proxied controller's
  // is the one that shows.
  const r = await get(`/proxy/${ctl}/api/fpp-tests`);
  expect(r.body).toBe('controller:80:/api/fpp-tests');
  expect(r.headers['x-powered-by']).toBeUndefined();
});

test('proxies saved before FPP 9 are carried over and still reached', async ({ request }) => {
  // Regression: c0c144628 ("Fix proxies to ensure migration, deletion and
  // save needed alert").  FPP 9 moved the list from config/proxies (an
  // .htaccess-style file with its own catch-all rules) to
  // config/proxy-config.conf, which the site config includes; opening the
  // Proxies page now carries the old hosts over, without the catch-alls.
  writeFile(`${MEDIA}/config/proxies`, 'RewriteEngine on\nRewriteBase /proxy/\n\n' +
    'RewriteCond %{HTTP:Upgrade}     "websocket" [NC]\nRewriteCond %{HTTP:Connection}  "Upgrade" [NC]\n' +
    'RewriteRule ^(.*)/(.*)$ "ws://$1/$2" [P]\n\n' +
    `# D:fpp-tests old\nRewriteRule ^${ctl}$  ${ctl}/  [R,L]\nRewriteRule ^${ctl}/(.*)$  http://${ctl}/$1  [P,L]\n\n` +
    'RewriteRule ^(.*)/(.*)$  http://$1/$2  [P,L]\nRewriteRule ^(.*)$  $1/  [R,L]\n\n');
  expect((await request.get('/proxies.php')).status()).toBe(200);
  const conf = inPlayer('sh', '-c', `cat ${PROXY_CONF} 2>/dev/null || true`);
  expect(conf).toContain(`^${ctl}/(.*)$`);
  expect(conf).not.toContain('^(.*)');
  expect(inPlayer('sh', '-c', `ls ${MEDIA}/config/proxies ${MEDIA}/config/proxies-safetodelete 2>&1 || true`))
    .toMatch(/No such file[\s\S]*proxies-safetodelete/);
  expect(await (await request.get('/api/proxies')).json()).toEqual([{ host: ctl, description: 'fpp-tests old', pending: false }]);
  inPlayer('apache2ctl', 'graceful');
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
});

test('deleting every proxy empties the list and Apache stops proxying them', async ({ request }) => {
  // Regression: c0c144628: DELETE /api/proxies, which the page sends when
  // its last row is removed (it used to GET the list and do nothing).
  apacheSystemctl();
  await save(request, [{ host: ctl }]);
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
  const r = await request.delete('/api/proxies');
  expect(r.status()).toBe(200);
  expect(await r.json()).toEqual([]);
  expect(await (await request.get('/api/proxies')).json()).toEqual([]);
  await expect.poll(() => reached(`${ctl}/fpp-tests`), { timeout: 10_000 }).toBe('HTTP 404');
});
