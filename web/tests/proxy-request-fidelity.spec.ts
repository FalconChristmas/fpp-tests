import { test, expect } from './fixtures';
import http from 'http';
import { createHash, randomBytes } from 'crypto';
import { container, inPlayer } from './container';
import { clearProxies, noLeases, offerLeases, realSystemctl, startController, stopController } from './proxy-controller';

// What /proxy/<host>/ hands the controller: the method, path, query and body
// a client sent, as the rules in etc/apache2.site (the raw-path /api rules,
// then the per-host rules the Proxies page and the DHCP leases write to
// config/proxy-config.conf) pass them on.  The controller is the stub of
// proxy-controller.ts, which says what it received; requests are made from
// outside the player with Node's http, which sends the path exactly as given.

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

type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

// One request from outside the player, redirects not followed, nothing
// decoded or normalised on the way.
function send(method: string, path: string, opts: { headers?: http.OutgoingHttpHeaders; body?: string | Buffer } = {}): Promise<Res> {
  const base = new URL(test.info().project.use.baseURL!);
  const headers: http.OutgoingHttpHeaders = { ...opts.headers };
  if (opts.body !== undefined && !('Content-Length' in headers) && !('Transfer-Encoding' in headers)) {
    headers['Content-Length'] = Buffer.byteLength(opts.body);
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: base.hostname, port: base.port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

async function save(request: any, proxies: Array<{ host: string }>) {
  const r = await request.post('/api/proxies', { data: proxies });
  expect(r.status(), await r.text()).toBe(200);
  inPlayer('apache2ctl', 'graceful');
}

const FORM = 'a=1&b=a%2Bb';
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

// What the controller says it received: "<port>:<path>" (a GET's body and a
// HEAD's X-Controller-* headers), or "HTTP <status>" when Apache answered.
// A POST also says how many body bytes it got and their sha256, which must be
// the ones sent.
async function seen(method: string, host: string, path: string): Promise<string> {
  const r = await send(method, `/proxy/${host}${path}`, method === 'POST'
    ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: FORM } : {});
  if (r.status !== 200) return `HTTP ${r.status}`;
  if (method === 'HEAD') {
    expect(r.headers['x-controller-method']).toBe('HEAD');
    return `${r.headers['x-controller-port']}:${r.headers['x-controller-path']}`;
  }
  const text = r.body.toString();
  if (method === 'GET') return text.replace(/^controller:/, '');
  const m = text.match(/^controller:(\d+):POST:(.*):len=(\d+):sha256=(\w+):ct=(.*)$/s)!;
  expect(m, text).not.toBeNull();
  expect(`len=${m[3]} sha256=${m[4]} ct=${m[5]}`, `the body of POST ${path}`)
    .toBe(`len=${FORM.length} sha256=${sha(FORM)} ct=application/x-www-form-urlencoded`);
  return `${m[1]}:${m[2]}`;
}

// The paths asked for.  "Exactly what was sent" is the controller seeing the
// same bytes: so the expectation for a cell is "<port>:<path>" unless the
// table below says what today's rules do instead.
const PATHS = [
  '/api', '/api/', '/api?x=1', '/api/a%2Bb', '/api/a%3Fb', '/api/a+b', '/apifoo', '/',
  '/settings.htm?x=1&y=a%2Bb', '/media/a%2Bb.mp3', '/media/a%3Fb.mp3', '/a%20b',
];
const NOT_FOUND = 'HTTP 404';

type Kind = {
  name: string;
  port: number;
  host: () => string;
  setup: (request: any) => Promise<void>;
  // Today's outcome where it is not "exactly what was sent" (path as the
  // controller sees it, or HTTP status).
  today: Record<string, string>;
};

// Every kind that gets the per-host rules of WriteProxyFile (proxies.php) has
// the same non-/api behaviour (and, with a port, /api too): mod_rewrite hands "^<host>/(.*)$" the decoded
// path, so %2B arrives as '+' (the same file name to a strict server, not the
// same bytes) and a %3F would be read as the start of a query.
const perHost: Record<string, string> = {
  '/media/a%2Bb.mp3': '/media/a+b.mp3',
  // Apache itself answers 403 for the path it decoded to "...a?b.mp3".
  '/media/a%3Fb.mp3': 'HTTP 403',
};

// Paths that go on as sent to a saved or leased host only once fpp has the
// #3263 fix; see the test.fail() in the matrix below.
const FIX_3263 = new Set(['/api', '/api?x=1', '/apifoo']);

const KINDS: Kind[] = [
  {
    name: 'saved proxy',
    port: 80,
    host: () => ctl,
    setup: (request) => save(request, [{ host: ctl }]),
    today: { ...perHost },
  },
  {
    // A lease the player's DHCP server offered, merged into the saved file
    // by WriteProxyFile with "# DHCP": the same per-host rules as a saved one.
    // (Another host is saved so that the controller's only way in is the lease.)
    name: 'DHCP lease',
    port: 80,
    host: () => ctl,
    setup: async (request) => {
      offerLeases([ctl]);
      await save(request, [{ host: '192.0.2.50' }]);
    },
    today: { ...perHost },
  },
  {
    // The raw-path /api rules take a bare address only, so with a port the
    // per-host rules (decoded path) carry /api too.
    name: 'saved proxy with a port',
    port: 8080,
    host: () => `${ctl}:8080`,
    setup: (request) => save(request, [{ host: ctl }]),
    today: {
      ...perHost,
      '/api/a%2Bb': '/api/a+b',
      '/api/a%3Fb': 'HTTP 403',
    },
  },
  {
    // Pre-existing 10.5 behaviour, kept on purpose: an unsaved private host
    // gets only /api, through the generic rules at the end of the block, which
    // always sent "/api/?(.*)" on as "/api/$2".  So /api becomes /api/ (query
    // kept after it) and /apifoo becomes /api/foo.  The raw-path rules take
    // /api/<x> first, so those arrive as sent.  Nothing else is proxied.
    name: 'unsaved private host',
    port: 80,
    host: () => ctl,
    setup: async () => {},
    today: {
      '/api': '/api/',
      '/api?x=1': '/api/?x=1',
      '/apifoo': '/api/foo',
      '/': NOT_FOUND,
      '/settings.htm?x=1&y=a%2Bb': NOT_FOUND,
      '/media/a%2Bb.mp3': NOT_FOUND,
      '/media/a%3Fb.mp3': NOT_FOUND,
      '/a%20b': NOT_FOUND,
    },
  },
];

for (const kind of KINDS) {
  test.describe(`request shape: ${kind.name}`, () => {
    test.beforeAll(async ({ request }) => {
      clearProxies();
      noLeases();
      await kind.setup(request);
      // The controller only answers once Apache has the rules.
      await expect.poll(async () => seen('GET', kind.host(), '/api/fpp-tests'), { timeout: 15_000 })
        .toBe(`${kind.port}:/api/fpp-tests`);
    });

    const outcome = (p: string, ideal: boolean) => {
      const today = kind.today[p];
      if (ideal || today === undefined) return `${kind.port}:${p}`;
      return today.startsWith('HTTP') ? today : `${kind.port}:${today}`;
    };

    for (const p of PATHS) {
      const odd = kind.today[p] !== undefined;
      test(`${p} reaches the controller as today's rules send it, by GET, HEAD and POST`, async () => {
        // Pins the outcome today, for each method alike.  Where it is not
        // what the client sent (a comment on the kind says why), the
        // matching "exactly as sent" test below is test.fail().
        //
        // FPP #3263: until fpp has the fix, a saved or leased host's /api,
        // /api?x=1 and /apifoo go on as /api/, /api/?x=1 and /api/foo
        // (8cfd748ca's raw-path rules took them ahead of the per-host
        // rules).  Drop this test.fail() in the commit that lands the fix.
        test.fail(FIX_3263.has(p) && kind.name !== 'unsaved private host' && kind.port === 80);
        const want = outcome(p, false);
        for (const method of ['GET', 'HEAD', 'POST']) {
          expect(await seen(method, kind.host(), p), `${method} ${p}`).toBe(want);
        }
      });
      if (odd && kind.name !== 'unsaved private host') {
        test(`${p} reaches the controller exactly as sent`, async () => {
          // Known gap, not a regression: these hosts' per-host rules match
          // the decoded path.  Expected to fail until the non-/api paths of
          // a saved host are passed on as the client escaped them.
          test.fail();
          for (const method of ['GET', 'HEAD', 'POST']) {
            expect(await seen(method, kind.host(), p), `${method} ${p}`).toBe(outcome(p, true));
          }
        });
      }
    }
  });
}

test.describe('bodies, uploads, redirects and gzip through a saved proxy', () => {
  test.beforeAll(async ({ request }) => {
    clearProxies();
    noLeases();
    await save(request, [{ host: ctl }]);
    await expect.poll(async () => seen('GET', ctl, '/fpp-tests'), { timeout: 15_000 }).toBe('80:/fpp-tests');
  });

  test('a POST body reaches a saved host\'s bare /api intact, form-encoded and JSON', async () => {
  test.fail(); // FPP #3263: fails until fpp has the fix; drop this line in the commit that lands it.
    // Regression: 8cfd748ca / FPP issue #3263.  A Falcon V5's UI posts to
    // /proxy/<ip>/api; the rules that sent it on as /api/ were fixed in the
    // path, and this holds the body to the same standard: every byte, with
    // its Content-Type.
    const json = JSON.stringify({ status: 'x', name: 'a+b ü', list: [1, 2, 3] });
    for (const [type, body] of [['application/x-www-form-urlencoded', FORM], ['application/json', json]]) {
      const r = await send('POST', `/proxy/${ctl}/api`, { headers: { 'Content-Type': type }, body });
      expect(r.body.toString()).toBe(`controller:80:POST:/api:len=${Buffer.byteLength(body)}:sha256=${sha(body)}:ct=${type}`);
    }
  });

  async function upload(chunked: boolean, bytes: number) {
    // The body is generated, hashed as it goes and never held whole.
    const base = new URL(test.info().project.use.baseURL!);
    const digest = createHash('sha256');
    const piece = randomBytes(1 << 20);
    return new Promise<string>((resolve, reject) => {
      const req = http.request({
        host: base.hostname, port: base.port, method: 'POST', path: `/proxy/${ctl}/upload`, agent: false,
        headers: chunked ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': bytes },
      }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve(`${res.statusCode} ${text} want len=${bytes}:sha256=${digest.digest('hex')}`));
      });
      req.on('error', reject);
      let left = bytes;
      const write = () => {
        while (left > 0) {
          const n = Math.min(left, piece.length);
          const part = n === piece.length ? piece : piece.subarray(0, n);
          digest.update(part);
          left -= n;
          if (!req.write(part)) {
            req.once('drain', write);
            return;
          }
        }
        req.end();
      };
      write();
    });
  }

  test('a 50 MB upload arrives complete, by Content-Length and chunked', async () => {
    // Guards the proxy's streaming of a large body (a firmware or sequence
    // upload to a controller through /proxy): the controller must receive
    // every byte, whether the client declared the length or sent it chunked.
    test.setTimeout(240_000);
    for (const chunked of [false, true]) {
      const r = await upload(chunked, 50 << 20);
      const [, status, got, want] = r.match(/^(\d+) (.*?) want (.*)$/s)!;
      expect(status, `${chunked ? 'chunked' : 'Content-Length'}: ${r}`).toBe('200');
      expect(got.replace(/^controller:80:POST:\/upload:/, '').replace(/:ct=.*$/, ''), chunked ? 'chunked' : 'Content-Length').toBe(want);
    }
  });

  test('a controller\'s redirect comes back unchanged: Location still names the controller', async () => {
    // Pins today's behaviour.  The /proxy rules have no ProxyPassReverse, so
    // a 302 to http://<controller>/x reaches the browser as it is: the
    // browser leaves /proxy and goes to the controller's own address (which a
    // client outside the show network cannot reach).  Known gap; if
    // ProxyPassReverse is ever added this test is the one to change.
    const r = await send('GET', `/proxy/${ctl}/fpp-tests-redirect`);
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe(`http://${ctl}/x`);
  });

  test('a client that takes gzip gets the controller\'s bytes, one that does not gets them inflated', async () => {
    // Guards the <If> INFLATE block of etc/apache2.site: "Expand gzip only for
    // clients that cannot decode it themselves; everything else is passed
    // through exactly as the controller sent it."
    const text = 'fpp-tests gzip body. '.repeat(200);
    let r = await send('GET', `/proxy/${ctl}/fpp-tests-gzip`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.body.subarray(0, 2).toString('hex'), 'gzip magic').toBe('1f8b');
    expect(sha(r.body), 'the controller\'s own bytes').toBe(r.headers['x-controller-sha256']);
    expect(require('zlib').gunzipSync(r.body).toString()).toBe(text);

    for (const headers of [{}, { 'Accept-Encoding': 'identity' }] as http.OutgoingHttpHeaders[]) {
      r = await send('GET', `/proxy/${ctl}/fpp-tests-gzip`, { headers });
      expect(r.status).toBe(200);
      expect(r.headers['content-encoding'], JSON.stringify(headers)).toBeUndefined();
      expect(r.body.toString(), JSON.stringify(headers)).toBe(text);
    }
  });
});
