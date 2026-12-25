import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container } from './container';
import { PLUGINS, sh, writeFile } from './plugin-backfill';

// What FPP makes of the files a plugin comes with: which of its pages the
// Plugin Manager opens, for each way of writing a menu; its main page and its
// files through plugin.php; and which api.php files are safe to load.  The
// plugins are directories put in place by the test.  (The template's menu:
// plugin-pages-icons.spec.ts; a broken api.php: plugin-php-api.spec.ts.)

test.skip(!container, 'puts plugins in the run-web.sh container');

let put: string[] = [];
function putPlugin(name: string, files: Record<string, string>) {
  put.push(name);
  writeFile(`${PLUGINS}/${name}/pluginInfo.json`, JSON.stringify({ name, repoName: name, versions: [] }));
  for (const [f, content] of Object.entries(files)) writeFile(`${PLUGINS}/${name}/${f}`, content);
}
test.afterEach(() => {
  for (const n of put.splice(0)) sh(`rm -rf '${PLUGINS}/${n}'`);
});

test('Open finds the page of a plugin however its menu is written, by the menu it is in', async ({ request }) => {
  const link = (n: string, page: string) => `<li><a href="plugin.php?plugin=${n}&page=${page}">x</a></li>\n`;
  const cases: [string, Record<string, string>, string | null][] = [
    // An attribute that names the page.
    ['attr', { 'status_menu.inc': '<li class="x" data-page="main.php">Main</li>\n' }, 'main.php'],
    // plugin.php is FPP's own page, not the plugin's.
    ['vars', { 'status_menu.inc': `<?php $base = 'plugin.php'; $target = 'main.php';\necho "<a href='$base?plugin=$plugin&page=$target'>x</a>";\n` }, 'main.php'],
    // Only running it tells.
    ['built', { 'status_menu.inc': `<?php $target = 'main' . '.' . 'php';\necho "<a href='plugin.php?plugin=$plugin&page=$target'>x</a>";\n` }, 'main.php'],
    // Status before content before help, whatever comes first in the directory.
    ['ranked', { 'content_menu.inc': link('x', 'content.php'), 'help_menu.inc': link('x', 'help.php'), 'status_menu.inc': link('x', 'main.php') }, 'main.php'],
    ['helponly', { 'help_menu.inc': link('x', 'main.php') }, 'main.php'],
    ['typed', { 'menu.inc': `<?php $e = array(array('type' => 'help', 'page' => 'help.php'), array('type' => 'content', 'page' => 'main.php'));\n` }, 'main.php'],
    ['none', {}, null],
  ];
  for (const [n, files, want] of cases) {
    const name = `fpp-tests-own-${n}`;
    putPlugin(name, { 'main.php': `<p>fpp-tests main of ${n}</p>\n`, ...files });
    const r = await (await request.get(`/api/plugin/${name}/page`)).json();
    expect(r, n).toEqual(want
      ? { found: true, page: want, url: `plugin.php?plugin=${name}&page=${want}` }
      : { found: false, page: null, url: null });
    if (want) expect(await (await request.get(`/${r.url}&nopage=1`)).text(), n).toContain(`fpp-tests main of ${n}`);
  }
});

test("a plugin's main page is its plugin.php, and one without says there is none", async ({ request }) => {
  putPlugin('fpp-tests-own-main', { 'plugin.php': '<p>fpp-tests <?php echo 40 + 2; ?></p>\n' });
  putPlugin('fpp-tests-own-nomain', {});
  const main = await request.get('/plugin.php?plugin=fpp-tests-own-main&nopage=1');
  expect(main.status()).toBe(200);
  expect(await main.text()).toContain('<p>fpp-tests 42</p>');
  const none = await request.get('/plugin.php?plugin=fpp-tests-own-nomain&nopage=1');
  expect(none.status()).toBe(404);
  expect(await none.text()).toContain('Plugin invalid, no main page exists');
});

