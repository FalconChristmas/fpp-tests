import { test, expect } from './fixtures';
import http from 'http';
import path from 'path';
import { container, frontdoor, inPlayer } from './container';
import { clearProxies, noLeases, realSystemctl, startController, startControllerIn, stopController } from './proxy-controller';

// The edges of /proxy/<host>/ that proxy-rules, proxy-request-fidelity and
// proxy-websocket-encoding leave out: the same rules in each private range
// (etc/apache2.site has a copy per range, and the stub of those specs sits in
// 172.16/12 only), addresses just outside the ranges, dot segments that
// would take an unsaved host's request out of /api, the other methods, and
// the odd request shapes: upper-case /API, zero-padded octets, an
// absolute-form request line, an Upgrade header alone, an escaped slash, a
// doubled slash and an empty query.  Requests go from outside the player
// with Node's http.request, which sends the path exactly as given (no dot
// segments resolved, nothing re-escaped).

test.skip(!container, 'puts controllers next to the run-web.sh container');

let ctl = '';
const others: Array<{ ip: string; stop: () => void }> = [];
test.beforeAll(() => {
  ctl = startController();
});
test.afterAll(() => {
  stopController();
  for (const o of others) o.stop();
  noLeases();
  realSystemctl();
  clearProxies();
});
test.beforeEach(() => {
  noLeases();
  realSystemctl();
  clearProxies();
});

type Res = { status: number; body: string };

// One request from outside the player; a request Apache sits on (proxied to
// an address nobody answers) is 'timed out'.
function send(method: string, p: string, headers: http.OutgoingHttpHeaders = {}, timeout = 8_000): Promise<Res | 'timed out'> {
  const base = new URL(test.info().project.use.baseURL!);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: base.hostname, port: base.port, method, path: p, headers, agent: false, timeout }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve('timed out');
    });
    req.on('error', reject);
    req.end();
  });
}

// What the controller says it got ("controller:<port>:<path>", or with
// another method "controller:<port>:<METHOD>:<path>"), or Apache's status.
async function reached(p: string, method = 'GET', headers: http.OutgoingHttpHeaders = {}): Promise<string> {
  const r = await send(method, p.startsWith('http') ? p : `/proxy/${p}`, headers);
  if (r === 'timed out') return r;
  return r.status === 200 && r.body.startsWith('controller:') ? r.body : `HTTP ${r.status}`;
}

async function save(request: any, hosts: string[]) {
  const r = await request.post('/api/proxies', { data: hosts.map((host) => ({ host })) });
  expect(r.status(), await r.text()).toBe(200);
  inPlayer('apache2ctl', 'graceful');
  for (const h of hosts) {
    await expect.poll(() => reached(`${h}/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/fpp-tests');
  }
}

async function wsMessage(page: any, p: string): Promise<string> {
  await page.goto('/api/system/info');
  return page.evaluate(
    ([u]: string[]) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://${location.host}${u}`);
      const timer = setTimeout(() => resolve('timed out'), 10_000);
      ws.onmessage = (e) => { clearTimeout(timer); ws.close(); resolve(String(e.data)); };
      ws.onerror = () => { clearTimeout(timer); resolve('refused'); };
    }),
    [`/proxy/${p}`],
  );
}

// ---------------------------------------------------------------------------
// One copy of the /api rules per private range.  Each is its own regex (the
// 172.16/12 one has an extra group, so it hands on %3 where the others hand
// on %2), so each is driven against a controller of its own.

const RANGES: Array<[string, () => string]> = [
  ['172.16/12', () => ctl],
  ['10/8', () => {
    const o = startControllerIn('10');
    others.push(o);
    return o.ip;
  }],
  ['192.168/16', () => {
    const o = startControllerIn('192.168');
    others.push(o);
    return o.ip;
  }],
];

