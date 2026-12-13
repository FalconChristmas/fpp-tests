import { execFileSync } from 'child_process';
import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { writeFile } from './privacy-helpers';
import { PLUGINS, sh } from './plugin-repo';
import http from 'http';

// How the player lets browsers cache its pages and assets (the site config
// and the pages' own includes in the tree under test).

function header(r: { headersArray(): { name: string; value: string }[] }, name: string): string {
  return r.headersArray().filter((h) => h.name.toLowerCase() === name).map((h) => h.value).join(', ');
}

test('a page is never cached as immutable', async ({ request }) => {
  // Coverage for fda82dd6e, which added php to the types the site config
  // strips "immutable" from: a page that kept it could skip revalidation on a
  // reload and go on naming the old ?ref= of every asset after an upgrade.
  // (The test player's php-fpm answers never carried it, so this cannot fail
  // on the parent; it pins the outcome.)
  for (const path of ['/index.php', '/settings.php', '/filemanager.php']) {
    const r = await request.get(path);
    expect(r.status(), path).toBe(200);
    expect(header(r, 'cache-control'), path).not.toContain('immutable');
  }
});

// The pages 935ca0295 stamped.  upgradefpp.php needs arguments to render.
const PAGES = ['backup', 'commandPresets', 'effects', 'index', 'initialSetup', 'multisync', 'playlistEditor', 'proxies',
  'scheduler', 'settings-all', 'settings-storage', 'settings', 'system-stats', 'testing', 'virtualdisplay',
  'virtualdisplaywrapper3d'];