test('a plugin file asked for by date is sent again only once it has changed', async ({ request }) => {
  const name = 'fpp-tests-own-dated';
  const file = `${PLUGINS}/${name}/x.js`;
  putPlugin(name, { 'x.js': 'var fppTests = 1;\n' });
  sh(`touch -d '2026-01-01 12:00:00 UTC' ${file}`);
  const get = (since?: string) => request.get(`/plugin.php?plugin=${name}&file=x.js&nopage=1`, { headers: since ? { 'If-Modified-Since': since } : {} });
  const date = (await get()).headers()['last-modified'];
  expect(date).toBe('Thu, 01 Jan 2026 12:00:00 GMT');
  const same = await get(date);
  expect(same.status()).toBe(304);
  expect(await same.text()).toBe('');
  // As after an update of the plugin.
  writeFile(file, 'var fppTests = 2;\n');
  const changed = await get(date);
  expect(changed.status()).toBe(200);
  expect(await changed.text()).toBe('var fppTests = 2;\n');
});

const hello = (name: string, says: string) => `function getEndpoints${name.replace(/-/g, '')}() {
    return array(
        array('method' => 'GET', 'endpoint' => 'nocallback'),
        array('method' => 'GET', 'endpoint' => 'hello', 'callback' => '${name.replace(/-/g, '_')}_hello'));
}
function ${name.replace(/-/g, '_')}_hello() { return '${says}'; }
`;
async function answers(request: APIRequestContext, path: string): Promise<[number, string]> {
  const r = await request.get(path);
  return [r.status(), await r.text()];
}

test("a plugin's api.php may reuse FPP's function names in a class, a namespace or text", async ({ request }) => {
  const inClass = 'fpp-tests-own-class';
  const inSpace = 'fpp-tests-own-space';
  putPlugin(inClass, { 'api.php': `<?php
// function GetTime() is FPP's.
class FppTestsOwnClock {
    public $text = 'function GetTime() {}';
    function GetTime() { if (true) { return 'class clock'; } }
    function &before() { return $this->text; }
}
$fppTestsOwn = function () { return FppTestsOwnClock::class; };
${hello(inClass, 'fpp-tests class plugin')}` });
  putPlugin(inSpace, { 'api.php': `<?php
namespace FppTestsOwn {
    function GetTime() { return 'namespace clock'; }
}
namespace {
${hello(inSpace, 'fpp-tests namespace plugin')}}
` });
  for (const [name, says] of [[inClass, 'fpp-tests class plugin'], [inSpace, 'fpp-tests namespace plugin']]) {
    const [status, text] = await answers(request, `/api/plugin/${name}/hello`);
    expect(status, `${name}: ${text.slice(0, 300)}`).toBe(200);
    expect(text).toContain(says);
    // An endpoint with nothing to call is left out, and costs no other.
    expect((await answers(request, `/api/plugin/${name}/nocallback`))[0], name).toBe(404);
  }
  expect(JSON.parse((await answers(request, '/api/time'))[1]).time).toBeTruthy();
});

test("an api.php that redeclares a function of FPP's costs only its own endpoints, however it is written", async ({ request }) => {
  // Loading one of these ends every API request with a PHP fatal error.
  const cases: [string, string][] = [
    ['byref', 'function &GetTime() { static $t = 1; return $t; }'],
    ['comment', 'function /* mine */ GetTime() { return 1; }'],
    ['afterclass', 'class FppTestsOwnA { function a() { return "{$this->b}"; } public $b = 1; }\nfunction GetTime() { return 1; }'],
    ['classname', 'class FppTestsOwnB { }\n$fppTestsOwnB = FppTestsOwnB::class;\nfunction GetTime() { return 1; }'],
  ];
  for (const [n, code] of cases) {
    const name = `fpp-tests-own-${n}`;
    putPlugin(name, { 'api.php': `<?php\n${code}\n${hello(name, 'fpp-tests never')}` });
    const [status, text] = await answers(request, '/api/time');
    expect(status, `${n}: ${text.slice(0, 300)}`).toBe(200);
    expect(JSON.parse(text).time, n).toBeTruthy();
    expect((await answers(request, `/api/plugin/${name}/hello`))[1], n).not.toContain('fpp-tests never');
    sh(`rm -rf '${PLUGINS}/${name}'`);
  }
});