for (const [range, start] of RANGES) {
  test.describe(`the ${range} rules`, () => {
    let ip = '';
    test.beforeAll(() => {
      ip = start();
    });

    test(`an unsaved ${range} host gets its /api as escaped, and nothing else`, async () => {
      // The control for the rest: the player reaches this network at all.
      await expect.poll(() => reached(`${ip}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
      expect(await reached(`${ip}/api/a%2Bb`), 'the raw-path rule (8cfd748ca)').toBe('controller:80:/api/a%2Bb');
      expect(await reached(`${ip}/api/a%3Fb?x=%2B1`)).toBe('controller:80:/api/a%3Fb?x=%2B1');
      // Kept from 10.5: the generic rules send a bare /api on as /api/.
      expect(await reached(`${ip}/api`)).toBe('controller:80:/api/');
      expect(await reached(`${ip}/fpp-tests`), 'an unsaved host was proxied outside /api').toBe('HTTP 404');
    });

    test(`a saved ${range} host's bare /api arrives as /api, and /api/<x> as escaped`, async ({ request }) => {
      await save(request, [ip]);
      expect(await reached(`${ip}/api/a%2Bb`)).toBe('controller:80:/api/a%2Bb');
      expect(await reached(`${ip}/api?x=1`)).toBe('controller:80:/api?x=1');
      expect(await reached(`${ip}/api`)).toBe('controller:80:/api');
    });

    test(`a WebSocket under /api reaches a saved ${range} host`, async ({ page, request }) => {
      await save(request, [ip]);
      expect(await wsMessage(page, `${ip}/ws`), 'the control: outside /api').toBe('controller:80:/ws');
      expect(await wsMessage(page, `${ip}/api/ws`)).toBe('controller:80:/api/ws');
    });
  });
}

// ---------------------------------------------------------------------------

test('an address just outside the private ranges is not proxied', async () => {
  // Each is Apache's own 404: no rule took it.  A rule that did would hand
  // it to mod_proxy, which answers 502/503 or sits until the connect times
  // out.  Covers the range bounds in the regexes (172.16-31, 192.168, 10),
  // an octet of four digits, and a private address with more after it
  // that a sloppy pattern would take as the host.
  const outside = [
    '172.15.0.1', '172.32.0.1', '172.1.0.1', '192.169.0.1', '192.16.0.1', '11.0.0.1', '8.8.8.8', '127.0.0.1',
    '10.0.0.1234', '10.0.0.1.example.com', '10.0.0.1@8.8.8.8', '10.0.0.1%2F@8.8.8.8',
  ];
  for (const a of outside) {
    expect(await reached(`${a}/api/fpp-tests`), a).toBe('HTTP 404');
    expect(await reached(`${a}/api`), `${a} bare /api`).toBe('HTTP 404');
  }
});

test('dot segments do not take an unsaved host out of /api', async () => {
  // An unsaved private host gets /api and nothing else (22170d524): /proxy is
  // not behind the UI password, so it must not open any device's whole web
  // UI (a router's admin pages) to whoever reaches the player.  The /api/<x>
  // rules hand on the path as the client wrote it, so a "../" the client
  // hid from Apache must not reach the controller either.  What the
  // controller got is resolved the way a server that decodes %2F and then
  // the dot segments would (nginx, Falcon's own), and must stay under /api.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  const tries = [
    '/api/../fpp-tests', '/api/%2e%2e/fpp-tests', '/api/%2E%2E/fpp-tests', '/api/.%2e/fpp-tests',
    '/api/x/../../fpp-tests', '/api/..%2Ffpp-tests', '/api/..%2ffpp-tests', '/api/x/..%2F..%2Ffpp-tests',
    '/api/%2e%2e%2Ffpp-tests',
  ];
  const escaped: string[] = [];
  for (const t of tries) {
    const got = await reached(`${ctl}${t}`);
    const m = got.match(/^controller:80:(\S*)$/);
    if (!m) continue; // Apache answered itself: not passed on at all
    const resolved = path.posix.normalize(decodeURIComponent(m[1].split('?')[0]));
    if (!resolved.startsWith('/api/') && resolved !== '/api') escaped.push(`${t} -> ${m[1]} (${resolved})`);
  }
  expect(escaped, 'reached the controller outside /api').toEqual([]);
});

test('dot segments that name another host in the same range do not reach the first one outside /api', async () => {
  // The rule's pattern sees the path after Apache resolved "../", its
  // condition the request line before: "/proxy/<a>/api/../../<b>/api/x"
  // matches the rule for <b>, and is then sent to <a> (the condition's %1)
  // with the path as written, which <a> resolves to /<b>/api/x: outside
  // /api.  Needs <a> and <b> in the same range (each range's rule checks its
  // own).  From 8cfd748ca.  The site now refuses a /proxy request line
  // with a dot segment, so this gets a 403 (4844f602c).
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  const [a, b] = ctl.split('.');
  expect(await reached(`${ctl}/api/../../${a}.${b}.255.254/api/fpp-tests`)).toBe('HTTP 403');
});

test('a dot segment with a backslash or an escaped slash is refused', async () => {
  // Apache treats '\\' as an ordinary character, and lets %2F through
  // (AllowEncodedSlashes On), so "/api/..\\x", "..%5C" and "..%2F" are not
  // dot segments to it.  A controller whose server takes '\\' as '/' (IIS
  // does) or decodes %2F first would resolve them outside /api: the site
  // refuses any of them in a /proxy request line (4844f602c).
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  for (const t of ['/api/..%5Cfpp-tests', '/api/..\\fpp-tests', '/api/..%2Ffpp-tests', '/api/x/%2e%2e%2Ffpp-tests', '/api/.%2Ffpp-tests']) {
    expect(await reached(`${ctl}${t}`), t).toBe('HTTP 403');
  }
  // Straight after /proxy too, ahead of the host.
  expect(await reached(`./${ctl}/api/fpp-tests`)).toBe('HTTP 403');
  expect(await reached(`../proxy/${ctl}/api/fpp-tests`)).toBe('HTTP 403');
  // Not a dot segment: a name that starts with dots is passed on.
  expect(await reached(`${ctl}/api/..x`)).toBe('controller:80:/api/..x');
  expect(await reached(`${ctl}/api/.well-known/x`)).toBe('controller:80:/api/.well-known/x');
  expect(await reached(`${ctl}/api/a...b`)).toBe('controller:80:/api/a...b');
});

test('PUT, DELETE, OPTIONS and PATCH reach a controller\'s /api as sent', async () => {
  // An unsaved host: the raw-path rule takes every method alike.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  for (const m of ['PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    expect(await reached(`${ctl}/api/a%2Bb`, m), m).toBe(`controller:80:${m}:/api/a%2Bb`);
  }
});