// The page's own scripts and stylesheets: every local .js/.css a <script> or
// <link> tag names, as written in the page.
async function localIncludes(request: any, page: string): Promise<string[]> {
  const r = await request.get(`/${page}.php`);
  expect(r.status(), page).toBe(200);
  // Tags only: inline scripts build markup in strings of their own.
  const html = (await r.text()).replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/gi, '$1</script>');
  const urls: string[] = [];
  for (const m of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)\s*=\s*(["'])(.*?)\1/gis)) {
    const url = m[2];
    if (!/\.(js|css)(\?|$)/.test(url) || /^(https?:)?\/\//.test(url)) continue;
    urls.push(url);
  }
  return urls;
}

test('every script and stylesheet a page includes carries a cache buster', async ({ request }) => {
  // Regression: 935ca0295.  Assets are cached for a year, and 52 page-local
  // <script>/<link> tags across these pages had no ?ref=, so an upgrade left
  // browsers running the old file.
  // Also 1b24fe2ee: the shared head's jquery and bootstrap bundle got theirs.
  const bare: string[] = [];
  let seen = 0;
  for (const p of PAGES) {
    for (const url of await localIncludes(request, p)) {
      seen++;
      if (!/[?&]ref=/.test(url)) bare.push(`${p}.php: ${url}`);
    }
  }
  expect(seen).toBeGreaterThan(100);
  expect(bare).toEqual([]);
});

test('each cache buster is the modification time of the file it names, and moves with it', async ({ request }) => {
  // Regression: 935ca0295 stamped each include with ?ref=filemtime() of that
  // same file, so the URL changes exactly when the file does.  A tree's files
  // all share one mtime (the export's), so a buster naming the wrong file, a
  // fixed value, or an empty one (filemtime() of a path that does not
  // resolve) would look right; so every .js and .css under www/ is first
  // given an mtime of its own, and each page must then name each file's.
  // Proved red with the 17 pages reverted on master (no ref at all) and with
  // one include's ref pointed at another file.  upgradefpp.php's includes are
  // not reached: they sit in its `if (!$wrapped)` head, and $wrapped is
  // always 1, and rendering it starts an upgrade.
  test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');
  const WWW = '/opt/fpp/www';
  const saved = `/tmp/fpp-tests-asset-mtimes-${process.pid}.json`;
  const script = `/tmp/fpp-tests-asset-mtimes-${process.pid}.py`;
  // set: each file gets 1000000000 + its index (2001, distinct seconds);
  // restore: puts back what set saved; stat: the mtime of each path on stdin.
  writeFile(script, `
import json, os, sys
mode, www, saved = sys.argv[1:4]
if mode == 'set':
    files = sorted(os.path.join(d, f) for d, _, fs in os.walk(www) for f in fs if f.endswith(('.js', '.css')))
    json.dump({f: os.stat(f).st_mtime_ns for f in files}, open(saved, 'w'))
    for i, f in enumerate(files):
        os.utime(f, (1000000000 + i, 1000000000 + i))
elif mode == 'restore':
    for f, ns in json.load(open(saved)).items():
        os.utime(f, ns=(ns, ns))
    os.unlink(saved)
else:
    out = {}
    for p in sys.stdin.read().split():
        try:
            out[p] = int(os.stat(p).st_mtime)
        except OSError:
            out[p] = None
    print(json.dumps(out))
`);
  inPlayer('python3', script, 'set', WWW, saved);
  try {
    const found: { page: string; url: string; path: string; ref: string | null }[] = [];
    for (const p of PAGES) {
      for (const url of await localIncludes(request, p)) {
        const u = new URL(url, `http://player/${p}.php`);
        found.push({ page: p, url, path: WWW + decodeURIComponent(u.pathname), ref: u.searchParams.get('ref') });
      }
    }
    expect(found.length).toBeGreaterThan(100);
    const mtimes = JSON.parse(execFileSync('docker', ['exec', '-i', container, 'python3', script, 'stat', WWW, saved],
      { input: found.map((f) => f.path).join('\n'), encoding: 'utf8' }));
    // The control: the files really were given mtimes of their own.
    expect(new Set(found.map((f) => mtimes[f.path])).size, 'the files still share one mtime').toBeGreaterThan(20);
    const wrong = found.filter((f) => f.ref === null || mtimes[f.path] === null || f.ref !== String(mtimes[f.path]))
      .map((f) => `${f.page}.php: ${f.url} (file mtime ${mtimes[f.path]})`);
    expect(wrong).toEqual([]);
  } finally {
    inPlayer('python3', script, 'restore', WWW, saved);
    inPlayer('rm', '-f', script);
  }
});

// A request on a connection of its own, with exactly these headers (a
// browser's Accept-Encoding, so Apache compresses and adds -gzip to ETags).
function raw(path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const base = test.info().project.use.baseURL!;
  return new Promise((resolve, reject) => {
    http.get(new URL(path, base), { headers: { 'Accept-Encoding': 'gzip', ...headers }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

// Asked for and then revalidated as a browser does: the file may be kept for
// at most maxAge seconds without asking (never a year, never immutable), and
// asking about an unchanged one gets a 304 that gives it no longer than that.
async function expectRevalidated(path: string, maxAge: number) {
  const r = await raw(path);
  expect(r.status, path).toBe(200);
  const cc = String(r.headers['cache-control'] ?? '');
  expect(cc, `${path} has the wrong lifetime`).toBe(`max-age=${maxAge}`);
  const etag = r.headers['etag'];
  expect(etag, `${path} has no ETag`).toBeTruthy();
  const again = await raw(path, { 'If-None-Match': etag! });
  expect(again.status, `${path} sent the whole body again`).toBe(304);
  expect(String(again.headers['cache-control'] ?? ''), `${path}'s 304 has the wrong lifetime`).toBe(`max-age=${maxAge}`);
  // The control: a tag that does not match gets the body.
  expect((await raw(path, { 'If-None-Match': '"fpp-tests"' })).status, path).toBe(200);
}

test('a compressed file\'s revalidation gets a 304', async () => {
  // Regression: 09acf1763 ("a compressed file's revalidation gets a 304").
  // mod_deflate sent the ETag of a compressed answer with "-gzip" added, and
  // Apache's file handler did not recognise that form when the browser sent
  // it back, so every revalidation of a compressed file got the whole file.
  // A script and a data file, both compressed; whatever their lifetime.
  for (const path of ['/js/fpp.js', '/playlistEntryTypes.json']) {
    const r = await raw(path);
    expect(r.status, path).toBe(200);
    expect(r.headers['content-encoding'], `${path} was not compressed`).toBe('gzip');
    const again = await raw(path, { 'If-None-Match': r.headers['etag']! });
    expect(again.status, `${path} sent the whole body again`).toBe(304);
  }
  // The control: uncompressed, the same file has always been answered with a
  // 304, so the check above is about the encoding.
  const plain = await raw('/js/fpp.js', { 'Accept-Encoding': 'identity' });
  expect((await raw('/js/fpp.js', { 'Accept-Encoding': 'identity', 'If-None-Match': plain.headers['etag']! })).status).toBe(304);
});

test('a file asked for without a cache buster is kept ten minutes, then revalidated', async () => {
  // Regression: 524b76125 ("only a versioned file is kept long; revalidate the
  // rest").  Each of these went out with a year (the font, the image and the
  // icon as immutable too), so after an upgrade a browser kept using its old
  // copy without asking: a script or stylesheet included without ?ref=, a
  // font a stylesheet names, a module a script imports.  Ten minutes (shorter
  // than an upgrade) spares a single-core player a revalidation per file on
  // every page load.
  for (const path of ['/js/fpp.js', '/css/fpp.css', '/webfonts/fa-solid-900.woff2', '/images/1x1.png',
    '/favicon.ico', '/js/logic/three/three.core.js', '/images/redesign/fpp-logo.svg']) {
    await expectRevalidated(path, 600);
  }
  // The control: a data file under www/ (fppd rewrites warnings.json while it
  // runs) is not given the ten minutes.
  await expectRevalidated('/playlistEntryTypes.json', 0);
});

test('a file asked for with its cache buster is kept for a year as immutable', async () => {
  // Feature: 524b76125.  The buster is the file's own mtime, so the URL
  // changes when the file does, and the browser need never ask about it.
  for (const path of ['/js/fpp.js?ref=1', '/css/fpp.css?ref=1', '/webfonts/fa-solid-900.woff2?ref=1',
    '/js/fpp.js?x=1&ref=1']) {
    const r = await raw(path);
    expect(r.status, path).toBe(200);
    expect(r.headers['cache-control'], path).toBe('max-age=31536000, immutable');
  }
  // The control: a page, which can change under the same URL, is not kept
  // whatever its query; nor is a missing file, nor a parameter merely ending
  // in ref.
  for (const path of ['/index.php?ref=1', '/js/fpp.js?href=1', '/js/fpp-tests-missing.js?ref=1']) {
    const cc = String((await raw(path)).headers['cache-control'] ?? '');
    expect(cc, path).not.toContain('immutable');
    expect(cc, path).not.toContain('31536000');
  }
});

test('a plugin\'s files are revalidated and answered with a 304', async () => {
  // Regression: 524b76125.  plugin.php served a plugin's script with a year
  // and no validator, so a browser kept the copy from before a plugin
  // update and, asked to revalidate, could not.  Both URLs a plugin uses.
  test.skip(!container, 'puts a plugin in the run-web.sh container');
  const name = 'fpp-tests-assets';
  const dir = `${PLUGINS}/${name}`;
  sh(`rm -rf '${dir}' && mkdir -p '${dir}' && echo 'var fppTestsAsset = 1;' > '${dir}/asset.js'` +
    ` && echo '{"name":"${name}","repoName":"${name}"}' > '${dir}/pluginInfo.json'`);
  try {
    const urls = [`/plugin.php?plugin=${name}&file=asset.js&nopage=1`, `/js/plugin/${name}/asset.js`];
    // Not even ten minutes: a plugin update takes seconds.
    for (const url of urls) {
      await expectRevalidated(url, 0);
      expect((await raw(url)).headers['last-modified'], url).toBeTruthy();
    }
    // A plugin update: the same URL now answers the new file, not a 304.
    const before = (await raw(urls[1])).headers['etag']!;
    sh(`echo 'var fppTestsAsset = 2;' > '${dir}/asset.js' && touch -d '2001-01-01' '${dir}/asset.js'`);
    for (const url of urls) {
      const r = await raw(url, { 'If-None-Match': before });
      expect(r.status, `${url} answered a 304 for a changed file`).toBe(200);
    }
  } finally {
    sh(`rm -rf '${dir}'`);
  }
});

test('the header\'s images and icon carry a cache buster', async ({ request }) => {
  // Feature: 524b76125.  The logos, the platform image, the 1x1 and the favicon every
  // page's header loads were asked for without ?ref=, so each page load
  // revalidated them once their ten minutes ran out.  With the buster they
  // are kept, and change URL when the file does.
  const html = await (await request.get('/index.php')).text();
  const urls: string[] = [];
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1[^>]*>/gis)) {
    if (/falconlogo|fpp-logo|platformLogo|1x1\.png/.test(m[0])) urls.push(m[2]);
  }
  const icon = html.match(/<link\b[^>]*rel=["']icon["'][^>]*href=["']([^"']+)["']/i);
  expect(icon, 'no favicon link').toBeTruthy();
  urls.push(icon![1]);
  expect(urls.length, urls.join(' ')).toBeGreaterThanOrEqual(4);
  for (const url of urls) {
    expect(url, 'no ?ref=').toMatch(/[?&]ref=\d+/);
    const u = new URL(url, 'http://player/index.php');
    const r = await raw(u.pathname + u.search);
    expect(r.status, url).toBe(200);
    expect(r.headers['cache-control'], url).toBe('max-age=31536000, immutable');
  }
});