test('PUT, DELETE, OPTIONS and PATCH reach a saved controller\'s bare /api as /api', async ({ request }) => {
  await save(request, [ctl]);
  for (const m of ['PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    expect(await reached(`${ctl}/api`, m), m).toBe(`controller:80:${m}:/api`);
  }
});

// ---------------------------------------------------------------------------
// Odd request shapes.  Each pins today's outcome; the comment says why it is
// what it is.

test('an upper-case /API is not the API: an unsaved host gets nothing, a saved one gets it as sent', async ({ request }) => {
  // The rules match "/api" case-sensitively, as the controllers' servers do.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`${ctl}/API/fpp-tests`)).toBe('HTTP 404');
  expect(await reached(`${ctl}/Api`)).toBe('HTTP 404');
  await save(request, [ctl]);
  expect(await reached(`${ctl}/API/fpp-tests`)).toBe('controller:80:/API/fpp-tests');
  expect(await reached(`${ctl}/Api`)).toBe('controller:80:/Api');
});

test('a zero-padded address reaches the host it names, and stays in its range', async () => {
  // getaddrinfo reads a leading zero as octal ("010" is 8), so a padded
  // octet can name another host than it seems to; but the range's fixed
  // octets are matched as text (172.16-31, 192.168, 10) and three digits
  // of octal are at most 0377, so it stays inside the same private range.
  // The controller's own octets, padded: "07" is 7 in octal and decimal.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  const [a, b, c, d] = ctl.split('.');
  const padded = `${a}.${b}.${c.padStart(3, '0')}.${d.padStart(3, '0')}`;
  test.skip(/[89]/.test(c + d), `the controller's ${ctl} has an 8 or 9, which is no octal`);
  expect(await reached(`${padded}/api/fpp-tests`), padded).toBe('controller:80:/api/fpp-tests');
});

test('an absolute-form request line still reaches /api, without the raw-path escaping', async () => {
  // "GET http://player/proxy/<ip>/api/... HTTP/1.1" (what a client sends to
  // a forward proxy, not a browser to a server).  The raw-path rules read
  // THE_REQUEST for "<method> /proxy/", so this one goes to the generic
  // rules, which hand on the decoded path: %2B arrives as '+'.  Harmless; a
  // browser never sends it.  The front door reads the path out of the
  // request line whatever its form, so it hands this one on as written.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  const base = new URL(test.info().project.use.baseURL!);
  expect(await reached(`http://${base.host}/proxy/${ctl}/api/fpp-tests`)).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`http://${base.host}/proxy/${ctl}/api/a%2Bb`)).toBe(frontdoor ? 'controller:80:/api/a%2Bb' : 'controller:80:/api/a+b');
});

test('an Upgrade: websocket header without Connection: Upgrade is a plain request', async ({ request }) => {
  // Not a WebSocket (that takes both headers, as the ws:// rules test them),
  // so the controller gets an ordinary GET, by the raw-path rules: its
  // escaping kept.
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  const h = { Upgrade: 'websocket' };
  expect(await reached(`${ctl}/api/fpp-tests`, 'GET', h), 'unsaved').toBe('controller:80:/api/fpp-tests');
  await save(request, [ctl]);
  expect(await reached(`${ctl}/api/a%2Bb`, 'GET', h), 'saved').toBe('controller:80:/api/a%2Bb');
});

test('an escaped slash reaches the controller as sent, under /api and outside it', async ({ request }) => {
  // AllowEncodedSlashes On (etc/apache2.site): Apache lets %2F through.  The
  // raw-path /api rule hands it on as written, and so, since 83019784e, do a
  // saved host's raw-path per-host rules (the decoded-path rules handed on
  // /media/a/b.mp3).
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`${ctl}/api/a%2Fb`)).toBe('controller:80:/api/a%2Fb');
  await save(request, [ctl]);
  expect(await reached(`${ctl}/media/a%2Fb.mp3`)).toBe('controller:80:/media/a%2Fb.mp3');
});

test('a saved host gets a doubled slash in its path as sent', async ({ request }) => {
  // The proxy passes a URL on as the client wrote it.  The decoded-path
  // per-host rules saw the path after Apache merged its slashes
  // (MergeSlashes), so "/a//b" arrived as "/a/b"; the raw-path rules hand
  // on the request line's own.  A controller that refuses "//" now sees
  // what the browser asked for, as it would without the player between.
  await save(request, [ctl]);
  expect(await reached(`${ctl}/a//fpp-tests`)).toBe('controller:80:/a//fpp-tests');
});

test('a doubled slash before /api, and an empty query, still reach /api', async () => {
  // Apache merges the slashes (MergeSlashes, on by default) before the
  // rules see the path, so the generic rules take //api; THE_REQUEST keeps
  // them, so the raw-path rule does not.  An empty query is passed on with
  // its '?', as any query; "/api?" is a bare /api, sent on as /api/ with it.
  // The front door's server (drogon) does not keep a '?' with nothing after
  // it, so there it is dropped: the same URL to any server.
  const q = frontdoor ? '' : '?';
  await expect.poll(() => reached(`${ctl}/api/fpp-tests`), { timeout: 10_000 }).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`${ctl}//api/fpp-tests`)).toBe('controller:80:/api/fpp-tests');
  expect(await reached(`${ctl}/api/?`)).toBe(`controller:80:/api/${q}`);
  expect(await reached(`${ctl}/api?`)).toBe(`controller:80:/api/${q}`);
});
